#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const WITH_VALUE = ["--output-format", "--permission-mode", "--permission-prompts", "--max-budget-usd", "--json-schema", "--resume", "--model", "--tools", "--disallowedTools", "--settings"];
const args = process.argv.slice(2);
// Tests must not depend on the person's setup, so there has to be one of their own
if (!process.env.CLAUDE_CONFIG_DIR) fail("the test has no Claude setup of its own");
const setupFile = (name) => {
  const path = `${process.env.CLAUDE_CONFIG_DIR}/${name}`;
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
};
// The one command asked of it that runs no agent. What is installed is what the test says is
if (args.join(" ") === "plugin list --json") {
  console.log(JSON.stringify(setupFile("fake-plugins.json") ?? []));
  process.exit(0);
}
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-p" || args[i] === "--strict-mcp-config") continue;
  if (!WITH_VALUE.includes(args[i])) fail(`unknown option ${args[i]}`);
  i++;
}
function fail(message) {
  console.error(message);
  process.exit(1);
}

const prompt = readFileSync(0, "utf8");
if (!prompt.trim()) fail("Input must be provided");
const scenario = JSON.parse(readFileSync(process.env.FAKE_SCENARIO, "utf8"));
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
// Only the settings the factory gives, in the shapes the real one takes: it passes over what it does not know
const SETTINGS = {
  enabledPlugins: (v) => Object.values(v).every((on) => typeof on === "boolean"),
  deniedMcpServers: (v) => v.every((server) => typeof server.serverName === "string" && Object.keys(server).length === 1),
  disableClaudeAiConnectors: (v) => typeof v === "boolean",
};
for (const [key, value] of Object.entries(JSON.parse(flag("--settings") ?? "{}"))) if (!SETTINGS[key]?.(value)) fail(`unexpected setting ${key}: ${JSON.stringify(value)}`);
// As the real one does, it has the canvas tools only when asked for them, and --tools takes them away
const artifacts = process.env.CLAUDE_CODE_ARTIFACT === "1" && !args.includes("--tools");
appendFileSync(`${process.env.FAKE_PROMPT}.calls`, `${JSON.stringify({ args, prompt, artifacts })}\n`);
const reply = (more) => console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, total_cost_usd: scenario.cost ?? 0.1, ...more }));
// As the real one reports a run that did not finish: what it cost is still said, and it exits with 1
const unfinished = (more) => {
  reply({ is_error: true, ...more });
  process.exit(1);
};
const capped = (total_cost_usd) => unfinished({ subtype: "error_max_budget_usd", errors: [`Reached maximum budget ($${flag("--max-budget-usd")})`], total_cost_usd });
const fields = flag("--json-schema") && Object.keys(JSON.parse(flag("--json-schema")).properties).join();

// A resumed session is the same agent going on, so it is not logged as another. As the real one does, it finds only a session begun in this folder
const resumed = flag("--resume");
const sessionFile = (id) => `${process.env.FAKE_PROMPT}.session-${id}`;
if (resumed) {
  if (!existsSync(sessionFile(resumed)) || readFileSync(sessionFile(resumed), "utf8") !== process.cwd()) fail(`No conversation found with session ID: ${resumed}`);
  if (fields !== "findings,summary") fail(`unexpected schema: ${fields}`);
  appendFileSync(process.env.FAKE_LOG, "resume\n");
  // A resumed session's total includes what it had cost before
  const total = (scenario.reviewCost ?? 0.25) + 0.05;
  if (scenario.capped === "report") capped(total);
  reply({ total_cost_usd: total, session_id: resumed, structured_output: { findings: "none", summary: "what the change does now" } });
  process.exit(0);
}
appendFileSync(process.env.FAKE_LOG, `claude ${prompt.split("\n")[0]}\n`);
writeFileSync(process.env.FAKE_PROMPT, prompt);
appendFileSync(`${process.env.FAKE_PROMPT}.all`, `\n=== agent ===\n${prompt}`);
const canvasRead = artifacts && !scenario.noCanvas;

// Only a review runs with no schema: a skill it forks would otherwise report through the schema's tool
const step = !fields ? "review" : { "canvasRead,tickets": "plan", "canvasRead,summary,boards": "mock", "summary,testSeenFailing,questions": "build", summary: "repair", committed: "commit", body: "describe" }[fields];
if (!step) fail(`unexpected schema: ${fields}`);
appendFileSync(process.env.FAKE_LOG, `step ${step}${flag("--disallowedTools").split(",").includes("Edit") ? " read-only" : ""}\n`);
appendFileSync(`${process.env.FAKE_PROMPT}.denied`, `${JSON.stringify([step, flag("--disallowedTools").split(",")])}\n`);

