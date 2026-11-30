import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readDecisions } from "../server/decision-log.ts";
import { createSearchGateway } from "../server/review-loop/search-gateway.ts";
import { searchBackend } from "../server/review-loop/search-backend.ts";
import { removeTempDir } from "../server/testing/cleanup.ts";

const root = mkdtempSync(join(tmpdir(), "nightshift-gateway-probe-"));
const caller = { botId: "fixture-researcher", threadId: "fixture-thread", active: () => true };
const usage = [];
const blocked = [];
const backend = searchBackend({
  NIGHTSHIFT_SEARCH_BACKEND: "searxng",
  NIGHTSHIFT_SEARXNG_URL: process.env.NIGHTSHIFT_SEARXNG_URL ?? "http://127.0.0.1:8888",
});
const deps = {
  dataDir: root,
  backend,
  authorize: (who, tool) => who.botId === caller.botId && who.threadId === caller.threadId
    ? { taskId: "fixture-research-task", grant: tool === "web_search" ? "web-search" : "web-open" }
    : null,
  usage: (...entry) => usage.push(entry),
  blocked: (_who, reason) => blocked.push(reason),
};

try {
  const gateway = createSearchGateway(deps);
  const denied = await gateway.call({ ...caller, botId: "fixture-builder" }, { tool: "web_search", query: "denied" });
  assert.equal(denied.ok, false);
  assert.equal(usage.length, 0);

  const search = await gateway.call(caller, { tool: "web_search", query: "site:nodejs.org Node.js releases" });
  assert.equal(search.ok, true, String(search.body.error));
  assert.ok(Array.isArray(search.body.results));
  const source = search.body.results.find((one) => new URL(one.url).hostname === "nodejs.org");
  assert.ok(source, "Search must return an official Node.js page");
  const opened = await gateway.call(caller, { tool: "web_open", url: source.url });
  assert.equal(opened.ok, true, String(opened.body.error));
  assert.equal(typeof opened.body.content, "string");
  assert.ok(opened.body.content.length > 0);
  assert.equal(blocked.length, 0);

  const provenance = [{ n: 1, url: opened.body.url, accessed: opened.body.accessed.slice(0, 10), opened: true, published: "unknown", rank: null }];
  assert.deepEqual(createSearchGateway(deps).provenance("fixture-research-task", provenance), []);
  assert.equal(gateway.provenance("different-task", provenance).length, 1);
  const decisions = readDecisions(root, 100);
  const receipts = readFileSync(join(root, "search-gateway.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  for (const response of [denied, search, opened]) {
    assert.equal(decisions.filter((row) => row.requestId === response.body.requestId).length, 1);
    assert.equal(receipts.filter((row) => row.requestId === response.body.requestId && row.status === (response.ok ? "success" : "denied")).length, 1);
  }
  assert.equal(usage.length, 1);
  console.log(JSON.stringify({
    checkedAt: new Date().toISOString(),
    scope: "Synthetic caller with real SearXNG and public page reader; not a Codex research trial",
    backend: backend.name,
    searchResults: search.body.results.length,
    openedUrl: opened.body.url,
    accessed: opened.body.accessed,
    contentCharacters: opened.body.content.length,
    requests: 3,
    decisions: decisions.length,
    successfulCalls: 2,
    deniedCalls: 1,
    provenanceSurvivesRestart: true,
    foreignTaskProvenanceRejected: true,
  }, null, 2));
} finally {
  removeTempDir(root);
}
