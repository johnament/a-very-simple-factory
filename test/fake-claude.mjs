#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const WITH_VALUE = ["--output-format", "--permission-mode", "--permission-prompts", "--max-budget-usd", "--json-schema", "--model", "--tools", "--disallowedTools"];
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-p" || args[i] === "--strict-mcp-config") continue;
  if (!WITH_VALUE.includes(args[i])) fail(`unknown option ${args[i]}`);
  i++;
}
function fail(message) {
  console.error(message);
  process.exit(1);
}

if (process.env.CLAUDE_CODE_ARTIFACT !== "1") fail("no canvas tools");
const prompt = readFileSync(0, "utf8");
if (!prompt.trim()) fail("Input must be provided");
const scenario = JSON.parse(readFileSync(process.env.FAKE_SCENARIO, "utf8"));
appendFileSync(process.env.FAKE_LOG, `claude ${prompt.split("\n")[0]}\n`);
writeFileSync(process.env.FAKE_PROMPT, prompt);
appendFileSync(`${process.env.FAKE_PROMPT}.all`, `\n=== agent ===\n${prompt}`);
// As the real one does, --tools takes the canvas tools away
const canvasRead = !args.includes("--tools") && !scenario.noCanvas;

const flag = (name) => args[args.indexOf(name) + 1];
const fields = Object.keys(JSON.parse(flag("--json-schema")).properties).join();
const step = { "canvasRead,tickets": "plan", "canvasRead,summary,boards": "mock", "summary,testSeenFailing,questions": "build", summary: "repair", committed: "commit", "findings,summary": "review", body: "describe" }[fields];
if (!step) fail(`unexpected schema: ${fields}`);
appendFileSync(process.env.FAKE_LOG, `step ${step}${flag("--disallowedTools").split(",").includes("Edit") ? " read-only" : ""}\n`);
appendFileSync(`${process.env.FAKE_PROMPT}.denied`, `${JSON.stringify([step, flag("--disallowedTools").split(",")])}\n`);

// As the real one reports a run that did not finish
if (step === "build" && scenario.buildFails) {
  console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: scenario.buildFails }));
  process.exit(0);
}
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
  output = { findings: "none", summary: "what the change does now" };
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
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: output }));
