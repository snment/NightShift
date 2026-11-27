// Security invariant: the team wiki under docs/wiki/ is written only here, only on a person's approval of the exact
// diff Keeper proposed, and only into plain files of a docs/wiki folder that is no link and stays inside the project.
// A proposal that adds a line that looks like a key, token or password is refused before any card is shown.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { lineDiff } from "../../shared/line-diff.ts";
import { OwnedFile, writeFileAtomic } from "../atomic.ts";
import { LoopError, type LoopActor } from "./loop.ts";
import { secretLines } from "./memory.ts";
import { lf } from "./memory-file.ts";
import { WIKI_FOLDER, isSlug } from "./model.ts";

export const WIKI_DIR = ["docs", "wiki"] as const;
export { WIKI_FOLDER };
export const WIKI_INDEX = "index.md";
export const WIKI_PROPOSALS_FILE = "wiki-proposals.json";
export const WIKI_APPROVAL_TOOL = "nightshift_wiki_approval";
/** At most this many pages a reply may propose; each is its own card. */
export const MAX_WIKI_BLOCKS = 3;
const MAX_PAGE_BYTES = 32_000;
const CHANGE_LOG = /^##\s+change\s*log\b/i;

const BLOCK = /<nightshift-wiki((?:\s+[a-z]+="[^"\n]*")*)\s*>\n([\s\S]*?)\n?<\/nightshift-wiki>/g;
const ATTR = /([a-z]+)="([^"\n]*)"/g;

export interface WikiBlock { page: string; title?: string; summary?: string; text: string }

/** Keeper's proposed pages, each between `<nightshift-wiki page="slug" title="…" summary="…">` and `</nightshift-wiki>`. */
export function wikiBlocksIn(reply: string): WikiBlock[] {
  const out: WikiBlock[] = [];
  for (const found of lf(reply).matchAll(BLOCK)) {
    const attrs = Object.fromEntries([...found[1]!.matchAll(ATTR)].map((one) => [one[1]!, one[2]!.trim()]));
    if (!attrs.page) continue;
    out.push({ page: attrs.page, ...(attrs.title ? { title: attrs.title } : {}), ...(attrs.summary ? { summary: attrs.summary } : {}), text: found[2]! });
    if (out.length === MAX_WIKI_BLOCKS) break;
  }
  return out;
}

export const wikiPagePath = (slug: string) => `${WIKI_FOLDER}${slug}.md`;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const inside = (path: string, root: string) => {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

/** The project's docs/wiki folder, or null when it, or docs, is a link or leads out of the project. */
function wikiDir(project: string): string | null {
  const root = realpathSync.native(project);
  let at = root;
  for (const name of WIKI_DIR) {
    at = join(at, name);
    if (!existsSync(at)) return join(root, ...WIKI_DIR);
    if (lstatSync(at).isSymbolicLink() || !inside(realpathSync.native(at), root)) return null;
  }
  return at;
}

function readPlain(path: string): string {
  if (!existsSync(path)) return "";
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink > 1) throw new LoopError(409, `${path} is not a plain file`);
  return lf(readFileSync(path, "utf8"));
}

export function readWikiPage(project: string, file: string): string {
  const dir = wikiDir(resolve(project));
  if (!dir) throw new LoopError(409, `${WIKI_FOLDER} in ${project} is a link or leads out of the project`);
  return readPlain(join(dir, file));
}

/** The page body without its title line and without any change log: the change log is NightShift's, not Keeper's. */
function bodyOf(text: string): { title?: string; body: string } {
  const lines = lf(text).split("\n");
  let title: string | undefined;
  while (lines.length && !lines[0]!.trim()) lines.shift();
  const h1 = /^#\s+(.+)$/.exec(lines[0] ?? "");
  if (h1) { title = h1[1]!.trim(); lines.shift(); }
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (/^##\s/.test(line)) skipping = CHANGE_LOG.test(line);
    if (!skipping) kept.push(line);
  }
  return { ...(title ? { title } : {}), body: kept.join("\n").trim() };
}

