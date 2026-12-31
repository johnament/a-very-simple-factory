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

let output;
const build = prompt.match(/^Build issue #(\d+)/);
if (prompt.startsWith("Plan these")) output = { canvasRead, tickets: scenario.tickets };
else if (build && scenario.buildQuestion) output = { summary: "", testSeenFailing: "", questions: [scenario.buildQuestion] };
else if (build) {
  for (const file of scenario.writes[build[1]]) {
    mkdirSync(file.split("/").slice(0, -1).join("/") || ".", { recursive: true });
    appendFileSync(file, `#${build[1]}\n`);
  }
  execFileSync("git", ["add", "-A"]);
  execFileSync("git", ["commit", "-qm", `build ${build[1]}`]);
  output = { summary: "built", testSeenFailing: "x: expected 1", questions: [] };
} else if (prompt.startsWith("Use the code-review")) output = { findings: "none" };
else if (prompt.startsWith("Draw or revise")) output = { canvasRead, summary: "drawn", boards: ["b"] };
else output = { summary: "ok" };
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: output }));
