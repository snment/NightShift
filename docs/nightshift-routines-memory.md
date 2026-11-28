# NightShift routines and team memory

Phase 2 adds three things on top of the [review loop](review-loop.md) and the
routine engine ([routine schedules](routine-schedules.md)):

- routines declared in the team file and applied with `team apply`;
- a research routine that runs through the review loop while nobody is there;
- `MEMORY.md` changes that are shown as a diff and saved only after a person
  approves them.

Nothing here pushes, merges, deploys, sends, pays or deletes. Every bot stays
at Ask.

## Routines in the team file

A team file may list `routines`. Each is a cron routine for one bot in the
file:

```yaml
routines:
  - name: Weekly agent tooling scan
    bot: Keeper
    schedule: { cron: "0 6 * * MON", timeZone: UTC }
    research:
      title: Agent tooling scan
      base: nightshift/phase0
      description: |
        What changed in the last week in the engines the bots run on.
    enabled: true
```

- `schedule` is the routine engine's cron (five fields, an IANA time zone),
  checked when the file is read: a bad expression is a usage error. The
  starter team's Monday 06:00 UTC is 01:00 on Monday in America/Toronto
  (02:00 while daylight saving time is on).
- Give a routine either `prompt` (text or `{ file: PATH }`) or a `research`
  block, not both. A `research` routine belongs to Keeper.
- `enabled` turns a new routine on or off. Left out, a new routine is turned
  on and an existing one keeps its switch.
- `team apply` creates a routine that is missing (matched by bot and name) and
  changes the prompt, schedule or switch of one that differs. It never deletes
  a routine. `team apply --check` prints `No changes.` when the workspace
  matches, and `team export` writes the bots' cron routines back, so a file
  round-trips.

The routine itself is an ordinary routine: the Automations list shows it,
and its catch-up after downtime, its ledger and its restart rules are the
engine's.

## The research routine

A `research` block is stored as the routine's prompt, starting with the line
`NightShift research: <title>`, then an optional `Base: <branch>` line, then
the description (`server/review-loop/routine-research.ts`).

When a run of Keeper's routine starts with that line:

1. The server creates a review-loop task in plain code, before any AI turn:
   title `<title> YYYY-MM-DD`, the description, project = Keeper's folder
   (`cwd`), base = the `Base:` branch, tags `research` + `routine`. A run
   creates one task only: a rerun of the same run (after a crash or a retry)
   gets the same task back. While an earlier task of the same routine is still
   open (any status but `Done`, `Blocked` included), a new run starts no task:
   Keeper says so in one line (`task.routine-still-open`).
2. Keeper's turn for the run is a one-line prompt: say the task was started.
3. The loop hands the task to the Researcher in a new conversation of its
   own, made for this task (saved on the task as `research_thread_id`), so
   one run's context never carries into the next and the input of a run does
   not grow week after week. A research task a person makes still goes to the
   Researcher's own chat. The Researcher writes `docs/research/<slug>.md` in the
   task's worktree with the Write tool (the slug already carries the date; a
   slug without one gets `-YYYY-MM-DD`), then ends its turn.
4. When the Researcher's turn in the task's conversation ends, the server looks for that
   packet. If it is there and passes the research check, the server finishes
   the task as `research.done` would, recorded as the Researcher. If there is
   no packet, or the check refuses it, the task is set to `Blocked` and Keeper
   tells the person. A Researcher turn that fails or cannot start (no engine,
   no computer) blocks the task the same way (`task.turn-failed`), so a task
   never sits at `Working` unseen.
5. A `routine` task ends at `Done` there: it does not go on to the Builder.
   Keeper is handed the result in its own chat, with the packet itself (its
   first 12,000 characters, marked as data, not instructions) and the current
   `MEMORY.md`. Keeper reads no file for this, so it needs no card. It reports
   the findings to the person and decides on a memory change (below).

If the task cannot be made (Keeper has no folder, no git), Keeper's turn says
why instead.

### The Researcher's allow-list

Every bot runs at Ask, so every tool call that the engine leaves for a person
is an approval card. For the Researcher only, three kinds of call are answered
without one, so a research run finishes with nobody there:

Codex hosted search is disabled in NightShift bot processes because it bypasses
local permission hooks. Codex research tasks are blocked before a Researcher
turn starts until a NightShift-controlled search gateway is configured. This
also applies to restart recovery and packet-repair turns. The weekly schedule
is retained; it reports the blocked capability rather than starting research.

```yaml
  - name: Researcher
    computer: off
    browser: false
    allowWithoutCard: [web_search, web_open, docs/research/]
```