function changeLogOf(page: string): string[] {
  const out: string[] = [];
  let open = false;
  for (const line of page.split("\n")) {
    if (/^##\s/.test(line)) { open = CHANGE_LOG.test(line); continue; }
    if (open && line.trim()) out.push(line);
  }
  return out;
}

/** Each line of a page's Sources section names a web page with its access date, or a file in the repository. */
function sourceProblems(body: string): string[] {
  const lines: string[] = [];
  let open = false;
  for (const line of body.split("\n")) {
    if (/^##\s/.test(line)) { open = /^##\s+sources\b/i.test(line); continue; }
    if (open && /^\s*[-*]\s+\S/.test(line)) lines.push(line);
  }
  if (!lines.length) return ["the page has no Sources section with at least one source"];
  return lines.flatMap((line) => {
    const web = /https?:\/\/\S+/.test(line);
    if (web && !/accessed\s+\d{4}-\d{2}-\d{2}/i.test(line)) return [`source "${line.trim().slice(0, 60)}" gives no accessed YYYY-MM-DD`];
    if (!web && !/\b(?:docs|server|src|shared|nightshift)\/[\w./-]+/.test(line) && !/[\w./-]+\.\w+:\d+/.test(line)) return [`source "${line.trim().slice(0, 60)}" names no URL and no repository file`];
    return [];
  });
}

const INDEX_HEAD = "# NightShift wiki\n\nOne topic per page. Keeper proposes every change as a diff; nothing here is saved until a person approves it.\n\n## Pages\n";

/** The index with this page's line added or replaced, pages in title order. */
export function indexWith(current: string, slug: string, title: string, date: string): string {
  const base = current.trim() ? current : INDEX_HEAD;
  const lines = base.replace(/\n+$/, "").split("\n");
  let at = lines.findIndex((line) => /^##\s+pages\b/i.test(line));
  if (at < 0) { lines.push("", "## Pages"); at = lines.length - 1; }
  let end = at + 1;
  while (end < lines.length && !/^##\s/.test(lines[end]!)) end++;
  const link = `(${slug}.md)`;
  const entries = lines.slice(at + 1, end).filter((line) => line.trim() && !line.includes(link));
  entries.push(`- [${title}]${link}, updated ${date}`);
  entries.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  return [...lines.slice(0, at + 1), ...entries, ...lines.slice(end)].join("\n") + "\n";
}

export type WikiDecision = "pending" | "approved" | "denied" | "stale";

/** One proposed page change, with the index line it brings, kept until a person answers it. */
export interface WikiProposal {
  id: string;
  project: string;
  page: string;
  path: string;
  title: string;
  base_page_sha256: string;
  base_index_sha256: string;
  proposed_page: string;
  proposed_index: string;
  /** sha256 over the page and the index together: the exact content an approval writes. */
  proposed_sha256: string;
  diff: string;
  summary: string;
  proposed_by: string;
  proposed_at: number;
  thread_id: string | null;
  decision: WikiDecision;
  decided_by?: string;
  decided_at?: number;
}

export type WikiAuditAction = "wiki.proposed" | "wiki.refused" | "wiki.approved" | "wiki.denied" | "wiki.stale";

export interface WikiAuditEvent {
  action: WikiAuditAction;
  proposal: Pick<WikiProposal, "id" | "project" | "path" | "proposed_sha256" | "decision"> | null;
  actor: LoopActor;
  detail?: Record<string, unknown>;
}

export interface TeamWikiDeps {
  file: string;
  keeper(): string | undefined;
  audit(event: WikiAuditEvent): void;
  card?(proposal: WikiProposal): string | null;
  post?(proposal: WikiProposal, text: string): void;
  now?(): number;
}

const proposedSha = (page: string, index: string) => sha256(`${page}\0${index}`);
const fileDiff = (path: string, before: string, after: string) => before === after ? [] : [`--- a/${path}`, `+++ b/${path}`, ...lineDiff(before, after)];

/** Keeper's proposed wiki pages. Nothing is written until a person approves the exact diff; a denied, pending or stale
 * proposal leaves every file as it is. Proposals are saved on every change, so a restart keeps them. */
export class TeamWiki {
  private readonly deps: TeamWikiDeps;
  private readonly store: OwnedFile;
  private proposals: WikiProposal[] = [];

  constructor(deps: TeamWikiDeps) {
    this.deps = deps;
    this.store = new OwnedFile(deps.file, { mode: 0o600 });
    mkdirSync(dirname(deps.file), { recursive: true });
    if (!existsSync(deps.file)) return;
    const text = readFileSync(deps.file, "utf8");
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error(`${deps.file} is not a proposal list`);
    this.proposals = parsed as WikiProposal[];
    this.store.loaded(text);
  }

  list(): WikiProposal[] {
    return this.proposals.map((one) => structuredClone(one));
  }

  get(id: string): WikiProposal {
    const found = this.proposals.find((one) => one.id === id);
    if (!found) throw new LoopError(404, `no wiki proposal ${id}`);
    return structuredClone(found);
  }

  propose(input: { project: string; page: string; title?: string; text: string; summary?: string }, actor: LoopActor): WikiProposal {
    if (actor.kind === "system" || (actor.kind === "bot" && actor.id !== this.deps.keeper())) {
      this.audit("wiki.refused", null, actor, { reason: "not-keeper", page: input.page });
      throw new LoopError(403, `only Keeper proposes changes to ${WIKI_FOLDER}`);
    }
    if (!input.project?.trim()) throw new LoopError(400, "project (the repository path) is required");
    const project = resolve(input.project);
    if (!existsSync(project)) throw new LoopError(400, `${project} does not exist`);
    const page = input.page?.trim() ?? "";
    if (!isSlug(page) || page === "index") throw new LoopError(400, `page must be a short slug like model-ids (not "index"): ${page.slice(0, 60)}`);
    const parsed = bodyOf(input.text ?? "");
    const title = (input.title ?? parsed.title ?? "").replace(/[[\]]/g, "").trim().slice(0, 120);
    if (!title) throw new LoopError(400, "the page needs a title");
    if (!parsed.body) throw new LoopError(400, "the proposed page is empty");
    const sources = sourceProblems(parsed.body);
    if (sources.length) {
      this.audit("wiki.refused", null, actor, { reason: "sources", page });
      throw new LoopError(400, `refused: ${sources.join("; ")}`);
    }
    const path = wikiPagePath(page);
    const currentPage = readWikiPage(project, `${page}.md`);
    const currentIndex = readWikiPage(project, WIKI_INDEX);
    const id = `wiki-approval-${randomUUID()}`;
    const date = new Date(this.now()).toISOString().slice(0, 10);
    const summary = input.summary?.trim().slice(0, 300) ?? "";
    const entry = `- ${date}: ${summary || (currentPage ? "page updated" : "page added")} (Keeper; approval ${id.slice(-8)})`;
    const proposedPage = `# ${title}\n\n${parsed.body}\n\n## Change log\n${[...changeLogOf(currentPage), entry].join("\n")}\n`;
    if (Buffer.byteLength(proposedPage, "utf8") > MAX_PAGE_BYTES) throw new LoopError(400, `the proposed page is over ${MAX_PAGE_BYTES} bytes: split the topic`);
    if (bodyOf(currentPage).body === parsed.body && bodyOf(currentPage).title === title) throw new LoopError(409, `the proposal is the same as the current ${path}`);
    const proposedIndex = indexWith(currentIndex, page, title, date);
    const secrets = [...secretLines(currentPage, proposedPage).map((line) => `${path}:${line}`), ...secretLines(currentIndex, proposedIndex).map((line) => `${WIKI_FOLDER}${WIKI_INDEX}:${line}`)];
    if (secrets.length) {
      this.audit("wiki.refused", null, actor, { reason: "secret", project, page, lines: secrets });
      throw new LoopError(400, `refused: ${secrets.join(", ")} look like a key, token or password. The wiki never holds secrets.`);
    }
    const proposal: WikiProposal = {
      id, project, page, path, title, base_page_sha256: currentPage ? sha256(currentPage) : "", base_index_sha256: currentIndex ? sha256(currentIndex) : "",
      proposed_page: proposedPage, proposed_index: proposedIndex, proposed_sha256: proposedSha(proposedPage, proposedIndex),
      diff: [...fileDiff(path, currentPage, proposedPage), ...fileDiff(`${WIKI_FOLDER}${WIKI_INDEX}`, currentIndex, proposedIndex)].join("\n"),
      summary, proposed_by: actor.kind === "bot" ? `bot:${actor.id}` : actor.id, proposed_at: this.now(), thread_id: null, decision: "pending",
    };
    const previous = this.proposals;
    const replaced = (one: WikiProposal) => one.project === project && one.page === page && one.decision === "pending";
    this.save([...previous.map((one) => replaced(one) ? { ...one, decision: "stale" as const } : one), proposal]);
    for (const old of previous.filter(replaced)) this.audit("wiki.stale", { ...old, decision: "stale" }, actor, { replacedBy: id });
    const threadId = this.deps.card?.(proposal) ?? null;
    if (threadId) this.change(id, (one) => { one.thread_id = threadId; });
    const saved = this.get(id);
    this.audit("wiki.proposed", saved, actor, { page, threadId });
    return saved;
  }

  /** Writes the page and the index only on an approval, and only when both are still the files the diff was made against. */
  decide(id: string, decision: "approved" | "denied", proposed: string | undefined, actor: LoopActor): WikiProposal {
    if (actor.kind !== "person") throw new LoopError(403, `only a person approves a change to ${WIKI_FOLDER}`);
    const proposal = this.get(id);
    if (proposal.decision !== "pending") throw new LoopError(409, `that proposal is already ${proposal.decision}`);
    if (proposed !== undefined && proposed !== proposal.proposed_sha256) throw new LoopError(409, "that is not the change this proposal shows");
    let outcome: WikiDecision = decision;
    if (decision === "approved") {
      const dir = wikiDir(proposal.project);
      const page = dir ? readPlain(join(dir, `${proposal.page}.md`)) : null;
      const index = dir ? readPlain(join(dir, WIKI_INDEX)) : null;
      const same = (text: string | null, base: string) => text !== null && (text ? sha256(text) : "") === base;
      if (!dir || !same(page, proposal.base_page_sha256) || !same(index, proposal.base_index_sha256)) outcome = "stale";
      else {
        mkdirSync(dir, { recursive: true });
        writeFileAtomic(join(dir, `${proposal.page}.md`), proposal.proposed_page, { mode: 0o644 });
        writeFileAtomic(join(dir, WIKI_INDEX), proposal.proposed_index, { mode: 0o644 });
      }
    }
    const next = this.change(id, (one) => { one.decision = outcome; one.decided_by = actor.id; one.decided_at = this.now(); });
    this.audit(outcome === "approved" ? "wiki.approved" : outcome === "denied" ? "wiki.denied" : "wiki.stale", next, actor, {});
    if (outcome === "stale") {
      this.deps.post?.(next, `${proposal.path} or the wiki index changed after this diff was shown, so nothing was written. Keeper can propose it again.`);
      throw new LoopError(409, `${proposal.path} or the wiki index changed after this diff was shown; propose it again`);
    }
    this.deps.post?.(next, outcome === "approved" ? `Saved ${proposal.path} and the wiki index (sha256 ${next.proposed_sha256.slice(0, 12)}).` : `Not saved: the ${proposal.path} change was denied.`);
    return next;
  }

  /** An answer to one of these cards through the shared card route, or null for any other card. */
  resolveCard(threadId: string, requestId: string, behavior: string, person: string, refusal: string | null = null): { status: number; body: unknown } | null {
    const found = this.proposals.find((one) => one.id === requestId && one.thread_id === threadId);
    if (!found) return null;
    if (behavior !== "allow" && behavior !== "deny") return { status: 400, body: { error: "answer this card with allow or deny" } };
    if (behavior === "allow" && refusal) return { status: 403, body: { error: refusal } };
    try {
      const proposal = this.decide(found.id, behavior === "allow" ? "approved" : "denied", undefined, { kind: "person", id: person });
      return { status: 200, body: { ok: true, outcome: "answered", proposal } };
    } catch (error) {
      if (error instanceof LoopError) return { status: error.status, body: { error: error.message } };
      throw error;
    }
  }

  private change(id: string, edit: (proposal: WikiProposal) => void): WikiProposal {
    const proposals = this.proposals.map((one) => structuredClone(one));
    const target = proposals.find((one) => one.id === id)!;
    edit(target);
    this.save(proposals);
    return structuredClone(target);
  }

  private save(proposals: WikiProposal[]): void {
    this.store.write(JSON.stringify(proposals, null, 2));
    this.proposals = proposals;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private audit(action: WikiAuditAction, proposal: WikiProposal | null, actor: LoopActor, detail: Record<string, unknown>): void {
    const snapshot = proposal ? { id: proposal.id, project: proposal.project, path: proposal.path, proposed_sha256: proposal.proposed_sha256, decision: proposal.decision } : null;
    this.deps.audit({ action, proposal: snapshot, actor, detail });
  }
}
