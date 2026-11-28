# Controlled research search

## Current state

Codex hosted search bypasses local tool permission hooks. NightShift disables
it in bot processes with `web_search="disabled"`. This also removes its hosted
page-reading path. The standalone Codex installation is unchanged.

The gateway is not implemented or configured. Codex research tasks become
Blocked before the Researcher receives a turn, including after a restart or
when a packet needs repair. Keeper receives the reason. This prevents a
missing search tool from becoming an apparently researched packet.

## Gateway contract

The gateway needs a configured search backend and a page reader. It must
provide search results with titles, URLs and snippets, and return fetched
page text with the final URL and access time. Search snippets alone do not
count as opened pages.

NightShift must authorize each request before calling either backend:

1. Bind the caller to its bot, conversation, turn and active research task
   using the server's existing bot capability. A caller cannot supply another
   bot's identity or obtain another task's grants.
2. Check the existing `web_search` or `web_open` allowance. Only the Researcher
   in its active work conversation receives unattended approval.
3. Append the authorization decision before network access. Refused calls
   contact no backend. A missing or failing decision-log write must fail the
   gateway call closed.
4. Give each request an ID that connects its permission decision, backend
   result and the packet's source record. Record failures as failures.

The tools must be served by NightShift's own authenticated integration. An
unrelated MCP server with the same tool names must not receive these grants.
Do not add suffix matching to the existing tool-name allow-list.

The page reader must accept only HTTP(S), reject credentials in URLs, and
deny loopback, link-local, metadata and private-network addresses. Recheck
DNS and every redirect target. Bound redirects, response bytes, processing
time and extracted text. Keep backend credentials outside model-visible
arguments, outputs and logs.

The Researcher must not gain a general shell, an unrestricted fetch proxy or
broader file access to work around the gateway. Packet writes retain their
existing `docs/research/` checks. Native hosted search stays disabled after
the gateway is available.

## Required proof

- Permission checks precede search and page-fetch traffic. Denied, stale,
  foreign-task and unauthorized requests produce no network call.
- Every allowed request has a corresponding decision and result record.
  Retry behavior preserves those request IDs without duplicating decisions.
- All packet sources marked opened refer to successful gateway fetch records
  for that task. A model-written `opened` label is not sufficient evidence.
- At least three scheduled runs use fresh conversations and finish without
  an agent answering a card, sending a message as the user or signing in as
  the owner. Verify URL/access-date citations and per-run usage.
- Missing backend configuration blocks research before a model turn. Backend
  failures remain visible and do not trigger an unlogged fallback.

## Configuration decision

Choose an existing search API or authenticated MCP search service before
implementing its adapter. Confirm its endpoint, response schema, quotas and
credential storage. The current Codex subscription is not a credential for
a separate HTTP search API. No new paid service or credential is selected
by this design.
