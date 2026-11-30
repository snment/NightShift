# Real Codex gateway trials

## Recorded result on 2026-11-30

The designated app-owned acceptance home reported `Logged in using ChatGPT`.
The production Codex driver completed a real `gpt-6.1-sol` turn with the requested
reply, no tools, and Ask approvals. Authentication remained present after driver
disposal and recreation. Real token refresh and sign-out persistence are not
claimed.

Three research tasks then reached Done in three distinct conversations on an
isolated service-trust server. Each searched through SearXNG, opened an official
Node.js page, and wrote a packet in its own throwaway worktree. All six gateway
requests have matching decisions and successful results. All three packets
passed the production packet validator and same-task URL/access-date provenance
checks after server shutdown.

Evidence:

- [Three trials and validation](evidence/codex-gateway-live/2026-11-30-three-trials.json).
- [Passing real driver smoke](evidence/codex-gateway-live/2026-11-30-smoke-passed.json).
- [Initial sandbox refusal](evidence/codex-gateway-live/2026-11-30-smoke-initial.json).
- [Initial service setup refusal](evidence/codex-gateway-live/2026-11-30-service-setup-refusal.json).

The initial setup attempt tried to create tasks through an owner-only API and
was correctly refused under service trust. No research turn ran in that attempt.
The working runner seeds blocked fixture tasks before starting the server, then
uses the existing permitted Keeper `resume` transition. It never changes the
service allowlist, mints a paired session, signs in as the app owner, sends a user
message, or answers an owner card. This exercises unattended research tasks, not
the weekly scheduler or authenticated `team apply --check`.

## Attribution and limits

The runner made zero send-message API calls. The application records the internal
handoff as one `role: user` row per research conversation; these rows have no
human sender. The usage ledger attributes all three Researcher turns to
`trigger.kind: bot`. The evidence records both facts; zero operator-sent user
messages does not mean zero internally stored user-role rows. There were no
permission cards in the three Researcher conversations and no owner approvals.

All five fixture bots were at Ask with auto-approve off. Research allowances
alone covered gateway search, page opens, and packet writes. Native search stayed
disabled. Credentials were not copied or included in evidence; the CLI and
driver used only the separately signed-in acceptance home.

The third Keeper report was not awaited before this recorded run stopped its
server. Its delivery is not part of the Researcher gateway gate. The runner now
waits for reports to settle before stopping its process tree; that additional
settlement wait was not exercised by this recorded run. The acceptance data and
worktrees were retained, and the named SearXNG verification container was removed.
Source was local commit `e3f24d9e0` with the verification runner in the working
tree. These results do not qualify the multiplayer release or prove OS sandbox
enforcement, real refresh, or sign-out persistence.

## Reproduce

First use the [owned-home guide](codex-native-home.md) to prepare a separate
acceptance profile and complete sign-in yourself. Its root must contain
`acceptance-profile.json` with `purpose: "nightshift-codex-acceptance"` and
`instanceId: "codex"`; the runner refuses a profile without this explicit marker.
Do not designate live app data. Start the pinned SearXNG verification service
using the [gateway recipe](nightshift-gateway.md).

From the reviewed repository branch, use the local non-secret session metadata:

```powershell
$session = Get-Content .omb-scratch/codex-acceptance-session.json -Raw | ConvertFrom-Json
$env:OMB_DATA_DIR = $session.dataDir
$env:NIGHTSHIFT_ACCEPTANCE_DATA = $session.dataDir
$env:HOME = $session.dataDir
$env:USERPROFILE = $session.dataDir
$env:NIGHTSHIFT_CODEX_CLI = Join-Path (Split-Path (Get-Command codex).Source) 'node_modules\@openai\codex\bin\codex.js'
$env:NIGHTSHIFT_GIT = (Get-Command git).Source
$env:NIGHTSHIFT_ACCEPTANCE_REPORT = Join-Path (Get-Location) ('.omb-scratch/codex-gateway-' + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() + '.json')
Remove-Item Env:OPENAI_API_KEY -ErrorAction SilentlyContinue
node --experimental-strip-types scripts/verify-nightshift-codex-acceptance.mjs
```

This spends real model quota. Keep each failed report; the runner refuses to
overwrite an existing report. It uses a sealed server environment, the production
store/review loop, the existing worktree implementation, and the mapped headless
Keeper transition. No user messages or owner approvals are needed during trials.

Afterward, remove only the named verification compose project using the gateway
recipe. Keep the designated acceptance home until user-operated sign-out and
reconnection checks are complete. Do not delete signed-in data as fixture cleanup.

## Reconnect check

On 2026-11-30 the user reported logout followed by login in the same isolated
acceptance home. A new production-driver turn returned NIGHTSHIFT_ISOLATED_OK,
with zero tool requests and no runtime errors. Authentication remained present
after driver recreation. See the [reconnect evidence](evidence/codex-gateway-live/2026-11-30-reconnect.json).
The intermediate signed-out state was not observed. This verifies post-login
use and driver recreation, not sign-out persistence or real token refresh.