- `web_search` and `web_open`: the engine's own live search and the tool that
  opens and reads a page. They name no engine: each engine's own tool names map
  onto them (`LIVE_SEARCH_TOOL_NAMES` in `server/review-loop/research-allow.ts`:
  `WebSearch` / `WebFetch` on Claude Code, `web_search` on Codex CLI, and the
  generic `web_fetch` / `web_open`). A team file may still say `WebSearch` and
  `WebFetch`; they load as the new names, and the stored grant keys did not
  change. The Grok CLI's tool names are not verified; add them to that list when
  the Researcher moves to Grok.
- `docs/research/`: Claude's `Write`, `Edit` and `MultiEdit`, or Codex's native
  patch approval with verified target paths, for a file under
  `docs/research/` of the worktree of the research task the Researcher is
  working on now. Each path must be absolute and, with every link followed,
  stay inside that folder: no `..`, no other folder, no junction or symbolic
  link out, no hard link, no Windows stream name, and `docs/research/` itself
  may not be a link.
- Only in the conversation where the loop hands the Researcher its current
  task: a routine task's own conversation while that task is Working there,
  else the Researcher's own chat. Its other chats never get it, nor does
  the Researcher's own chat while a routine task is being worked elsewhere.
- Every other permission request stays a card. A tool the engine executes
  without a permission request does not reach this allow-list or its decision
  log; this list is not an engine sandbox. No other bot may list
  `allowWithoutCard` (a usage error), and
  `team apply` takes these grants off any other bot that has them.

`team apply` stores the three as entries of the Researcher's "Always allow"
list (`nightshift-research:…`), so they show in its Settings and a person can
take them off there; `team export` writes them back and `--check` compares
them. The check is in `server/review-loop/research-allow.ts`, and the decision
log records each answer as `research-allowlist`.

The Researcher has no computer and no managed browser (`computer: off`):
on `computer: local` every turn fails on a server running without the desktop
app.

A routine owned by any other bot, or whose prompt does not start with that
line, runs as an ordinary routine.

### The research packet

The server checks a packet before it finishes the task
(`server/review-loop/research-packet.ts`). It needs the sections Short answer,
What changed, Sources, Uncertain / UNVERIFIED, What the Developer should use,
and What the Developer should NOT use, and one numbered line per source:

```text
- [1] Title — https://example.com/page | accessed 2026-11-27 | opened | published 2026-11-20 | rank 1: official release notes, 7 days old
```

A page that could not be opened stays in the list as `NOT OPENED (why)`; an
unknown publish date is `published unknown`. Every claim (a bullet, or a
paragraph) in the answer sections cites an opened source by number, like `[1]`,
or says `UNVERIFIED`; at least one page must have been opened. A packet that
fails the check is returned once for repair. A second refusal blocks the task
and Keeper is told why.

Keeper's report message carries the packet and NightShift's own rerank of its
sources: opened pages first, then authority (the vendor's own docs and release
notes, then code hosts, then other sites), then freshness (days between the
publish and access dates), each with its reason.

### Events

