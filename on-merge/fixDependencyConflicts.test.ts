import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  applyVersionChanges,
  AutoFixConflictsHandler,
  createDependencyConflictFixer,
  isSameMajorMinor,
  parseVersionChanges,
  RunCommand,
} from './fixDependencyConflicts';

// package.json diff of elastic/kibana#308734 (msw 3.0.6 -> 3.0.7)
const MSW_DIFF = `diff --git a/package.json b/package.json
index 1111111..2222222 100644
--- a/package.json
+++ b/package.json
@@ -2297,7 +2297,7 @@
     "mochawesome-merge": "^4.3.0",
     "mock-fs": "^5.1.2",
     "ms-chromium-edge-driver": "^0.5.1",
-    "msw": "3.0.6",
+    "msw": "3.0.7",
     "nock": "14.0.17",
     "node-stream-zip": "^1.15.0",
     "nyc": "^17.1.0",
`;

// msw sits next to a nock version that differs from main, as on 9.5
const TARGET_PACKAGE_JSON = `{
  "name": "kibana",
  "packageManager": "pnpm@12.17.0",
  "devDependencies": {
    "ms-chromium-edge-driver": "^0.5.1",
    "msw": "3.0.6",
    "nock": "12.0.3"
  }
}
`;

const UNMERGED = 'git diff --name-only --diff-filter=U';
const SOURCE_DIFF = 'git diff CHERRY_PICK_HEAD^ CHERRY_PICK_HEAD -- package.json';
const TARGET_SHOW = 'git show HEAD:package.json';
const LOCKFILE_RESET = 'git checkout HEAD -- pnpm-lock.yaml';
const PNPM = 'npx --yes pnpm@12.17.0 install --lockfile-only --ignore-scripts --no-frozen-lockfile';
const STAGE = 'git add package.json pnpm-lock.yaml';
const STAGED_CHANGES = 'git diff --cached --name-only HEAD';

type HandlerArgs = Parameters<AutoFixConflictsHandler>[0];
const silentLogger = { info: () => undefined, warn: () => undefined } as unknown as HandlerArgs['logger'];

