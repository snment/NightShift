# Controlled research search

NightShift supplies `web_search` and `web_open` through its existing agents
MCP integration, on Codex and other engines. Codex native hosted search stays
disabled in bot processes. There is no native-search or paid-backend fallback.

## Authorization and records

The agents proxy calls `/api/internal/nightshift/search`. The existing opaque
turn capability supplies bot and conversation identity. The server requires
an active agents capability, a Working research task in that conversation,
the Researcher role, and that tool's exact Researcher allowance. Extra caller
fields and suffix MCP names are refused. Other bots receive no gateway grant.
No permission card is auto-answered for this endpoint.

Every request gets a server ID. Before backend or page traffic, the gateway
appends and fsyncs its allow/deny decision in the monthly decision log. Failed
persistence fails closed. Phase records in `<data>/search-gateway.ndjson` are
also fsynced under that ID. Phases are started, backend-started, success,
failed, or denied. Several records describe one request. There is no automatic
retry; a new invocation gets a new ID and decision.

The result log records bot, thread, task, backend, status and successful open
URL/access time. It holds no query, page text, API key or upstream error body.
Search attempts and estimates are saved as task `search_usage` alongside
`token_usage`, before sending the request. Failed upstream attempts count.
SearXNG costs $0 per call. Brave's estimate is $0.005 per call, without assuming
free credits. Keeper token turns retain their existing ledger-only treatment.

Search results contain title, URL, snippet, backend publication date when
provided, an updated-date field, server access time, and the existing
authority/freshness rank with its reason. Snippets are never opened proof.
`web_open` returns bounded text, final URL, server access time and request ID.
The existing numbered packet citation format remains. Every source marked
opened additionally requires a successful gateway open for the same task,
final URL and access date. This proof survives restart.

Missing keys, unreachable services, HTTP errors including 429, malformed or
empty results, empty page content and partial SearXNG upstream failures block
the task and tell Keeper. Partial failures name the pinned engine and classify
rate limit, timeout or engine error. They cannot become silent empty successes.

## Default service on Windows

The user-approved default is a separate, unmodified SearXNG container.
`nightshift/search/compose.yaml` pins the official image digest retrieved from
Docker Hub on 2026-11-29, publishes only `127.0.0.1:8888`, and mounts settings
read-only. SearXNG remains a separate AGPL-3.0 service; its code is not embedded
or modified.

The settings keep only **brave, duckduckgo and bing**, explicitly enable all
three, and enable JSON output. Every query sends the same engine set.
SearXNG requires a random service secret, held only in the launching shell:

```powershell
$env:SEARXNG_SECRET = node -p "require('node:crypto').randomBytes(32).toString('hex')"
docker compose -f nightshift/search/compose.yaml up -d
```

The server defaults to `NIGHTSHIFT_SEARCH_BACKEND=searxng` and
`NIGHTSHIFT_SEARXNG_URL=http://127.0.0.1:8888`. Another local port can be set in
the server environment and compose mapping. The backend URL must be a loopback
HTTP origin without credentials, a path or query.

Docker Desktop's Linux engine must already work. This step does not install
or enable privileged prerequisites. Container startup, the digest and the
settings still require verification with a working Docker engine.

## Explicit Brave fallback

Select Brave only in the server environment:

```text
NIGHTSHIFT_SEARCH_BACKEND=brave
BRAVE_SEARCH_API_KEY=<provided through the server process environment>
```

Keep keys out of team.yaml, packets, memory, logs and chat. A missing key blocks
before a model turn. Setting a key alone does not select Brave. No account is
created and no spending occurs unless Brave is selected with an existing key.
Switching needs no code change. The adapter uses Brave Web Search. Page opens
use the same bounded reader. LLM Context and optional tier-2 readers are not
implemented in this step.

## Public page reader

The reader accepts public HTTP(S) on standard ports, without URL credentials.
It rejects private, loopback, link-local, metadata, multicast, reserved,
mapped IPv6 and local names. Every target is resolved; mixed public/private
DNS answers are refused. The validated IP is pinned into the connection lookup
while TLS certificates and the original Host/SNI remain checked. Every redirect
repeats URL and DNS validation; at most three redirects are followed. No
cookies, login headers or backend keys go to pages. There is no access-control
bypass.

A shared 15-second signal covers DNS, redirects and body reads. The response
cap is 1,000,000 bytes and the extracted-text cap is 20,000 characters. Only
plain text and HTML with identity encoding are accepted. Empty/JS-only content
fails visibly. No shell or general fetch permission is added.

## Verification

Focused tests cover decision persistence before traffic, denied roles, stale
and forged calls, active-task grants, persisted provenance, backend schemas,
partial errors, explicit backend selection, and reader network protections:

```text
pnpm exec vitest run server/review-loop/search-gateway.test.ts
```

With the SearXNG container running, probe the real backend and public page
reader using synthetic gateway callers and a disposable data directory:

```text
node --experimental-strip-types scripts/verify-nightshift-gateway.mjs
```

The probe checks allow/deny decision records and persisted source provenance.
It makes no model calls and does not qualify unattended Codex research.
See [gateway acceptance evidence](verification/nightshift-gateway.md) for the
fixture commands, recorded results, and remaining acceptance work.

Three unattended live Codex research runs require an available SearXNG
container. Synthetic tests are not live trials. Service-trust `team apply
--check` requires an owner token and stays untested if absent; do not read,
mint or pair one for verification. Use isolated fixtures per
`docs/verification/README.md`, never the user's data.

Official references verified on 2026-11-29:

- [SearXNG search API](https://docs.searxng.org/dev/search_api.html)
- [SearXNG engine settings](https://docs.searxng.org/admin/settings/settings_engines.html)
- [SearXNG container installation](https://docs.searxng.org/admin/installation-docker.html)
- [Official image metadata](https://hub.docker.com/v2/repositories/searxng/searxng/tags/latest)
- [Brave Web Search API](https://api-dashboard.search.brave.com/app/documentation/web-search/get-started)
