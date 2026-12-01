# Vitest baseline comparison

All 32 shard pairs completed on 2026-12-01. Baseline was 99225b3bd.
The current checkout accumulated fixture fixes during the run. Targeted
reruns verified those changes. Counts use distinct relative file paths
and full test names.

| Original shard outcome | Current | Baseline |
| --- | ---: | ---: |
| Passed | 38,603 | 38,605 |
| Failed | 393 | 381 |
| Skipped | 1,357 | 1,348 |
| Todo | 3 | 3 |

Of the 393 current failures, 374 also failed on baseline and 19 passed on
isolated reruns. Two baseline matches required explicit mapping because
their test names changed. No assertion failure remains unclassified.
[Detailed classification and report hashes](evidence/codex-home/2026-12-01-full-comparison.json).

Codex fixture changes give fake instances disposable app-owned homes.
Dedicated isolation refusal tests passed. Skill-bench, cloud startup,
and independent-thread failures passed without code changes on isolated
reruns. Documentation checks passed after adding a missing index link
and correcting a test path.

Two original suite-level setup errors were recorded separately.
Published-apps passed seven tests on each checkout in isolation.
Phone-relay failed the same two tests with fetch errors on both checkouts.
Those reruns do not establish the cause of the original setup errors.

The combined Codex run and supporting suites are recorded in the
[qualification guide](codex-home-qualification.md). Server typecheck,
scoped lint, evidence JSON parsing, and diff whitespace checks passed.

This comparison covers Vitest. Ancillary broker, Electron node-test, and
packaged-server runners were outside this run. Baseline failures remain
unresolved. Real Codex sign-out persistence and token refresh remain open.
The comparison establishes readiness for diff review, with push requiring
the user's exact-diff approval.

## Local evidence and commands

Raw reports remain under .omb-scratch/suite-triage/. Each shard has a JSON
report, log, and exit-status file. The evidence records hashes for all
64 original reports.

Run the local batch runner with Node and a shard range, for example
node .omb-scratch/suite-triage/run-shards.mjs 1 32.
It uses two Vitest workers per checkout and resumes completed reports.
After all shards and follow-ups finish, run
node .omb-scratch/suite-triage/consolidate.mjs.
These local scripts and raw reports are ignored workspace artifacts.
