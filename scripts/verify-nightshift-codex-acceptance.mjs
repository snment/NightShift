import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const root = process.env.NIGHTSHIFT_ACCEPTANCE_DATA;
const cli = process.env.NIGHTSHIFT_CODEX_CLI;
const git = process.env.NIGHTSHIFT_GIT;
const output = process.env.NIGHTSHIFT_ACCEPTANCE_REPORT;
assert.ok(root && cli && git && output, "Explicit acceptance data, CLI, Git, and report paths are required");
assert.equal(resolve(root), process.env.OMB_DATA_DIR, "The acceptance data directory must be explicit before module loading");
assert.ok(!existsSync(output), "Keep the previous report; use a new report path for a new run");
const marker = JSON.parse(readFileSync(join(root, "acceptance-profile.json"), "utf8"));
assert.equal(marker.purpose, "nightshift-codex-acceptance");
assert.equal(marker.instanceId, "codex");
const config = JSON.parse(readFileSync(join(root, "config.json"), "utf8"));
assert.equal(config.instances.codex.config.nativeHome, "app-owned");
assert.equal(config.instances.codex.config.fullAuto, false);

const { verificationServerEnvironment, verificationServerArgs, runControlOmb } = await import("./control-omb.ts");
const { freePortBlock } = await import("../server/testing/ports.ts");
const { waitForExit } = await import("../server/testing/cleanup.ts");
const { killCliTree } = await import("../server/procs.ts");
const { Store } = await import("../server/store.ts");
const { closeMessageDb } = await import("../server/message-db.ts");
const { RESEARCH_ALLOW_KEYS } = await import("../server/review-loop/research-allow.ts");
const { readDecisions } = await import("../server/decision-log.ts");
const { WorkTaskStore } = await import("../server/review-loop/store.ts");
const { validateResearchPacket } = await import("../server/review-loop/research-packet.ts");
const { createSearchGateway } = await import("../server/review-loop/search-gateway.ts");
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const runId = Date.now().toString();
const project = join(root, `research-fixture-${runId}`);
mkdirSync(join(project, "docs", "research"), { recursive: true });
const gitRun = (...args) => execFileSync(git, args, { cwd: project, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
gitRun("init", "-q", "-b", "main");
gitRun("config", "user.name", "NightShift acceptance");
gitRun("config", "user.email", "acceptance@example.test");
gitRun("config", "commit.gpgsign", "false");
writeFileSync(join(project, "MEMORY.md"), "# Acceptance memory\n\nNo production data.\n");
writeFileSync(join(project, "docs", "research", ".gitkeep"), "");
gitRun("add", ".");
gitRun("commit", "-q", "-m", "Seed disposable research fixture");

const selection = { instanceId: "codex", model: "gpt-6.1-sol" };
const store = new Store(() => selection, undefined, () => "codex");
assert.ok(store.bots.every((bot) => ["NightShift", "Researcher", "Builder", "Reviewer", "Keeper"].includes(bot.name)), "Unexpected acceptance bot registry");
const bots = {};
for (const name of ["NightShift", "Researcher", "Builder", "Reviewer", "Keeper"]) {
  const bot = store.bots.find((one) => one.name === name) ?? store.createBot({ name, cwd: project, modelSelection: selection,
    soul: readFileSync(join(repoRoot, "nightshift", "souls", name === "NightShift" ? "team-brief.md" : `${name.toLowerCase()}.md`), "utf8") }, { seedMessages: false });
  if (name === "NightShift") store.setChiefOfStaff(bot.id);
  store.patchBot(bot.id, { cwd: project, modelSelection: selection, approvalMode: "ask", autoApprove: false, computer: "off", browser: false,
    alwaysAllow: name === "Researcher" ? Object.values(RESEARCH_ALLOW_KEYS) : [] });
  bots[name] = bot.id;
}
closeMessageDb();
const tasksPath = join(root, "work-tasks.json");
const tasks = new WorkTaskStore(tasksPath);
const seeded = Array.from({ length: 3 }, (_, index) => {
  const task = tasks.create({ title: `Gateway acceptance ${runId} case ${index + 1}`, project, base_branch: "main",
    tags: ["research", "routine"], created_by: "acceptance-fixture",
    description: "Use the NightShift gateway to find the official Node.js previous releases page. Open that page, read its release schedule, and write a short cited research packet. Do not use a shell, native search, subagents, or other web tools." });
  return tasks.update(task.id, (one) => { one.status = "Blocked"; one.blocked_reason = "Fixture queued before server start"; });
});
const currentTask = (id) => JSON.parse(readFileSync(tasksPath, "utf8")).find((task) => task.id === id);
config.features = { ...config.features, smartSetupChoices: false };
config.instances.codex.config.cli = cli;
writeFileSync(join(root, "config.json"), JSON.stringify(config, null, 2) + "\n");
mkdirSync(join(root, "tmp"), { recursive: true });
const port = await freePortBlock([0, 1]);
const url = `http://127.0.0.1:${port}`;
const env = verificationServerEnvironment(process.env, root, port);
env.PATH = [dirname(process.execPath), dirname(git), join(env.SYSTEMROOT ?? "C:\\Windows", "System32"), join(env.SYSTEMROOT ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0")].join(delimiter);
env.NIGHTSHIFT_GIT = git;
env.NIGHTSHIFT_SEARCH_BACKEND = "searxng";
env.NIGHTSHIFT_SEARXNG_URL = "http://127.0.0.1:8888";
env.OMB_LOOPBACK_TRUST = "service";
const logPath = join(root, `gateway-acceptance-${runId}.log`);
const log = openSync(logPath, "a", 0o600);
const child = spawn(process.execPath, verificationServerArgs(env), { cwd: repoRoot, env, stdio: ["ignore", log, log], windowsHide: true });
closeSync(log);
const report = { startedAt: new Date().toISOString(), url, pid: child.pid, project, logPath, model: selection.model,
  serviceTrust: true, ownerSignIns: 0, operatorUserMessages: 0, ownerCardsAnswered: 0, cases: [], verified: false };
const save = () => writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
const delay = (ms) => new Promise((done) => setTimeout(done, ms));
save();
try {
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error("Acceptance server exited before readiness; inspect local log");
    try { ready = (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) })).ok; } catch {}
    if (ready) break;
    await delay(300);
  }
  assert.ok(ready, "Acceptance server did not become ready");
  console.log(JSON.stringify({ state: "ready", url, pid: child.pid, serviceTrust: true }));
  for (let index = 1; index <= 3; index++) {
    const result = await runControlOmb(["task", "transition", seeded[index - 1].id, "resume", "--as-bot", bots.Keeper, "--url", url]);
    const task = result.task;
    assert.ok(task?.id, "Task creation did not return a task");
    const entry = { taskId: task.id, startedAt: new Date().toISOString() };
    report.cases.push(entry); save();
    console.log(JSON.stringify({ state: "research-started", case: index, taskId: task.id }));
    const deadline = Date.now() + 240000;
    let current = task;
    while (Date.now() < deadline) {
      current = currentTask(task.id);
      if (["Done", "Blocked"].includes(current.status)) break;
      await delay(2000);
    }
    entry.status = current.status;
    entry.blockedReason = current.blocked_reason;
    entry.threadId = current.research_thread_id;
    entry.worktree = current.worktree_path;
    entry.packetPath = current.research_path;
    if (entry.packetPath) {
      const packet = readFileSync(join(entry.worktree, entry.packetPath), "utf8");
      const check = validateResearchPacket(packet);
      const proof = createSearchGateway({ dataDir: root, authorize: () => null, usage: () => {}, blocked: () => {} });
      entry.packetValidated = check.ok && proof.provenance(task.id, check.sources).length === 0;
      entry.packetSha256 = createHash("sha256").update(packet).digest("hex");
      entry.sources = check.sources;
    }
    entry.tokenUsage = current.token_usage;
    entry.searchUsage = current.search_usage;
    const receiptsPath = join(root, "search-gateway.ndjson");
    const receipts = existsSync(receiptsPath) ? readFileSync(receiptsPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
    entry.receipts = receipts.filter((row) => row.taskId === task.id);
    const decisions = readDecisions(root, 1000);
    const ids = [...new Set(entry.receipts.map((row) => row.requestId))];
    entry.requests = ids.length;
    entry.matchedDecisions = ids.filter((id) => decisions.some((row) => row.requestId === id)).length;
    entry.successfulSearches = entry.receipts.filter((row) => row.tool === "web_search" && row.status === "success").length;
    entry.successfulOpens = entry.receipts.filter((row) => row.tool === "web_open" && row.status === "success").length;
    entry.completedAt = new Date().toISOString();
    entry.verified = current.status === "Done" && entry.packetValidated && entry.requests > 0 && entry.requests === entry.matchedDecisions && entry.successfulSearches > 0 && entry.successfulOpens > 0;
    save(); console.log(JSON.stringify({ case: index, status: entry.status, verified: entry.verified, requests: entry.requests, matchedDecisions: entry.matchedDecisions, blockedReason: entry.blockedReason }));
    assert.ok(entry.verified, "Research trial did not meet acceptance; preserve the failed report before retrying");
  }
  assert.equal(new Set(report.cases.map((entry) => entry.threadId)).size, 3, "Each trial requires a fresh conversation");
  report.verified = true;
} catch (error) {
  report.error = error.message;
  process.exitCode = 1;
  console.log(JSON.stringify({ state: "failed", error: report.error }));
} finally {
  if (report.verified) {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${url}/api/bots?messages=0`, { signal: AbortSignal.timeout(1000) });
        const { bots: currentBots } = await response.json();
        if (currentBots?.every((bot) => !bot.busy)) { report.reportsSettled = true; break; }
      } catch { break; }
      await delay(1000);
    }
  }
  report.serverStopped = await killCliTree(child);
  await waitForExit(child);
  report.finishedAt = new Date().toISOString();
  save();
}