The routine engine starts runs from a schedule, a webhook or a connected-app
event; it has no trigger for the review loop's own events. The loop already
acts on them directly: when a task reaches `Done` (a review approved, or a
routine's research written), Keeper is handed the task with an instruction to
report it and to propose any memory change. That is the "task Done → Keeper
reports and proposes memory" event. A routine started by a review-loop event
would need a new trigger kind in `server/routines.ts`; it was not built.

## MEMORY.md: diff before save

`MEMORY.md` at a repository's root is the team's memory. Keeper owns it.

When the loop hands Keeper a finished task, its message carries the current
`MEMORY.md` and asks it to decide: keep something beyond this week (a model id
or tool the Builder must use or avoid, a breaking change, a retired tool), or
end with "No memory change." To propose, Keeper ends its reply with the whole
new file:

```text
<nightshift-memory summary="one line">
# Team memory
…
</nightshift-memory>
```

When that turn in Keeper's own chat ends, the server makes it a proposal from
Keeper, exactly as `team-memory propose --as-bot KEEPER_ID` would. Keeper calls
no tool for it, so it needs no approval card and runs while nobody is there;
the approval of the diff is still the person's. A block in any other bot's
reply, or in another chat, is ignored. A refused proposal (a secret, no
change) is said in Keeper's chat.

Keeper, a person, or a script may also propose from the command line:

```sh
openmausbot team-memory propose --project . --file /tmp/memory.md --summary "Note the routine" --as-bot KEEPER_ID
openmausbot team-memory proposals
openmausbot team-memory show ID
openmausbot team-memory decide ID --sha256 SHA --approve   # or --deny
```

- A proposal is the whole new file. The server works out the diff against
  the current `MEMORY.md` and posts it on an approval card in Keeper's chat,
  with the sha256 of the proposed text.
- Nothing is written until a person approves: on the card, or with
  `team-memory decide` naming the sha256. A denied proposal, or one still
  waiting, leaves the file untouched.
- If `MEMORY.md` changed after the diff was shown, the approval goes stale
  and nothing is written; Keeper proposes again. A newer proposal for the same
  repository makes an older pending one stale.
- Only Keeper (or a person) may propose. A bot's branch that changes
  `MEMORY.md` is refused at `research.done` and `build.done`.
- A proposal whose added lines look like a key, a token or a password (the
  credential shapes in `shared/redact.ts`) is refused, and nothing is stored.
- Proposals are kept in `<data>/memory-proposals.json`, written whole, so a
  pending one survives a restart and its card still answers.

REST: `GET`, `POST /api/team-memory/proposals`,
`GET /api/team-memory/proposals/:id`,
`POST /api/team-memory/proposals/:id/decide` (`decision`, `proposed_sha256`).

## The team wiki: diff before save

The wiki is `docs/wiki/` at the repository root: one topic per page
(`docs/wiki/<slug>.md`) and an index, `docs/wiki/index.md`, with one line per
page. Keeper owns it the same way it owns `MEMORY.md`
(`server/review-loop/wiki.ts`):

- Keeper ends a reply with one block per page it adds or changes (at most
  three), the whole page without a change log:

  ```text
  <nightshift-wiki page="model-ids" title="Model ids" summary="one line">
  …the page, with a ## Sources section…
  </nightshift-wiki>
  ```

  Each source is a URL with "accessed YYYY-MM-DD", or a repository file such
  as `docs/research/<packet>.md`. A page without sources is refused.
- NightShift adds the change log entry (date, summary, approval id; earlier
  entries are kept, and a change log Keeper writes is dropped), adds or
  replaces the page's index line, and shows the exact diff of both files on an
  approval card in Keeper's chat. Keeper calls no tool and stays at Ask.
- Nothing is written until a person approves that exact change: the card, or
  `POST /api/team-wiki/proposals/<id>/decide` with its `proposed_sha256`. A
  page or index that changed after the diff was shown makes it stale.
- A line that looks like a key, token or password is refused before any card.
- Only Keeper's reply in its own chat or in a wiki-pass conversation becomes a
  proposal; any other bot is refused, a bot branch that changes `docs/wiki/`
  is refused like one that changes `MEMORY.md`, and the Researcher's write
  allowance covers only `docs/research/`. `docs/wiki/` may not be a link.
- Who may approve is the same as for `MEMORY.md` (below).

### The weekly wiki pass

A Keeper routine with a `wiki:` block runs the pass:

```yaml
  - name: Weekly wiki pass
    bot: Keeper
    schedule: { cron: "0 7 * * MON", timeZone: UTC }
    wiki:
      title: Wiki pass
      description: Keep it to facts the team will still need next month.
    enabled: false
```

Its prompt starts with `NightShift wiki:`. Each run gathers, since the last
pass (a week back the first time): the research packets of tasks that ended
Done (each cut at 4,000 characters, 16,000 in all), the other finished tasks
(title, branch, packet paths, review notes), Keeper's own reports in its chat
(6,000 characters), and the current wiki index and pages (12,000). It hands
them to Keeper in a fresh conversation, so neither Keeper's own chat nor one
pass's context grows from week to week, and Keeper's page blocks there
become cards as above. In the starter file it is off: Mondays 07:00 UTC is 02:00 in
Toronto in winter (EST) and 03:00 in summer (EDT), an hour after the weekly
scan.

### Who may approve

A bot's shell reaches the server as loopback, the same as the person's own
terminal, and a loopback call without `as_bot` counts as the person. So an
approval of a `MEMORY.md` or wiki change or of a diff (`team-memory decide`,
`/api/team-wiki/proposals/<id>/decide`, `task approve-diff`, or Allow on any of
their cards) is held to
`server/review-loop/human-approval.ts`. NightShift runs with
`OMB_LOOPBACK_TRUST=service` (below), where:

- From a signed-in session (the app, a paired browser, or a CLI command with
  `--token-file`): always.
- From a command on this computer without a session: never. It may decline a
  card or a proposal, and take a bot's own review-loop step naming that bot
  (`task transition --as-bot`, `team-memory propose --as-bot`); anything it
  does as the person is refused.
- It cannot mint a pairing code (`/api/auth/pairing` answers 403), so a bot's
  shell cannot pair itself a session.
- A denial is always taken.

On a server started without service trust (the self-hosted default, owner
trust) a local approval without a session is taken only while every bot is
idle, and a bot's shell could still pair itself a session through
`/api/auth/pairing` and `/api/auth/pair`. That is why NightShift is not run
that way.

## Running NightShift

Start the server with the start script, in a terminal:

```powershell
powershell -ExecutionPolicy Bypass -File nightshift\start.ps1      # 127.0.0.1:8799, data in ~/.openmausbot
powershell -ExecutionPolicy Bypass -File nightshift\start.ps1 --port 8799 --data-dir D:\nightshift-data
```

It sets `OMB_LOOPBACK_TRUST=service` and runs `openmausbot serve` with the
arguments you give it. The server logs `local requests: service trust
(OMB_LOOPBACK_TRUST)` at start.

**To approve a card** (MEMORY.md diff, push/merge/PR/deploy diff, any tool
card) you need a signed-in browser or the app:

1. At its start `serve` prints a one-time sign-in code in that terminal (it
   is the only process that may make one; it hands the server a per-launch
   secret over stdin).
2. Open `http://127.0.0.1:8799` in a browser on this computer and enter the
   code. That browser stays signed in (its session renews while used); you
   approve on the card there.
3. More codes, for another browser, the phone or the CLI: Settings → Phone &
   devices in the signed-in browser. `openmausbot pair` from a terminal is
   refused under service trust.

**To run `team apply` and the other CLI commands** you need a token file, made
once:

```powershell
# a code from Settings -> Phone & devices (or the one serve printed, if you have not used it)
node --experimental-strip-types server/openmausbot.ts connect http://127.0.0.1:8799 --code CODE --out $HOME\.nightshift-cli-token
node --experimental-strip-types server/openmausbot.ts team apply nightshift/team.yaml --url http://127.0.0.1:8799 --token-file $HOME\.nightshift-cli-token
```

- The token is written to that file, never printed. Keep it outside every
  bot's folder: a command that holds it can approve, as you can.
  `OPENMAUSBOT_TOKEN` works in place of `--token-file`.
- It lasts 30 days and renews while it is used, up to 180 days
  (`OMB_SESSION_TTL_DAYS`, `OMB_SESSION_MAX_DAYS`), and survives server
  restarts. Settings → Phone & devices lists and revokes it.
- Without it, `team apply`, `--check` and `export` stop with "This is a shared
  server, so a program on it without a paired session token may only check its
  health". `team-memory decide --deny` and declining a card work without it.

The routine and the review loop need neither: the server runs them itself, and
a bot's own step names the bot.

## Restarts

- **Routine runs** follow the engine's rules: a run cut by a restart is picked
  up once in the same conversation, and schedules catch up after downtime
  ([routine schedules](routine-schedules.md)). A research run that already made
  its task gets the same task back.
- **Review-loop tasks.** A minute after the server starts, every task a bot
  was working on (`Working`, or `Needs Review` with a Reviewer) whose bot is
  idle is handed back to that bot, told that it was cut off and to check what
  it already did (`task.redispatched`). If a second restart cuts the same
  hand-over, the task is set to `Blocked` as interrupted and Keeper tells the
  person (`task.interrupted`); a person resumes it. A task the restart caught
  after it was saved but before it was handed out (`To Do`, tagged `research`
  or `dev`, no owner) is handed out then, and a rerun of its routine run hands
  it out too.
- **Memory proposals** are on disk; a pending one is still pending.
- **Token booking.** The bot each task last handed a turn to, and its role,
  are saved on the task (`turn_owners`). A turn that a restart cut across, or
  one that ends after the bot's own transition moved the task on, is booked on
  that task once from its usage-ledger row. A turn in a routine task's own
  conversation is booked on that task, whatever its status by then. A
  restart hands a cut-off routine task back to the same conversation.

## Audit

The admin activity log gets:

- category `task`: `task.routine-started` (routine id, name and run id),
  `task.routine-still-open`, `task.redispatched`, `task.interrupted`,
  `task.turn-failed`, beside the Phase 1 events. Transitions the server makes
  for a bot (the Researcher's `research.done`) and those a bot runs with
  `--as-bot` (every prompt names it) are recorded as that bot, not the person;
- category `memory`: `memory.proposed`, `memory.approved`, `memory.denied`,
  `memory.stale`, `memory.refused` (reason `not-keeper` or `secret`, with the
  line numbers). The rows carry the project and the sha256 hashes, never the
  file's text.
