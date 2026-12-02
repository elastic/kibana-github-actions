import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  applyVersionChanges,
  createDependencyConflictFixer,
  isSameReleaseLine,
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

const silentLogger = { info: () => undefined, warn: () => undefined };

describe('fixDependencyConflicts', () => {
  describe('parseVersionChanges', () => {
    it('returns the dependencies whose version changed', () => {
      expect([...parseVersionChanges(MSW_DIFF)]).to.eql([['msw', { from: '3.0.6', to: '3.0.7' }]]);
    });

    it('ignores lines that were only added or only removed', () => {
      const diff = `+    "byte-size": "9.0.2",\n-    "left-pad": "1.3.0",`;
      expect(parseVersionChanges(diff).size).to.eql(0);
    });

    it('skips a dependency listed twice with different versions', () => {
      const diff = [
        '-    "foo": "1.0.0",',
        '+    "foo": "1.0.1",',
        '-    "foo": "2.0.0",',
        '+    "foo": "2.0.1",',
      ].join('\n');
      expect(parseVersionChanges(diff).size).to.eql(0);
    });
  });

  describe('isSameReleaseLine', () => {
    it('accepts a different patch version', () => {
      expect(isSameReleaseLine('3.0.5', '3.0.6')).to.eql(true);
      expect(isSameReleaseLine('^12.11.1', '12.11.6')).to.eql(true);
    });

    it('rejects an older minor or major', () => {
      expect(isSameReleaseLine('12.4.2', '12.11.1')).to.eql(false);
      expect(isSameReleaseLine('2.15.0', '3.0.6')).to.eql(false);
    });

    it('rejects versions it cannot parse', () => {
      expect(isSameReleaseLine('link:packages/foo', '1.0.0')).to.eql(false);
    });
  });

  describe('applyVersionChanges', () => {
    it("sets the new version and keeps the target branch's other lines", () => {
      const result = applyVersionChanges(TARGET_PACKAGE_JSON, parseVersionChanges(MSW_DIFF));
      expect(result).to.eql({ content: TARGET_PACKAGE_JSON.replace('"msw": "3.0.6"', '"msw": "3.0.7"') });
    });

    it('refuses when the target branch is on another major', () => {
      const result = applyVersionChanges(
        TARGET_PACKAGE_JSON.replace('"msw": "3.0.6"', '"msw": "2.11.6"'),
        parseVersionChanges(MSW_DIFF),
      );
      expect(result).to.eql({
        error: 'msw is 2.11.6 on the target branch, the source commit bumps it from 3.0.6',
      });
    });

    it('refuses when the package is missing on the target branch', () => {
      const result = applyVersionChanges(
        TARGET_PACKAGE_JSON.replace('"msw": "3.0.6",\n', ''),
        parseVersionChanges(MSW_DIFF),
      );
      expect(result).to.eql({ error: "msw is not in the target branch's package.json" });
    });
  });

  describe('createDependencyConflictFixer', () => {
    let directory: string;
    let calls: string[];

    const fakeRun =
      (outputs: Record<string, string> = {}): RunCommand =>
      async (command, args) => {
        const call = [command, ...args].join(' ');
        calls.push(call);
        return outputs[call] ?? '';
      };

    beforeEach(() => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'autofix-'));
      calls = [];
    });

    afterEach(() => {
      fs.rmSync(directory, { recursive: true, force: true });
    });

    const fix = (run: RunCommand, files: string[]) =>
      createDependencyConflictFixer(run)({
        files: files.map((file) => path.join(directory, file)),
        directory,
        logger: silentLogger,
        targetBranch: '9.5',
      });

    it('leaves conflicts in other files to the backport tool', async () => {
      expect(await fix(fakeRun(), ['package.json', 'src/index.ts'])).to.eql(false);
      expect(calls).to.eql([]);
    });

    it('applies the version change and regenerates the lockfile', async () => {
      const run = fakeRun({
        'git diff CHERRY_PICK_HEAD^ CHERRY_PICK_HEAD -- package.json': MSW_DIFF,
        'git show HEAD:package.json': TARGET_PACKAGE_JSON,
      });

      expect(await fix(run, ['package.json', 'pnpm-lock.yaml'])).to.eql(true);
      expect(fs.readFileSync(path.join(directory, 'package.json'), 'utf8')).to.contain('"msw": "3.0.7"');
      expect(calls.slice(2)).to.eql([
        'git checkout HEAD -- pnpm-lock.yaml',
        'npx --yes pnpm@12.17.0 install --lockfile-only --ignore-scripts --no-frozen-lockfile',
        'git add package.json pnpm-lock.yaml',
        'git diff --name-only --diff-filter=U',
      ]);
    });

    it('regenerates only the lockfile when package.json merged cleanly', async () => {
      fs.writeFileSync(
        path.join(directory, 'package.json'),
        TARGET_PACKAGE_JSON.replace('"msw": "3.0.6"', '"msw": "3.0.7"'),
      );

      expect(await fix(fakeRun(), ['pnpm-lock.yaml'])).to.eql(true);
      expect(calls[0]).to.eql('git checkout HEAD -- pnpm-lock.yaml');
    });

    it('gives up when the target branch is on another major', async () => {
      const run = fakeRun({
        'git diff CHERRY_PICK_HEAD^ CHERRY_PICK_HEAD -- package.json': MSW_DIFF,
        'git show HEAD:package.json': TARGET_PACKAGE_JSON.replace('"msw": "3.0.6"', '"msw": "2.11.6"'),
      });

      expect(await fix(run, ['package.json', 'pnpm-lock.yaml'])).to.eql(false);
      expect(calls).to.have.length(2);
    });

    it('gives up when pnpm fails', async () => {
      fs.writeFileSync(path.join(directory, 'package.json'), TARGET_PACKAGE_JSON);
      const run: RunCommand = async (command) => {
        if (command === 'npx') throw new Error('npx exited with 1');
        return '';
      };

      expect(await fix(run, ['pnpm-lock.yaml'])).to.eql(false);
    });
  });
});
