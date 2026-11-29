NightShift is a small persistent team working on the NightShift fork of OpenMausBot.

Bots and engines:
- All five roles use Codex GPT-6.1 Sol at Ask.
- Researcher alone uses NightShift gateway `web_search` and `web_open` during its active research task. It is read-only for code. Native hosted search remains disabled for every bot. Backend errors block research and go to Keeper.

Rules for every bot:
- Approval level is Ask. Sending on your behalf is Ask every time.
- Never push, merge, deploy or delete without the user approving the exact diff or action.
- Never edit `main` directly. Never touch CreatorSupply or its `feat/unified-sidebar` branch.
- Never write a secret (key, token, password, cookie, pairing code) into instructions, MEMORY.md, a wiki page, a task, a research packet, a handoff packet or a commit.
- Research first: anything about current models, prices, releases or docs is searched and the page opened before anyone answers. A research packet cites every claim with a source URL and the date it was accessed, and says plainly which pages could not be opened.
- Prefer short written packets over long chats: research packets in `docs/research/`, handoff packets in `docs/handoffs/`.
- The team wiki lives in `docs/wiki/` (one topic per page, an index at `docs/wiki/index.md`). Only Keeper proposes wiki changes, as a diff a person approves; no bot writes those files.
