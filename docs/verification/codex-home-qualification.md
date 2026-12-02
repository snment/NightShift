# Native Codex home qualification

## Result on 2026-11-30

The app-owned path passed offline qualification on Windows. Real account sign-in
and refresh are still unqualified. No real credentials or live app data were used.

Original commits `59dd48386` and `16e0e209a` were reviewed against `99225b3bd`.
The local qualification branch `verify/codex-home-qualification` contains their
copies `cefe8f90c` and `6b72e776c`, plus the tracker and gateway verification work.
The original `nightshift/phase0` and `docs/sprint-handoff` branches were preserved.

An independent read-only review found one regression: the new history guard
required an OpenAI login even for local/custom model providers. A synthetic
external home with no `auth.json` reproduced `isolation_unavailable` before the
fix. Custom-provider turns now use a separate `codex-local` history home without
importing personal OpenAI credentials. Official ChatGPT turns still require
verifiable isolation. All callers of the isolation helper use the updated options
argument.

The new fixture uses the repository fake Codex subprocess, verifies custom-provider
selection, checks both home variables, and checks that synthetic personal history
and credentials remain unchanged. Another check verifies that local-provider
isolation does not import an existing personal OpenAI login or require its keyring.

## Reproduce offline checks

Run from the qualification branch:

```text
pnpm exec vitest run server/drivers/codex-owned-home.test.ts server/drivers/codex-isolation-unavailable.test.ts server/drivers/codex-login.test.ts server/drivers/codex-identity.test.ts server/drivers/codex-process.test.ts server/drivers/codex-plan-token.test.ts server/codex-endpoints.test.ts server/drivers/codex-catalog.test.ts server/drivers/codex-device-auth.test.ts
pnpm exec vitest run server/drivers/codex.test.ts -t "sends the local provider when the picker id is custom-encoded"
pnpm exec tsc -p tsconfig.server.json
pnpm exec oxlint --deny-warnings server/drivers/codex.ts server/drivers/codex-config.ts server/drivers/codex-shared-home.ts server/drivers/codex-owned-home.ts server/drivers/codex-isolation-unavailable.test.ts server/drivers/codex-owned-home.test.ts server/drivers/codex-shared-home.test.ts
```

The nine-file run passed 95 tests, with one existing pending test. The selected
existing custom-provider test also passed; the other 322 tests in that file were
not selected. Server typecheck and scoped lint passed.

The owned-home checks exercise synthetic login/status/logout, catalog and account
probes, background calls, start/resume, process and instance restart, atomic
synthetic credential replacement, separate instance homes, linked-file refusal,
and sign-out persistence. They do not verify a real provider refresh exchange.

See the [machine-readable summary](evidence/codex-home/2026-11-30-offline.json).

## Baseline limitations

The additional legacy `server/drivers/codex-shared-home.test.ts` suite had nine failures on this
machine. Running that suite on untouched commit `99225b3bd` also produced nine
failures. The suite expects file/directory symlinks that this Windows process
cannot create: direct attempts fail with `EPERM`, and dependent assertions fail
when links are missing. Some test names/assertions changed in the isolation
commit; the baseline and candidate names are retained separately in the evidence.
Do not report the entire adjacent suite as passing or all full-suite failures as
pre-existing. These failures do not exercise the new unlinked app-owned home.

The separate historical claim of 192 failures across 65 files remains unverified.

## Real account verification and remaining checks

The separate acceptance profile passed a real production-driver turn and
three unattended Researcher gateway trials on 2026-11-30. After the user
reported logout and login, another native turn passed and authentication
remained present after driver recreation. See the
[live gateway and reconnect evidence](codex-gateway-live.md).

On 2026-12-02 UTC, driver sign-out persisted after instance recreation and
a fresh CLI status check. The user reconnected. The installed app-server
accepted account/read with refreshToken true, returned a ChatGPT account,
and rewrote the credential file. The probe checked file metadata only.
A subsequent real production-driver turn returned NIGHTSHIFT_ISOLATED_OK,
and authentication remained present after driver recreation.

[Sign-out evidence](evidence/codex-home/2026-12-02-signout.json) and
[refresh and reconnect evidence](evidence/codex-home/2026-12-02-auth-qualification.json)
record these checks. The refresh used the supported proactive request,
whose generated schema describes the managed-auth refresh-token flow.
The acceptance home remains separate from live app data. Sign-in stays
user-operated.

## Test fixture comparison

The combined Codex run after the fixture corrections at 109d61eda passed
342 tests, failed 11, and had one pending test. Baseline 99225b3bd passed
323 tests, failed 11, and had one pending test. Nine failures match by file
and full test name. Two shared-home cases have revised names and assertions
on the branch. The two driver failures also failed on baseline.

Supporting login, identity, process, plan token, endpoints, catalog, and
device auth suites passed 76 tests on each checkout, with one pending.
The review-loop and headless team-apply batch passed 176 tests on each.
Generic fake-server turn fixtures now use disposable app-owned homes.
Personal-home linking tests retain their dedicated homes.

Full-suite triage is ongoing. See the
[first eight shards comparison](evidence/codex-home/2026-12-01-shards-1-8.json)
and the canonical sprint tracker for subsequent results. A completed
comparison qualifies the local changes for review. Push approval remains
subject to the repository's exact-diff rule.
