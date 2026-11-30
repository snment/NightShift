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

The additional legacy `codex-shared-home.test.ts` suite had nine failures on this
machine. Running that suite on untouched commit `99225b3bd` also produced nine
failures. The suite expects file/directory symlinks that this Windows process
cannot create: direct attempts fail with `EPERM`, and dependent assertions fail
when links are missing. Some test names/assertions changed in the isolation
commit; the baseline and candidate names are retained separately in the evidence.
Do not report the entire adjacent suite as passing or all full-suite failures as
pre-existing. These failures do not exercise the new unlinked app-owned home.

The separate historical claim of 192 failures across 65 files remains unverified.

## Next action: user-operated sign-in

Use [the owned-home sign-in guide](codex-native-home.md) with this reviewed local
branch. Choose a separate acceptance data directory outside the repository and
outside the live app's data directory. Set `OMB_DATA_DIR` explicitly before
resolving the owned home; do not leave it pointing at the live app by default.
The native instance must use `nativeHome: "app-owned"`, with no billing-route
options. Keep Ask approval settings.

Complete sign-in yourself, confirm the intended account, and run a small native
turn. Keep the acceptance instance stopped before any configuration change.
Do not send tokens or one-time codes to an agent or copy personal auth files.

After sign-in, qualify real restart/sign-out/refresh behavior, then perform the
three unattended gateway research trials in isolated acceptance data. Offline
qualification does not approve a push, a production migration, or a deployment.
