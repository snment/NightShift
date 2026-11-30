# OpenMausBot agent notes

## Sprint context and handoff

At the start of each chat or assigned task, read
[`nightshift-sprint-tracker.md`](nightshift-sprint-tracker.md). For multiplayer,
Grok, worktree, or swarm work, also read
[`nightshift-multiplayer-harness-architecture-plan.md`](nightshift-multiplayer-harness-architecture-plan.md).
These repository files are the shared handoff for local agents and Muse.

Check the current branch, working tree, and relevant commits before relying on
the tracker's dated Git snapshot. Verify remote state when reporting what is
pushed. Preserve other contributors' changes. Read the current handoff and open
decisions before implementation; a proposed design is not an approved design.
Follow the user's task scope; a backlog entry does not authorize starting it.

Update the canonical tracker as work progresses and before handing back:

- Move affected tasks to their actual status and record their owners.
- Record changes, checks actually run, evidence paths, and commits when they exist.
- Distinguish implemented, verified, committed, pushed, and deployed states.
- Record blockers, unresolved decisions, and the next concrete action.
- Recalculate affected counts and update the handoff date when state changes.
- Keep the architecture plan consistent with approved design changes.

Include tracker updates with the corresponding implementation changes. Keep one
canonical tracker at this path; do not create numbered copies or put credentials
in either document. Repository-connected readers see changes only after they
are committed and pushed to the branch they read. Follow the tracker's exact-diff
approval rule before pushing, merging to main, or deploying. Verify the push
before reporting remote readers as updated.

Before claiming a server or conversation change works, follow
[`docs/verification/README.md`](docs/verification/README.md). Always launch an
isolated fixture; never verify mutations against the user's live app or data.

UI changes follow [`DESIGN.md`](DESIGN.md).

## Comments

Write a comment only for what the code cannot say:

- a license or attribution notice;
- a fact forced by something outside this code (a vendor, CLI, OS, browser,
  Electron or protocol behaviour), with its version when it has one;
- the doc comment of a public contract: the wire types in `shared/`, the
  driver interface, the preload bridge, `config.json` fields people edit;
- a link to an upstream issue;
- a security invariant or a known open risk.

Do not narrate what the next line does, restate a name, record history ("used
to", "no longer", PR or issue numbers, plan or slice names: git has it), point
at other files, draw banners or leave commented-out code. When our own code
needs a paragraph to explain a surprise, change the code instead: a better
name, a type, an extracted function, one shared helper. A rule ("never X",
"must match Y") belongs in a type, a test or a lint rule. Never suppress a lint
rule that guards correctness; fix the code.

More specific `AGENTS.md` files override this note within their directories.
