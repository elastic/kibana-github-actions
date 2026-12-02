"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.createDependencyConflictFixer = exports.applyVersionChanges = exports.isSameReleaseLine = exports.parseVersionChanges = void 0;
const exec_1 = require("@actions/exec");
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
/**
 * Resolves cherry-pick conflicts of dependency bumps (Renovate PRs and alike) the way they are resolved by hand:
 * keep the target branch's package.json and apply only the versions the source commit changed, then regenerate
 * pnpm-lock.yaml from the target branch's lockfile. Any other conflict is left to the backport tool, which fails
 * the branch as before.
 */
const PACKAGE_JSON = 'package.json';
const LOCKFILE = 'pnpm-lock.yaml';
const FIXABLE_FILES = new Set([PACKAGE_JSON, LOCKFILE]);
const runCommand = async (command, args, cwd) => {
    const { exitCode, stdout, stderr } = await (0, exec_1.getExecOutput)(command, args, {
        cwd,
        silent: true,
        ignoreReturnCode: true,
    });
    if (exitCode !== 0) {
        throw new Error(`${command} ${args.join(' ')} exited with ${exitCode}: ${stderr.trim()}`);
    }
    return stdout;
};
const DEPENDENCY_LINE = /^([-+])\s+"([^"]+)": "([^"]+)",?$/;
/** Collects `"name": "version"` lines that a package.json diff changed from one version to another. */
const parseVersionChanges = (diff) => {
    var _a;
    const removed = new Map();
    const added = new Map();
    for (const line of diff.split('\n')) {
        if (line.startsWith('---') || line.startsWith('+++'))
            continue;
        const match = DEPENDENCY_LINE.exec(line);
        if (!match)
            continue;
        const [, sign, name, version] = match;
        const bucket = sign === '-' ? removed : added;
        bucket.set(name, [...((_a = bucket.get(name)) !== null && _a !== void 0 ? _a : []), version]);
    }
    const changes = new Map();
    for (const [name, toVersions] of added) {
        const fromVersions = removed.get(name);
        // a name listed more than once (e.g. in dependencies and resolutions) must move between the same two versions
        if (!fromVersions || new Set(fromVersions).size !== 1 || new Set(toVersions).size !== 1)
            continue;
        changes.set(name, { from: fromVersions[0], to: toVersions[0] });
    }
    return changes;
};
exports.parseVersionChanges = parseVersionChanges;
const parseVersion = (version) => {
    const match = /^[~^]?(\d+)\.(\d+)\.(\d+)/.exec(version);
    return match ? { major: Number(match[1]), minor: Number(match[2]) } : undefined;
};
/** A target branch can take the bump only when it is on the same major and minor the source commit started from. */
const isSameReleaseLine = (current, from) => {
    const a = parseVersion(current);
    const b = parseVersion(from);
    return !!a && !!b && a.major === b.major && a.minor === b.minor;
};
exports.isSameReleaseLine = isSameReleaseLine;
/**
 * Applies the version changes to the target branch's package.json text, keeping everything else as it is.
 * Returns an error message instead when a changed package is missing on the target branch or is on another
 * release line there, because then the backport is a bigger upgrade than the source PR.
 */
const applyVersionChanges = (packageJson, changes) => {
    const lines = packageJson.split('\n');
    for (const [name, { from, to }] of changes) {
        let found = false;
        for (let i = 0; i < lines.length; i++) {
            const match = /^(\s+)"([^"]+)": "([^"]+)"(,?)$/.exec(lines[i]);
            if (!match || match[2] !== name)
                continue;
            found = true;
            const [, indent, , current, comma] = match;
            if (!(0, exports.isSameReleaseLine)(current, from)) {
                return {
                    error: `${name} is ${current} on the target branch, the source commit bumps it from ${from}`,
                };
            }
            lines[i] = `${indent}"${name}": "${to}"${comma}`;
        }
        if (!found) {
            return { error: `${name} is not in the target branch's ${PACKAGE_JSON}` };
        }
    }
    return { content: lines.join('\n') };
};
exports.applyVersionChanges = applyVersionChanges;
const getPnpmVersion = (packageJson) => {
    var _a;
    const { packageManager } = JSON.parse(packageJson);
    return (_a = /^pnpm@(\d+\.\d+\.\d+)/.exec(packageManager !== null && packageManager !== void 0 ? packageManager : '')) === null || _a === void 0 ? void 0 : _a[1];
};
const CONFLICT_MARKER = /^(<<<<<<<|=======|>>>>>>>)( |$)/m;
const createDependencyConflictFixer = (run = runCommand) => async ({ files, directory, logger, targetBranch }) => {
    const relativeFiles = files.map((file) => path.relative(directory, file));
    const unfixable = relativeFiles.filter((file) => !FIXABLE_FILES.has(file));
    if (unfixable.length > 0) {
        logger.info(`[AUTOFIX] ${targetBranch}: not a dependency-only conflict (${unfixable.join(', ')}), skipping`);
        return false;
    }
    try {
        const packageJsonPath = path.join(directory, PACKAGE_JSON);
        if (relativeFiles.includes(PACKAGE_JSON)) {
            const diff = await run('git', ['diff', 'CHERRY_PICK_HEAD^', 'CHERRY_PICK_HEAD', '--', PACKAGE_JSON], directory);
            const changes = (0, exports.parseVersionChanges)(diff);
            if (changes.size === 0) {
                logger.info(`[AUTOFIX] ${targetBranch}: the source commit changes no dependency versions in ${PACKAGE_JSON}`);
                return false;
            }
            const targetPackageJson = await run('git', ['show', `HEAD:${PACKAGE_JSON}`], directory);
            const result = (0, exports.applyVersionChanges)(targetPackageJson, changes);
            if ('error' in result) {
                logger.info(`[AUTOFIX] ${targetBranch}: ${result.error}`);
                return false;
            }
            fs.writeFileSync(packageJsonPath, result.content);
        }
        const packageJson = fs.readFileSync(packageJsonPath, 'utf8');
        if (CONFLICT_MARKER.test(packageJson)) {
            logger.info(`[AUTOFIX] ${targetBranch}: ${PACKAGE_JSON} still has conflict markers`);
            return false;
        }
        const pnpmVersion = getPnpmVersion(packageJson);
        if (!pnpmVersion) {
            logger.info(`[AUTOFIX] ${targetBranch}: no pnpm version in packageManager`);
            return false;
        }
        // start from the target branch's lockfile and let pnpm add only what the new versions need
        await run('git', ['checkout', 'HEAD', '--', LOCKFILE], directory);
        await run('npx', [
            '--yes',
            `pnpm@${pnpmVersion}`,
            'install',
            '--lockfile-only',
            '--ignore-scripts',
            '--no-frozen-lockfile',
        ], directory);
        await run('git', ['add', PACKAGE_JSON, LOCKFILE], directory);
        const unmerged = await run('git', ['diff', '--name-only', '--diff-filter=U'], directory);
        if (unmerged.trim() !== '') {
            logger.info(`[AUTOFIX] ${targetBranch}: files still unmerged: ${unmerged.trim()}`);
            return false;
        }
        logger.info(`[AUTOFIX] ${targetBranch}: resolved ${relativeFiles.join(', ')}`);
        return true;
    }
    catch (error) {
        logger.warn(`[AUTOFIX] ${targetBranch}: ${error.message}`);
        return false;
    }
};
exports.createDependencyConflictFixer = createDependencyConflictFixer;
//# sourceMappingURL=fixDependencyConflicts.js.map