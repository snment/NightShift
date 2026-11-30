# NightShift gateway acceptance

## Scope

The gateway implementation is present. Backend verification and synthetic
authorization checks do not establish that unattended model-driven research
works. Keep the three fresh-conversation Codex trials as a separate gate.

## Run the checks

Start Docker Desktop's Linux engine. Generate a temporary service secret without
printing it; this command works in Windows PowerShell 5.1 and PowerShell 7:

```powershell
$env:SEARXNG_SECRET = node -p "require('node:crypto').randomBytes(32).toString('hex')"
docker compose -p nightshift-gateway-verify -f nightshift/search/compose.yaml up -d
```

Use this project name only for disposable verification. Port 8888 must be free;
do not replace an existing service. The compose file pins the image and mounts
the repository settings read-only. Run:

```text
node --experimental-strip-types scripts/verify-nightshift-gateway.mjs
pnpm exec vitest run server/review-loop/search-gateway.test.ts server/review-loop/live-search.test.ts server/review-loop/phase3.test.ts
pnpm exec vitest run server/review-loop/host.test.ts server/review-loop/routes.test.ts server/review-loop/subagent.test.ts server/review-loop/phase2.test.ts server/review-loop/review-loop.test.ts
pnpm exec oxlint --deny-warnings scripts/verify-nightshift-gateway.mjs
```

The probe forces SearXNG, uses no paid-backend key or model credentials, creates
synthetic Researcher/Builder identities, and removes its temporary gateway data.
It checks that every request has one decision and one terminal result, that a
different role is denied before search usage, and that successful page-open
provenance survives gateway recreation and is rejected for another task.

For server smoke verification, launch the isolated fake-engine fixture from
[the verification guide](README.md). Use only its printed URL:

```text
node --experimental-strip-types scripts/control-omb.ts launch
node --experimental-strip-types scripts/control-omb.ts doctor --url FIXTURE_URL
node --experimental-strip-types scripts/control-omb.ts new-bot --name GatewayFixtureProbe --url FIXTURE_URL
node --experimental-strip-types scripts/control-omb.ts send --bot BOT_ID --task THREAD_ID --text "Reply with the fixture greeting." --url FIXTURE_URL
node --experimental-strip-types scripts/control-omb.ts wait --bot BOT_ID --task THREAD_ID --timeout 30 --url FIXTURE_URL
node --experimental-strip-types scripts/control-omb.ts messages --bot BOT_ID --task THREAD_ID --limit 5 --url FIXTURE_URL
```

Require `settled` and the fake engine's reply in the resulting transcript.
This is a fake-engine smoke check, not a live Codex trial.

Stop the fixture with Ctrl-C in its launcher terminal. Remove only the
verification compose project, then clear the temporary service secret:

```powershell
docker compose -p nightshift-gateway-verify -f nightshift/search/compose.yaml down
Remove-Item Env:SEARXNG_SECRET
```

## Recorded on 2026-11-30

Source: `c5e89ebc7`, branch `docs/sprint-handoff`, with the probe and documentation
changes in the working tree. Node `v24.13.1`, pnpm `10.33.0`, Docker engine
`29.8.1`. Docker Desktop started normally; no privileged prerequisites changed.

- The eight focused test files passed, 136 tests total. See the
  [test summary](evidence/nightshift-gateway/2026-11-30-focused.json).
- The pinned SearXNG service returned 10 results. The gateway opened an official
  Node.js page, returned 5,534 characters, and recorded all three synthetic
  requests: two successes and one denial. Restart provenance and foreign-task
  rejection passed. See the [backend result](evidence/nightshift-gateway/2026-11-30-live-backend.json).
- The isolated server at `http://127.0.0.1:21613`, PID `34684`, passed doctor,
  then a fresh fake-engine conversation settled with `hello from fake claude`.
  See the [fixture summary](evidence/nightshift-gateway/2026-11-30-fixture.json).
- The documented .NET secret-generation expression failed in Windows
  PowerShell 5.1 because the static `RandomNumberGenerator.GetBytes` overload
  was unavailable. The Node crypto command above succeeded and launched the
  container. No secret was printed or saved in repository files.

The original fixture log remains at
`C:\Users\SNMENT\AppData\Local\Temp\openmausbot-verification-evidence\server-1796074121170-18856.log`.
The summaries are repository evidence; the temporary fixture home is disposable.

## Remaining acceptance work

Update: the three real Codex gateway trials passed on 2026-11-30. See
[real Codex gateway evidence](codex-gateway-live.md). The initial blockers below
describe the earlier backend-only check; real refresh/sign-out qualification and
full-suite triage still remain.

At the earlier backend-only checkpoint, three unattended Codex research runs
had not been performed and there was no qualified, signed-in isolated home. Subsequent
[offline qualification](codex-home-qualification.md) reviewed local commits
`59dd48386` and `16e0e209a` on `verify/codex-home-qualification`, fixed a
custom-provider regression, and passed the owned-home checks. User-operated
sign-in and real-account qualification still remain. Do not copy personal
credentials into fixtures or sign in as the owner to bypass this prerequisite.

After isolated Codex qualification and user-operated sign-in, run three fresh
research tasks and retain packet citations, task usage, gateway request IDs,
and matching decision/result records for every call. Require zero agent-answered
owner cards or owner sign-ins during the trials. Synthetic probe results cannot
substitute for those runs. Full-suite failure triage also remains outstanding.
