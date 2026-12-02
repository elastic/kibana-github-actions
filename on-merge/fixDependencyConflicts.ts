import { getExecOutput } from '@actions/exec';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Resolves cherry-pick conflicts of dependency bumps (Renovate PRs and alike) the way they are resolved by hand:
 * keep the target branch's package.json and apply only the versions the source commit changed, then regenerate
 * pnpm-lock.yaml from the target branch's lockfile. Any other conflict is left to the backport tool, which fails
 * the branch as before.
 */

const PACKAGE_JSON = 'package.json';
const LOCKFILE = 'pnpm-lock.yaml';
const FIXABLE_FILES = new Set([PACKAGE_JSON, LOCKFILE]);

export interface VersionChange {
  from: string;
  to: string;
}

interface Logger {
  info(message: string): void;
  warn(message: string): void;
}

interface AutoFixConflictsArgs {
  files: string[];
  directory: string;
  logger: Logger;
  targetBranch: string;
}

export type RunCommand = (command: string, args: string[], cwd: string) => Promise<string>;

const runCommand: RunCommand = async (command, args, cwd) => {
  const { exitCode, stdout, stderr } = await getExecOutput(command, args, {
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
export const parseVersionChanges = (diff: string): Map<string, VersionChange> => {
  const removed = new Map<string, string[]>();
  const added = new Map<string, string[]>();
  for (const line of diff.split('\n')) {
    if (line.startsWith('---') || line.startsWith('+++')) continue;
    const match = DEPENDENCY_LINE.exec(line);
    if (!match) continue;
    const [, sign, name, version] = match;
    const bucket = sign === '-' ? removed : added;
    bucket.set(name, [...(bucket.get(name) ?? []), version]);
  }

  const changes = new Map<string, VersionChange>();
  for (const [name, toVersions] of added) {
    const fromVersions = removed.get(name);
    // a name listed more than once (e.g. in dependencies and resolutions) must move between the same two versions
    if (!fromVersions || new Set(fromVersions).size !== 1 || new Set(toVersions).size !== 1) continue;
    changes.set(name, { from: fromVersions[0], to: toVersions[0] });
  }
  return changes;
};

const parseVersion = (version: string) => {
  const match = /^[~^]?(\d+)\.(\d+)\.(\d+)/.exec(version);
  return match ? { major: Number(match[1]), minor: Number(match[2]) } : undefined;
};

/** A target branch can take the bump only when it is on the same major and minor the source commit started from. */
export const isSameReleaseLine = (current: string, from: string): boolean => {
  const a = parseVersion(current);
  const b = parseVersion(from);
  return !!a && !!b && a.major === b.major && a.minor === b.minor;
};

/**
 * Applies the version changes to the target branch's package.json text, keeping everything else as it is.
 * Returns an error message instead when a changed package is missing on the target branch or is on another
 * release line there, because then the backport is a bigger upgrade than the source PR.
 */
export const applyVersionChanges = (
  packageJson: string,
  changes: Map<string, VersionChange>,
): { content: string } | { error: string } => {
  const lines = packageJson.split('\n');
  for (const [name, { from, to }] of changes) {
    let found = false;
    for (let i = 0; i < lines.length; i++) {
      const match = /^(\s+)"([^"]+)": "([^"]+)"(,?)$/.exec(lines[i]);
      if (!match || match[2] !== name) continue;
      found = true;
      const [, indent, , current, comma] = match;
      if (!isSameReleaseLine(current, from)) {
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

const getPnpmVersion = (packageJson: string): string | undefined => {
  const { packageManager } = JSON.parse(packageJson) as { packageManager?: string };
  return /^pnpm@(\d+\.\d+\.\d+)/.exec(packageManager ?? '')?.[1];
};

const CONFLICT_MARKER = /^(<<<<<<<|=======|>>>>>>>)( |$)/m;

export const createDependencyConflictFixer =
  (run: RunCommand = runCommand) =>
  async ({ files, directory, logger, targetBranch }: AutoFixConflictsArgs): Promise<boolean> => {
    const relativeFiles = files.map((file) => path.relative(directory, file));
    const unfixable = relativeFiles.filter((file) => !FIXABLE_FILES.has(file));
    if (unfixable.length > 0) {
      logger.info(
        `[AUTOFIX] ${targetBranch}: not a dependency-only conflict (${unfixable.join(', ')}), skipping`,
      );
      return false;
    }

    try {
      const packageJsonPath = path.join(directory, PACKAGE_JSON);
      if (relativeFiles.includes(PACKAGE_JSON)) {
        const diff = await run(
          'git',
          ['diff', 'CHERRY_PICK_HEAD^', 'CHERRY_PICK_HEAD', '--', PACKAGE_JSON],
          directory,
        );
        const changes = parseVersionChanges(diff);
        if (changes.size === 0) {
          logger.info(
            `[AUTOFIX] ${targetBranch}: the source commit changes no dependency versions in ${PACKAGE_JSON}`,
          );
          return false;
        }
        const targetPackageJson = await run('git', ['show', `HEAD:${PACKAGE_JSON}`], directory);
        const result = applyVersionChanges(targetPackageJson, changes);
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
      await run(
        'npx',
        [
          '--yes',
          `pnpm@${pnpmVersion}`,
          'install',
          '--lockfile-only',
          '--ignore-scripts',
          '--no-frozen-lockfile',
        ],
        directory,
      );

      await run('git', ['add', PACKAGE_JSON, LOCKFILE], directory);
      const unmerged = await run('git', ['diff', '--name-only', '--diff-filter=U'], directory);
      if (unmerged.trim() !== '') {
        logger.info(`[AUTOFIX] ${targetBranch}: files still unmerged: ${unmerged.trim()}`);
        return false;
      }

      logger.info(`[AUTOFIX] ${targetBranch}: resolved ${relativeFiles.join(', ')}`);
      return true;
    } catch (error) {
      logger.warn(`[AUTOFIX] ${targetBranch}: ${(error as Error).message}`);
      return false;
    }
  };