if (scenario.capped === step) capped(scenario.cost ?? 5.5);
// As the real one reports an API error, such as a bad model: the subtype still says success
if (step === "build" && scenario.apiError) {
  console.error("stderr of the failed run");
  unfinished({ subtype: "success", terminal_reason: "api_error", api_error_status: 404, result: scenario.apiError, total_cost_usd: 0 });
}
if (step === "build" && scenario.buildFails) unfinished({ subtype: "error_during_execution", result: scenario.buildFails });
// What people do on GitHub while an agent works
const onIssues = (change) => {
  const hub = JSON.parse(readFileSync(process.env.FAKE_ISSUES, "utf8"));
  change(hub.issues);
  writeFileSync(process.env.FAKE_ISSUES, JSON.stringify(hub));
};
for (const [n, from, to] of step === "plan" ? (scenario.meanwhile ?? []) : []) {
  onIssues((issues) => issues[n].comments.forEach((c) => (c.body = c.body.replace(from, to))));
}
if (step === "mock" && scenario.approvesWhileDrawing) {
  onIssues((issues) => (issues[scenario.approvesWhileDrawing] ??= { labels: [], comments: [] }).comments.push({ body: "APPROVED WHILE DRAWING", authorAssociation: "OWNER", createdAt: new Date().toISOString() }));
}
let output;
const number = prompt.match(/^This is issue #(\d+)\b/m)?.[1] ?? prompt.match(/^Build issue #(\d+)/)?.[1];
if (step === "build") appendFileSync(process.env.FAKE_LOG, `port #${number} ${process.env.WEB_PORT}\n`);
// A test can keep a ticket's build agent at work until it makes the file
if (step === "build" && scenario.holds?.includes(Number(number))) {
  const release = `${process.env.FAKE_PROMPT}.release-${number}`;
  writeFileSync(`${release}.holding`, "");
  while (!existsSync(release)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}
if (step === "plan") output = { canvasRead, tickets: scenario.tickets };
else if (step === "build" && scenario.buildQuestion) output = { summary: "", testSeenFailing: "", questions: [scenario.buildQuestion] };
else if (step === "build" && scenario.resolves && prompt.includes("Conflict with")) {
  execFileSync("git", ["rebase", "-q", "-X", "theirs", `origin/${scenario.resolves[0]}`]);
  output = { summary: "resolved", testSeenFailing: "x: expected 1", questions: [] };
} else if (step === "build") {
  for (const file of scenario.removes?.[number] ?? []) execFileSync("git", ["rm", "-q", file]);
  for (const [from, to] of scenario.renames?.[number] ?? []) execFileSync("git", ["mv", from, to]);
  for (const [file, text] of Object.entries(scenario.rewrites?.[number] ?? {})) writeFileSync(file, text);
  // A build that gets nothing done
  const idle = scenario.idle?.includes(Number(number));
  for (const file of idle ? [] : scenario.writes[number]) {
    mkdirSync(file.split("/").slice(0, -1).join("/") || ".", { recursive: true });
    appendFileSync(file, `#${number}\n`);
  }
  execFileSync("git", ["add", "-A"]);
  // As when signing fails: the work is left staged, and the summary says so
  const leaves = scenario.leaves?.includes(Number(number));
  if (!leaves && !idle) execFileSync("git", ["commit", "-qm", `build ${number}`]);
  output = { summary: leaves ? "built, but signing failed so it is only staged" : "built", testSeenFailing: "x: expected 1", questions: [] };
} else if (step === "commit") {
  execFileSync("git", ["add", "-A"]);
  for (const file of scenario.leavesOut ?? []) execFileSync("git", ["reset", "-q", "--", file]);
  execFileSync("git", ["commit", "-qm", "commit pending work"]);
  output = { committed: "committed what was pending" };
} else if (step === "review") {
  if (scenario.noReview) fail("out of budget");
  const session = `session-${process.pid}`;
  writeFileSync(sessionFile(session), process.cwd());
  reply({ session_id: session, total_cost_usd: scenario.reviewCost ?? 0.25, result: "reviewed" });
  process.exit(0);
}
else if (step === "mock") output = { canvasRead, summary: "drawn", boards: ["b"] };
else if (step === "describe") output = { body: "## What changed\n\nfilled by the agent" };
else {
  for (const file of scenario.repairs ?? []) {
    mkdirSync(file.split("/").slice(0, -1).join("/"), { recursive: true });
    appendFileSync(file, "repaired\n");
    execFileSync("git", ["add", "-A"]);
    execFileSync("git", ["commit", "-qm", "repair"]);
  }
  output = { summary: "repaired nothing" };
}
reply({ structured_output: output });
