#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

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
const step = { "canvasRead,tickets": "plan", "canvasRead,summary,boards": "mock", "summary,testSeenFailing,questions": "build", summary: "repair", committed: "commit", findings: "review", body: "describe" }[fields];
if (!step) fail(`unexpected schema: ${fields}`);
appendFileSync(process.env.FAKE_LOG, `step ${step}${flag("--disallowedTools").split(",").includes("Edit") ? " read-only" : ""}\n`);
appendFileSync(`${process.env.FAKE_PROMPT}.denied`, `${JSON.stringify([step, flag("--disallowedTools").split(",")])}\n`);

let output;
const number = prompt.match(/^This is issue #(\d+)\b/m)?.[1] ?? prompt.match(/^Build issue #(\d+)/)?.[1];
if (step === "plan") output = { canvasRead, tickets: scenario.tickets };
else if (step === "build" && scenario.buildQuestion) output = { summary: "", testSeenFailing: "", questions: [scenario.buildQuestion] };
else if (step === "build") {
  for (const file of scenario.removes?.[number] ?? []) execFileSync("git", ["rm", "-q", file]);
  for (const [from, to] of scenario.renames?.[number] ?? []) execFileSync("git", ["mv", from, to]);
  for (const [file, text] of Object.entries(scenario.rewrites?.[number] ?? {})) writeFileSync(file, text);
  for (const file of scenario.writes[number]) {
    mkdirSync(file.split("/").slice(0, -1).join("/") || ".", { recursive: true });
    appendFileSync(file, `#${number}\n`);
  }
  execFileSync("git", ["add", "-A"]);
  // As when signing fails: the work is left staged, and the summary says so
  const leaves = scenario.leaves?.includes(Number(number));
  if (!leaves) execFileSync("git", ["commit", "-qm", `build ${number}`]);
  output = { summary: leaves ? "built, but signing failed so it is only staged" : "built", testSeenFailing: "x: expected 1", questions: [] };
} else if (step === "commit") {
  execFileSync("git", ["add", "-A"]);
  execFileSync("git", ["commit", "-qm", "commit pending work"]);
  output = { committed: "committed what was pending" };
} else if (step === "review") output = { findings: "none" };
else if (step === "mock") output = { canvasRead, summary: "drawn", boards: ["b"] };
else if (step === "describe") output = { body: "## What changed\n\nfilled by the agent" };
else output = { summary: "repaired nothing" };
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: output }));
