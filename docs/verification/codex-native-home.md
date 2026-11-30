# Sign in to a NightShift-owned native Codex home

This mode keeps native Codex authentication, refresh state, settings, sessions,
and history in a separate per-instance home. It imports nothing from your
personal Codex home. Real account sign-in and refresh qualification remain
pending until you perform the sign-in yourself.

See [offline qualification results](codex-home-qualification.md) for the reviewed
commits, synthetic checks, fixed custom-provider regression, and remaining
real-account acceptance work.

## Opt in

Stop active Codex turns and stop NightShift before editing its configuration.
In the intended instance's existing `config` object in `DATA_DIR/config.json`,
add `"nativeHome": "app-owned"`. Keep its existing CLI and approval settings.
For example, the relevant instance entry can look like this:

```json
"codex": {
  "driver": "codex",
  "config": { "cli": "codex", "fullAuto": false, "nativeHome": "app-owned" }
}
```

This is an explicit local configuration option. There is no automatic migration
or settings toggle. Do not add `authMode`, `endpoint`, or `managed` to this
instance. Those select separate billing routes and cannot be combined with this
option. Team Cloud's audience homes are also separate and reject this option.
Direct API, Company, and ChatGPT-plan instances retain their existing behavior.

The home is `DATA_DIR/providers/codex-native/SHA256(instanceId)/codex`.
It is separate from `providers/codex-own`, which can contain personal-home links.
Changing the instance ID or data directory selects another home.
The initial `config.toml` selects file-backed authentication. Later edits to
that owned config stay in place. Do not copy or link your personal Codex files
into it. A linked file, hardlinked file, directory junction, or symlink in this
home causes the provider to refuse operations. Keep this directory on a trusted
local filesystem; the checks do not protect against concurrent malicious
filesystem replacement after a check.

## Complete sign-in yourself

On native Windows, configure a supported Windows sandbox in this owned home's
`config.toml` before running acceptance turns. The isolated acceptance profile
on this machine used:

```toml
[windows]
sandbox = "unelevated"
```

The installed CLI `0.172.0` returned a read-only session for a workspace-write
request until that setting was supplied; the driver correctly refused to send
the prompt. With it, the session resolved to workspace-write with network
disabled and Ask approvals. This setting was applied only to acceptance data.
See the [existing sandbox verification recipe](codex-instructions.md#sandbox-consistency)
and [Windows sandbox documentation](https://learn.chatgpt.com/docs/windows/windows-sandbox).

Restart NightShift with the reviewed code and the intended data directory.
Open Settings, then the native Codex provider's **Connect ChatGPT** control.
Complete the displayed sign-in yourself. The existing native controller runs
login, status, and logout against the new home. It does not use the separate
ChatGPT-plan OAuth/token bridge.

Alternatively, run the following in your own PowerShell terminal from the
NightShift repository. Set `OMB_DATA_DIR` to the same absolute data directory
used by that NightShift instance first, if it uses a custom one. Replace `codex`
in the resolver with the exact instance ID, and use that instance's configured
CLI for the login command. The resolver prepares only the owned home; it does
not change any provider configuration or read credentials.

```powershell
$ownedHome = node --experimental-strip-types --input-type=module -e "import { ownedNativeCodexEnv } from './server/drivers/codex-owned-home.ts'; const env = {}; ownedNativeCodexEnv(env, 'codex'); console.log(env.CODEX_HOME);"
if ($LASTEXITCODE -ne 0) { throw 'Could not prepare the native Codex home' }
$previousCodexHome = $env:CODEX_HOME
$previousSqliteHome = $env:CODEX_SQLITE_HOME
$previousApiKey = $env:OPENAI_API_KEY
try {
  $env:CODEX_HOME = $ownedHome
  $env:CODEX_SQLITE_HOME = $ownedHome
  Remove-Item Env:OPENAI_API_KEY -ErrorAction SilentlyContinue
  Push-Location -LiteralPath $ownedHome
  try { codex login } finally { Pop-Location }
} finally {
  $env:CODEX_HOME = $previousCodexHome
  $env:CODEX_SQLITE_HOME = $previousSqliteHome
  $env:OPENAI_API_KEY = $previousApiKey
}
```

Do not send tokens or one-time codes to an agent. Refresh the provider status
after sign-in. Confirm the intended account, then run a small native turn.
After stopping active turns, sign out through that same provider and confirm
it stays signed out after restart. Reconnect only when you intend to do so.
Existing personal-mode sessions live in another home and cannot be resumed
from this one; start a fresh native session when switching modes.

## Run offline regression checks

```sh
pnpm exec vitest run server/drivers/codex-owned-home.test.ts server/drivers/codex-isolation-unavailable.test.ts server/drivers/codex-login.test.ts server/drivers/codex-identity.test.ts server/drivers/codex-process.test.ts server/drivers/codex-plan-token.test.ts server/codex-endpoints.test.ts
```

The fixtures use synthetic credentials and real fake-CLI subprocesses, deny
file links, and compare synthetic personal auth/config/history bytes. They
cover separate homes, sign-in/status/catalog/account probes, atomic credential
replacement, native provider selection on start/resume, process and instance
restart, sign-out persistence, and refusal of linked homes or credentials.
The catalog-cache regression prevents importing personal-mode model choices.
An atomic synthetic replacement proves file ownership, not a real Codex refresh
exchange. These checks make no claim about real account sign-in or token renewal.
