// What of the person's Claude setup an agent is given
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "./config.mjs";
import { inRepo, setup, spec, ticket } from "./test/helpers.mjs";

const PLUGINS = ["playwright@claude-plugins-official", "superpowers@superpowers-marketplace", "hivemind@tools", "cc-plugin-agents-md@builtin"];
const server = { command: "true" };
const json = (path, value) => writeFileSync(path, JSON.stringify(value));

const commit = (f) => {
  inRepo(f, "add", "-A");
  inRepo(f, "commit", "-qm", "set up");
  inRepo(f, "push", "-q", "origin", "HEAD:main");
};
/** A ticket in a repository whose owner has plugins, and servers of every scope. */
function setupWithClaude(more = {}) {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.configure(more);
  const claude = join(f.root, "claude");
  json(join(claude, "fake-plugins.json"), PLUGINS.map((id) => ({ id, enabled: true })));
  json(join(claude, ".claude.json"), {
    mcpServers: { "mail": server, hivemind: server },
    // A server added for one project is kept under its checkout, though the agent works in a worktree
    projects: { [realpathSync(f.repo)]: { mcpServers: { "mine-here": server } }, "/elsewhere": { mcpServers: { theirs: server } } },
    claudeAiMcpEverConnected: ["claude.ai Google Drive", "claude.ai Gmail"],
  });
  // Committed, so the worktrees have it too
  json(join(f.repo, ".mcp.json"), { mcpServers: { db: server } });
  commit(f);
  return f;
}
const settings = (call) => JSON.parse(call.args[call.args.indexOf("--settings") + 1]);
const off = (call) => Object.entries(settings(call).enabledPlugins).filter(([, on]) => !on).map(([id]) => id);
const denied = (call) => settings(call).deniedMcpServers.map((s) => s.serverName).sort();
/** Which step each call was for, by what it was asked. */
const stepOf = (call) => (call.args.includes("--resume") ? "report" : !call.args.includes("--json-schema") ? "review" : Object.keys(JSON.parse(call.args[call.args.indexOf("--json-schema") + 1]).properties).join());

test("every agent is given no plugin or server but Hivemind, and a review's second call the same", () => {
  const f = setupWithClaude();
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  const calls = f.calls();
  assert.ok(calls.some((c) => stepOf(c) === "review") && calls.some((c) => stepOf(c) === "report"));
  for (const call of calls) {
    // The built-in ones stay: one reads AGENTS.md, which is the project's instructions
    assert.deepEqual(off(call), ["playwright@claude-plugins-official", "superpowers@superpowers-marketplace"]);
    assert.deepEqual(denied(call), ["db", "mail", "mine-here"]);
    assert.equal(settings(call).disableClaudeAiConnectors, true);
    // It would take two canvas tools away, and every kept server with it
    assert.ok(!call.args.includes("--strict-mcp-config"));
  }
});

test("without a canvas only mock's agents would have the canvas tools, so plan, build and review have none", () => {
  const f = setupWithClaude();
  f.retell([ticket(1, "a")], { description: "" });
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  assert.deepEqual(f.calls().filter((c) => c.artifacts), []);
});

test("with a canvas, plan, mock and build have the canvas tools, and the other steps do not", () => {
  const f = setupWithClaude();
  // A check that fails once, so that a repair runs, and a template, so that the description is written by an agent
  f.configure({ checks: [["sh", "-c", `test -f ${join(f.root, "checked")} || { touch ${join(f.root, "checked")}; exit 1; }`]] });
  mkdirSync(join(f.repo, ".github"));
  writeFileSync(join(f.repo, ".github/pull_request_template.md"), "## What changed\n");
  commit(f);
  f.retell([ticket(1, "a", { mockup: "missing" })]);
  f.run(["plan", "v1"]);
  f.run(["mock", "v1"]);
  f.retell([ticket(1, "a", { mockup: "approved", approval: "approved on the canvas" })]);
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  const having = Object.fromEntries(f.calls().map((c) => [stepOf(c), c.artifacts]));
  assert.deepEqual(having, {
    "canvasRead,tickets": true,
    "canvasRead,summary,boards": true,
    "summary,testSeenFailing,questions": true,
    summary: false,
    review: false,
    report: false,
    body: false,
  });
});

test("a plugin or server named in keep is left on, by name or by full id", () => {
  const f = setupWithClaude({ keep: ["playwright", "superpowers@superpowers-marketplace", "db"] });
  f.run(["plan", "v1"]);
  const [call] = f.calls();
  assert.deepEqual(off(call), []);
  assert.deepEqual(denied(call), ["mail", "mine-here"]);
  assert.equal(settings(call).disableClaudeAiConnectors, true);
});

test("keeping a claude.ai connector leaves the others denied", () => {
  const f = setupWithClaude({ keep: ["claude.ai Gmail"] });
  f.run(["plan", "v1"]);
  const [call] = f.calls();
  // Said as false it would turn them on for someone who has switched them off
  assert.ok(!("disableClaudeAiConnectors" in settings(call)));
  assert.deepEqual(denied(call), ["claude.ai Google Drive", "db", "mail", "mine-here"]);
});

test("a server in an .mcp.json that starts with a byte order mark is switched off, as the CLI loads it", () => {
  const f = setupWithClaude();
  writeFileSync(join(f.repo, ".mcp.json"), `\uFEFF${JSON.stringify({ mcpServers: { marked: server } })}`);
  commit(f);
  f.run(["plan", "v1"]);
  assert.deepEqual(denied(f.calls()[0]), ["mail", "marked", "mine-here"]);
});

test("the legacy .config.json is read in place of .claude.json, as the CLI does", () => {
  const f = setupWithClaude();
  json(join(f.root, "claude", ".config.json"), { mcpServers: { legacy: server } });
  f.run(["plan", "v1"]);
  assert.deepEqual(denied(f.calls()[0]), ["db", "legacy"]);
});

test("a space around a name in keep does not stop it matching", () => {
  const f = setupWithClaude({ keep: [" playwright ", "db\n"] });
  f.run(["plan", "v1"]);
  const [call] = f.calls();
  assert.deepEqual(off(call), ["superpowers@superpowers-marketplace"]);
  assert.deepEqual(denied(call), ["mail", "mine-here"]);
});

test("keep must be a list of names", () => {
  const f = setupWithClaude();
  for (const keep of ["playwright", [1], [""], null]) {
    f.configure({ keep });
    assert.throws(() => loadConfig(f.repo), /"keep" must be an array of plugin and MCP server names/);
  }
});

test("a setup that cannot be read stops the run before any agent starts", () => {
  const f = setupWithClaude();
  writeFileSync(join(f.root, "claude", "fake-plugins.json"), "not json");
  assert.throws(() => f.run(["plan", "v1"]), /plugin list/);
  assert.doesNotMatch(f.log(), /^claude /m);
});
