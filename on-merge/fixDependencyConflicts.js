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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.createDependencyConflictFixer = exports.applyVersionChanges = exports.isSameMajorMinor = exports.parseVersionChanges = exports.AUTO_RESOLVED_LABEL = void 0;
const child_process_1 = require("child_process");
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const semver_1 = __importDefault(require("semver"));
const util_1 = require("util");
/** Labels backport PRs whose package.json and pnpm-lock.yaml conflicts were resolved by this handler. */
exports.AUTO_RESOLVED_LABEL = 'dependency-conflicts-auto-resolved';
const PACKAGE_JSON = 'package.json';
const LOCKFILE = 'pnpm-lock.yaml';
const FIXABLE_FILES = new Set([PACKAGE_JSON, LOCKFILE]);
const COMMAND_TIMEOUT_MS = 5 * 60 * 1000;
const COMMAND_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const PACKAGE_JSON_STRING_ENTRY = /^(\s+)"([^"]+)": "([^"]+)"(,?)$/;
const execFileAsync = (0, util_1.promisify)(child_process_1.execFile);
const runCommand = async (command, args, cwd) => {
    try {
        const { stdout } = await execFileAsync(command, args, {
            cwd,
            timeout: COMMAND_TIMEOUT_MS,
            maxBuffer: COMMAND_MAX_BUFFER_BYTES,
        });
        return stdout;
    }
    catch (error) {
        const { killed, stderr } = error;
        const reason = killed ? `timed out after ${COMMAND_TIMEOUT_MS / 1000}s` : 'failed';
        throw new Error(`${command} ${args.join(' ')} ${reason}: ${(stderr === null || stderr === void 0 ? void 0 : stderr.trim()) || error.message}`);
    }
};
/**
 * Splits a package.json diff into dependency version changes and every other changed line.
 * A name counts as a version change only when each of its removed lines pairs with an added line,
 * all moving between the same two different versions.
 */
const parseVersionChanges = (diff) => {
    var _a, _b, _c;
    const removed = new Map();
    const added = new Map();
    const otherChangedLines = [];
    for (const line of diff.split('\n')) {
        const sign = line[0];
        if ((sign !== '-' && sign !== '+') || line.startsWith('---') || line.startsWith('+++'))
            continue;
        const match = PACKAGE_JSON_STRING_ENTRY.exec(line.slice(1));
        if (!match) {
            otherChangedLines.push(line);
            continue;
        }
        const [, , name, version] = match;
        const bucket = sign === '-' ? removed : added;
        bucket.set(name, [...((_a = bucket.get(name)) !== null && _a !== void 0 ? _a : []), version]);
    }
    const changes = new Map();
    for (const name of new Set([...removed.keys(), ...added.keys()])) {
        const fromVersions = (_b = removed.get(name)) !== null && _b !== void 0 ? _b : [];
        const toVersions = (_c = added.get(name)) !== null && _c !== void 0 ? _c : [];
        const isVersionChange = fromVersions.length === toVersions.length &&
            new Set(fromVersions).size === 1 &&
            new Set(toVersions).size === 1 &&
            fromVersions[0] !== toVersions[0];
        if (!isVersionChange) {
            otherChangedLines.push(...fromVersions.map((version) => `-"${name}": "${version}"`), ...toVersions.map((version) => `+"${name}": "${version}"`));
            continue;
        }
        changes.set(name, { from: fromVersions[0], to: toVersions[0], occurrences: fromVersions.length });
    }
    return { changes, otherChangedLines };
};
exports.parseVersionChanges = parseVersionChanges;
/** A target branch can take the bump only when it is on the major and minor the source commit started from. */
const isSameMajorMinor = (targetVersion, sourceFromVersion) => {
    const target = semver_1.default.coerce(targetVersion);
    const source = semver_1.default.coerce(sourceFromVersion);
    return !!target && !!source && target.major === source.major && target.minor === source.minor;
};
exports.isSameMajorMinor = isSameMajorMinor;
/** Applies the version changes to the target branch's package.json text, or returns why that branch cannot take them. */
const applyVersionChanges = (packageJson, changes) => {
    const lines = packageJson.split('\n');
    for (const [name, { from, to, occurrences }] of changes) {
        const matches = lines.flatMap((line, index) => {
            const match = PACKAGE_JSON_STRING_ENTRY.exec(line);
            return match && match[2] === name
                ? [{ index, indent: match[1], current: match[3], comma: match[4] }]
                : [];
        });
        if (matches.length === 0) {
            return { error: `${name} is not in the target branch's ${PACKAGE_JSON}` };
        }
        if (matches.length !== occurrences) {
            return {
                error: `${name} appears ${matches.length} times on the target branch, the source commit changes it ${occurrences} times`,
            };
        }
        for (const { index, indent, current, comma } of matches) {
            if (!(0, exports.isSameMajorMinor)(current, from)) {
                return {
                    error: `${name} is ${current} on the target branch, the source commit bumps it from ${from}`,
                };
            }
            const currentVersion = semver_1.default.coerce(current);
            const toVersion = semver_1.default.coerce(to);
            if (!currentVersion || !toVersion || semver_1.default.gte(currentVersion, toVersion)) {
                return { error: `${name} is already ${current} on the target branch, at or above ${to}` };
            }
            lines[index] = `${indent}"${name}": "${to}"${comma}`;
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
/**
 * Resolves cherry-pick conflicts limited to the root package.json and pnpm-lock.yaml by applying the source commit's
 * version changes to the target branch's files; returns false for anything else.
 */
const createDependencyConflictFixer = ({ resolvedBranches, run = runCommand, }) => async ({ files, directory, logger, targetBranch }) => {
    const log = (message) => logger.info(`[AUTOFIX] ${targetBranch}: ${message}`);
    // backport's list only has files with conflict markers, so it can rule a conflict out but not in
    const listedUnfixable = files
        .map((file) => path.relative(directory, file))
        .filter((file) => !FIXABLE_FILES.has(file));
    if (listedUnfixable.length > 0) {
        log(`not a dependency-only conflict (${listedUnfixable.join(', ')})`);
        return false;
    }
    try {
        const unmergedFiles = async () => (await run('git', ['diff', '--name-only', '--diff-filter=U'], directory)).split('\n').filter(Boolean);
        const conflicted = await unmergedFiles();
        const unfixable = conflicted.filter((file) => !FIXABLE_FILES.has(file));
        if (conflicted.length === 0 || unfixable.length > 0) {
            log(`not a dependency-only conflict (${unfixable.join(', ') || 'no unmerged files'})`);
            return false;
        }
        const sourceDiff = await run('git', ['diff', 'CHERRY_PICK_HEAD^', 'CHERRY_PICK_HEAD', '--', PACKAGE_JSON], directory);
        const { changes, otherChangedLines } = (0, exports.parseVersionChanges)(sourceDiff);
        if (changes.size === 0) {
            log(`the source commit changes no dependency versions in ${PACKAGE_JSON}`);
            return false;
        }
        const packageJsonPath = path.join(directory, PACKAGE_JSON);
        if (conflicted.includes(PACKAGE_JSON)) {
            if (otherChangedLines.length > 0) {
                log(`the source commit changes more than dependency versions in ${PACKAGE_JSON}: ${otherChangedLines[0].trim()}`);
                return false;
            }
            const result = (0, exports.applyVersionChanges)(await run('git', ['show', `HEAD:${PACKAGE_JSON}`], directory), changes);
            if ('error' in result) {
                log(result.error);
                return false;
            }
            fs.writeFileSync(packageJsonPath, result.content);
        }
        const pnpmVersion = getPnpmVersion(fs.readFileSync(packageJsonPath, 'utf8'));
        if (!pnpmVersion) {
            log('no pnpm version in packageManager');
            return false;
        }
        // start from the target branch's lockfile and let pnpm add only what the new versions need;
        // pnpm freezes the lockfile when CI=true, hence --no-frozen-lockfile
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
        const stillUnmerged = await unmergedFiles();
        if (stillUnmerged.length > 0) {
            log(`files still unmerged: ${stillUnmerged.join(', ')}`);
            return false;
        }
        // backport would commit nothing and report "No commits between", hiding that the branch already has the change
        const stagedChanges = await run('git', ['diff', '--cached', '--name-only', 'HEAD'], directory);
        if (stagedChanges.trim() === '') {
            log('the target branch already has these changes');
            return false;
        }
        resolvedBranches.add(targetBranch);
        log(`resolved ${conflicted.join(', ')}`);
        return true;
    }
    catch (error) {
        logger.warn(`[AUTOFIX] ${targetBranch}: ${error.message}`);
        return false;
    }
};
exports.createDependencyConflictFixer = createDependencyConflictFixer;
//# sourceMappingURL=fixDependencyConflicts.js.map