describe('fixDependencyConflicts', () => {
  describe('parseVersionChanges', () => {
    it('returns the dependencies whose version changed', () => {
      const { changes, otherChangedLines } = parseVersionChanges(MSW_DIFF);
      expect([...changes]).to.eql([['msw', { from: '3.0.6', to: '3.0.7', occurrences: 1 }]]);
      expect(otherChangedLines).to.eql([]);
    });

    it('reports lines that were only added or only removed', () => {
      const { changes, otherChangedLines } = parseVersionChanges(
        `+    "byte-size": "9.0.2",\n-    "left-pad": "1.3.0",`,
      );
      expect(changes.size).to.eql(0);
      expect(otherChangedLines).to.eql(['-"left-pad": "1.3.0"', '+"byte-size": "9.0.2"']);
    });

    it('reports a line whose only change is a trailing comma', () => {
      const { changes, otherChangedLines } = parseVersionChanges(
        `-    "zod": "3.25.0"\n+    "zod": "3.25.0",\n+    "zx": "8.1.0"`,
      );
      expect(changes.size).to.eql(0);
      expect(otherChangedLines).to.have.length(3);
    });

    it('keeps the bump and reports a resolution added next to it', () => {
      // shape of elastic/kibana#304867
      const { changes, otherChangedLines } = parseVersionChanges(
        `-    "just-bash": "3.4.2",\n+    "just-bash": "3.6.0",\n+    "guarded-fetch/undici": ">=7.29.1 <8.0.0",`,
      );
      expect([...changes.keys()]).to.eql(['just-bash']);
      expect(otherChangedLines).to.eql(['+"guarded-fetch/undici": ">=7.29.1 <8.0.0"']);
    });

    it('reports a dependency listed twice with different versions', () => {
      const { changes, otherChangedLines } = parseVersionChanges(
        ['-    "foo": "1.0.0",', '+    "foo": "1.0.1",', '-    "foo": "2.0.0",', '+    "foo": "2.0.1",'].join(
          '\n',
        ),
      );
      expect(changes.size).to.eql(0);
      expect(otherChangedLines).to.have.length(4);
    });

    it('counts a dependency listed twice with the same versions', () => {
      const { changes } = parseVersionChanges(
        ['-    "foo": "1.0.0",', '+    "foo": "1.0.1",', '-    "foo": "1.0.0",', '+    "foo": "1.0.1",'].join(
          '\n',
        ),
      );
      expect(changes.get('foo')).to.eql({ from: '1.0.0', to: '1.0.1', occurrences: 2 });
    });
  });

  describe('isSameMajorMinor', () => {
    it('accepts a different patch version', () => {
      expect(isSameMajorMinor('3.0.5', '3.0.6')).to.eql(true);
      expect(isSameMajorMinor('^12.11.1', '12.11.6')).to.eql(true);
    });

    it('rejects an older minor or major', () => {
      expect(isSameMajorMinor('12.4.2', '12.11.1')).to.eql(false);
      expect(isSameMajorMinor('2.15.0', '3.0.6')).to.eql(false);
    });

    it('rejects versions it cannot parse', () => {
      expect(isSameMajorMinor('link:packages/foo', '1.0.0')).to.eql(false);
    });
  });

  describe('applyVersionChanges', () => {
    const mswChanges = () => parseVersionChanges(MSW_DIFF).changes;

    it("sets the new version and keeps the target branch's other lines", () => {
      expect(applyVersionChanges(TARGET_PACKAGE_JSON, mswChanges())).to.eql({
        content: TARGET_PACKAGE_JSON.replace('"msw": "3.0.6"', '"msw": "3.0.7"'),
      });
    });

    it('refuses when the target branch is on another major', () => {
      expect(
        applyVersionChanges(TARGET_PACKAGE_JSON.replace('"msw": "3.0.6"', '"msw": "2.11.6"'), mswChanges()),
      ).to.eql({ error: 'msw is 2.11.6 on the target branch, the source commit bumps it from 3.0.6' });
    });

    it('refuses when the target branch is already ahead', () => {
      expect(
        applyVersionChanges(TARGET_PACKAGE_JSON.replace('"msw": "3.0.6"', '"msw": "3.0.8"'), mswChanges()),
      ).to.eql({ error: 'msw is already 3.0.8 on the target branch, at or above 3.0.7' });
    });

    it('refuses when the target branch already has the new version', () => {
      expect(
        applyVersionChanges(TARGET_PACKAGE_JSON.replace('"msw": "3.0.6"', '"msw": "3.0.7"'), mswChanges()),
      ).to.eql({ error: 'msw is already 3.0.7 on the target branch, at or above 3.0.7' });
    });

    it('refuses when the package is missing on the target branch', () => {
      expect(
        applyVersionChanges(TARGET_PACKAGE_JSON.replace('    "msw": "3.0.6",\n', ''), mswChanges()),
      ).to.eql({
        error: "msw is not in the target branch's package.json",
      });
    });

    it('refuses when the target branch lists the package more often than the source commit changes it', () => {
      const withResolution = TARGET_PACKAGE_JSON.replace(
        '"nock": "12.0.3"',
        '"nock": "12.0.3"\n  },\n  "resolutions": {\n    "msw": "3.0.6"',
      );
      expect(applyVersionChanges(withResolution, mswChanges())).to.eql({
        error: 'msw appears 2 times on the target branch, the source commit changes it 1 times',
      });
    });
  });

  describe('createDependencyConflictFixer', () => {
    let directory: string;
    let calls: string[];
    let resolvedBranches: Set<string>;

    // each call returns the next queued output for that command, or '' when none is queued;
    // a call outside the checkout is recorded with its directory, so the call list assertions catch it
    const fakeRun =
      (outputs: Record<string, string[]> = {}): RunCommand =>
      async (command, args, cwd) => {
        const call = [command, ...args].join(' ');
        calls.push(cwd === directory ? call : `${call} (in ${cwd})`);
        return outputs[call]?.shift() ?? '';
      };

    const fix = (run: RunCommand, files: string[]) =>
      createDependencyConflictFixer({ resolvedBranches, run })({
        files: files.map((file) => path.join(directory, file)),
        directory,
        logger: silentLogger,
        targetBranch: '9.5',
      });

    const readPackageJson = () => fs.readFileSync(path.join(directory, 'package.json'), 'utf8');

    beforeEach(() => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'autofix-'));
      fs.writeFileSync(path.join(directory, 'package.json'), TARGET_PACKAGE_JSON);
      calls = [];
      resolvedBranches = new Set();
    });

    afterEach(() => {
      fs.rmSync(directory, { recursive: true, force: true });
    });

    it('leaves a listed conflict outside dependency files to backport without running anything', async () => {
      expect(await fix(fakeRun(), ['package.json', 'src/index.ts'])).to.eql(false);
      expect(calls).to.eql([]);
    });

    it('gives up when git reports an unmerged file outside dependency files', async () => {
      const run = fakeRun({ [UNMERGED]: ['package.json\nsrc/old_mock.ts\n'] });

      expect(await fix(run, ['package.json'])).to.eql(false);
      expect(calls).to.eql([UNMERGED]);
    });

    it('applies the version change and regenerates the lockfile', async () => {
      const run = fakeRun({
        [UNMERGED]: ['package.json\npnpm-lock.yaml\n'],
        [SOURCE_DIFF]: [MSW_DIFF],
        [TARGET_SHOW]: [TARGET_PACKAGE_JSON],
        [STAGED_CHANGES]: ['package.json\npnpm-lock.yaml\n'],
      });

      expect(await fix(run, ['package.json', 'pnpm-lock.yaml'])).to.eql(true);
      expect(readPackageJson()).to.eql(TARGET_PACKAGE_JSON.replace('"msw": "3.0.6"', '"msw": "3.0.7"'));
      expect(calls).to.eql([
        UNMERGED,
        SOURCE_DIFF,
        TARGET_SHOW,
        LOCKFILE_RESET,
        PNPM,
        STAGE,
        UNMERGED,
        STAGED_CHANGES,
      ]);
      expect([...resolvedBranches]).to.eql(['9.5']);
    });

    it('regenerates only the lockfile when package.json merged cleanly', async () => {
      fs.writeFileSync(
        path.join(directory, 'package.json'),
        TARGET_PACKAGE_JSON.replace('"msw": "3.0.6"', '"msw": "3.0.7"'),
      );
      const run = fakeRun({
        [UNMERGED]: ['pnpm-lock.yaml\n'],
        [SOURCE_DIFF]: [MSW_DIFF],
        [STAGED_CHANGES]: ['package.json\npnpm-lock.yaml\n'],
      });

      expect(await fix(run, ['pnpm-lock.yaml'])).to.eql(true);
      expect(calls).to.eql([UNMERGED, SOURCE_DIFF, LOCKFILE_RESET, PNPM, STAGE, UNMERGED, STAGED_CHANGES]);
    });

    it('gives up when the target branch already has the changes', async () => {
      // elastic/kibana#304867 on 9.6, which an earlier backport already carries
      const run = fakeRun({ [UNMERGED]: ['pnpm-lock.yaml\n'], [SOURCE_DIFF]: [MSW_DIFF] });

      expect(await fix(run, ['pnpm-lock.yaml'])).to.eql(false);
      expect(calls).to.eql([UNMERGED, SOURCE_DIFF, LOCKFILE_RESET, PNPM, STAGE, UNMERGED, STAGED_CHANGES]);
      expect(resolvedBranches.size).to.eql(0);
    });

    it('gives up on a source commit that changes only the lockfile', async () => {
      // shape of elastic/kibana#301331, a re-lock with no package.json change
      const run = fakeRun({ [UNMERGED]: ['pnpm-lock.yaml\n'], [SOURCE_DIFF]: [''] });

      expect(await fix(run, ['pnpm-lock.yaml'])).to.eql(false);
      expect(calls).to.eql([UNMERGED, SOURCE_DIFF]);
      expect(resolvedBranches.size).to.eql(0);
    });

    it('gives up when the source commit changes more than versions in a conflicted package.json', async () => {
      const run = fakeRun({
        [UNMERGED]: ['package.json\npnpm-lock.yaml\n'],
        [SOURCE_DIFF]: [`${MSW_DIFF}+    "guarded-fetch/undici": ">=7.29.1 <8.0.0",\n`],
      });

      expect(await fix(run, ['package.json', 'pnpm-lock.yaml'])).to.eql(false);
      expect(calls).to.eql([UNMERGED, SOURCE_DIFF]);
      expect(readPackageJson()).to.eql(TARGET_PACKAGE_JSON);
    });

    it('gives up when the target branch is on another major', async () => {
      const run = fakeRun({
        [UNMERGED]: ['package.json\npnpm-lock.yaml\n'],
        [SOURCE_DIFF]: [MSW_DIFF],
        [TARGET_SHOW]: [TARGET_PACKAGE_JSON.replace('"msw": "3.0.6"', '"msw": "2.11.6"')],
      });

      expect(await fix(run, ['package.json', 'pnpm-lock.yaml'])).to.eql(false);
      expect(calls).to.eql([UNMERGED, SOURCE_DIFF, TARGET_SHOW]);
      expect(readPackageJson()).to.eql(TARGET_PACKAGE_JSON);
    });

    it('gives up when package.json names no pnpm version', async () => {
      fs.writeFileSync(
        path.join(directory, 'package.json'),
        TARGET_PACKAGE_JSON.replace('  "packageManager": "pnpm@12.17.0",\n', ''),
      );
      const run = fakeRun({ [UNMERGED]: ['pnpm-lock.yaml\n'], [SOURCE_DIFF]: [MSW_DIFF] });

      expect(await fix(run, ['pnpm-lock.yaml'])).to.eql(false);
      expect(calls).to.eql([UNMERGED, SOURCE_DIFF]);
    });

    it('gives up without staging anything when pnpm fails', async () => {
      const outputs = fakeRun({ [UNMERGED]: ['pnpm-lock.yaml\n'], [SOURCE_DIFF]: [MSW_DIFF] });
      const run: RunCommand = async (command, args, cwd) => {
        if (command === 'npx') throw new Error('npx failed: ERR_PNPM_FETCH_404');
        return outputs(command, args, cwd);
      };

      expect(await fix(run, ['pnpm-lock.yaml'])).to.eql(false);
      expect(calls).to.eql([UNMERGED, SOURCE_DIFF, LOCKFILE_RESET]);
      expect(resolvedBranches.size).to.eql(0);
    });

    it('gives up when files are still unmerged after staging', async () => {
      const run = fakeRun({
        [UNMERGED]: ['pnpm-lock.yaml\n', 'pnpm-lock.yaml\n'],
        [SOURCE_DIFF]: [MSW_DIFF],
      });

      expect(await fix(run, ['pnpm-lock.yaml'])).to.eql(false);
      expect(calls).to.eql([UNMERGED, SOURCE_DIFF, LOCKFILE_RESET, PNPM, STAGE, UNMERGED]);
      expect(resolvedBranches.size).to.eql(0);
    });
  });
});
