# On-Merge Github Action

This github action is run when a pull request is merged into the default branch (usually "main"). It is responsible for backporting the changes to the appropriate branches, and adjusting labels on the PR.

The current logic is as follows:

1. If the PR has a `backport` label - indicating that a backport PR was closed, it will find the original PR, and append the version to the labels.
2. If the PR has a `backport:version` label, and a `vX.Y.Z` label that points to the current target branch's version, the label will be fixed to `backport:skip`.
3. If the PR has a `backport:version` label, used together with `vX.Y.Z` target version labels, backports will be initiated to the targets' corresponding branches (derived from the `X.Z` part of the labels).
4. If the PR has a `backport:all-open` label, backports will be initiated to all open branches, as derived from `versions.json` in Kibana's `HEAD/main`.
5. If the PR has `backport:version` and an older `vX.Y.Z` label, release branches from `versions.json` that sit between that label and main are named in a comment. The label is not added, and those branches are not backport targets. A `v8.19` label does not mention `9.x`. Branches that already have an open or merged `backport/<branch>/pr-<number>` pull request are skipped, so a later version label can re-run the action without opening a second backport.
6. If a backport's cherry-pick conflicts only in the root `package.json` and `pnpm-lock.yaml`, and the source commit changes dependency versions in `package.json`, the conflict is resolved automatically: the target branch keeps its own `package.json` with only those version changes applied, and `pnpm-lock.yaml` is regenerated from the target branch's lockfile with `pnpm install --lockfile-only` (pnpm is fetched with `npx`, so the runner needs npm registry access). The backport PR gets the `dependency-conflicts-auto-resolved` label and auto-merges like any other backport. The conflict stays, and the backport to that branch fails, when any of these holds:
   - another file conflicts;
   - the source commit changes no dependency versions in `package.json` (a lockfile-only re-lock);
   - `package.json` conflicts and the source commit also changes something other than versions there, such as an added package or resolution;
   - a changed package is missing on the target branch, is listed there more often than the source commit changes it, is on another major or minor, or is already at or above the new version;
   - `packageManager` names no pnpm version, or pnpm fails or runs longer than 5 minutes;
   - the result is identical to the target branch, because it already has the change.
