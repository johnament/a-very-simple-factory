import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const here = import.meta.dirname;
const ticket = (number, path, extra = {}) => ({ number, title: `Ticket ${number}`, state: "ready", reason: "", approach: "a", question: "", touches: [path], dependsOn: [], mockupWaits: "", mockup: "not-needed", approval: "", ...extra });
const CANVAS = "https://claude.ai/artifact/TestCanvas123";
const spec = (n) => `app/e2e/t${n}.spec.ts`;

function setup(tickets, writes) {
  const root = mkdtempSync(join(tmpdir(), "factory-"));
  const repo = join(root, "repo");
  const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" });
  git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(root, "clone", "-q", "origin.git", "repo");
  git(repo, "config", "user.email", "t@example.test");
  git(repo, "config", "user.name", "t");
  const config = { tests: "^app/e2e/.*\\.spec\\.ts$", checks: [["true"]], rules: "docs/RULES.md" };
  const configure = (more) => writeFileSync(join(repo, "factory.config.json"), JSON.stringify({ ...config, ...more }));
  configure();
  writeFileSync(join(repo, ".gitignore"), ".factory/\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "start");
  git(repo, "push", "-q", "origin", "HEAD:main");
  const env = {
    ...process.env,
    FACTORY_CLAUDE: join(here, "test/fake-claude.mjs"),
    FACTORY_GH: join(here, "test/fake-gh.mjs"),
    FACTORY_PROJECT: "",
    FAKE_SCENARIO: join(root, "scenario.json"),
    FAKE_PRS: join(root, "prs.json"),
    FAKE_LOG: join(root, "log"),
    FAKE_ISSUES: join(root, "issues.json"),
    FAKE_PROMPT: join(root, "prompt"),
  };
  writeFileSync(env.FAKE_SCENARIO, JSON.stringify({ tickets, writes, description: `Mockups: ${CANVAS}.` }));
  writeFileSync(env.FAKE_PRS, "[]");
  writeFileSync(env.FAKE_ISSUES, JSON.stringify({ labels: [], issues: {} }));
  writeFileSync(env.FAKE_LOG, "");
  chmodSync(env.FACTORY_CLAUDE, 0o755);
  chmodSync(env.FACTORY_GH, 0o755);
  const run = (args, more = {}, cwd = repo) => execFileSync("node", [join(here, "factory.mjs"), ...args], { cwd, env: { ...env, ...more }, encoding: "utf8", stdio: "pipe" });
  const prs = () => JSON.parse(readFileSync(env.FAKE_PRS, "utf8"));
  const log = () => readFileSync(env.FAKE_LOG, "utf8");
  const hub = () => JSON.parse(readFileSync(env.FAKE_ISSUES, "utf8"));
  const issue = (n) => hub().issues[n] ?? { labels: [], comments: [] };
  const reply = (n, body, authorAssociation = "MEMBER") => {
    const data = hub();
    (data.issues[n] ??= { labels: [], comments: [] }).comments.push({ body, authorAssociation, createdAt: new Date().toISOString() });
    writeFileSync(env.FAKE_ISSUES, JSON.stringify(data));
  };
  const retell = (tickets, more = {}) => writeFileSync(env.FAKE_SCENARIO, JSON.stringify({ tickets, writes, description: `Mockups: ${CANVAS}.`, ...more }));
  const prompt = () => readFileSync(env.FAKE_PROMPT, "utf8");
  const prompts = () => readFileSync(`${env.FAKE_PROMPT}.all`, "utf8").split("\n=== agent ===\n").slice(1);
  const openPr = (headRefName) => writeFileSync(env.FAKE_PRS, JSON.stringify([...prs(), { number: 100 + prs().length, headRefName, baseRefName: "main", files: [] }]));
  const closePrs = () => writeFileSync(env.FAKE_PRS, "[]");
  const deleteLabel = (name) => writeFileSync(env.FAKE_ISSUES, JSON.stringify({ ...hub(), labels: hub().labels.filter((l) => l !== name) }));
  return { repo, run, openPr, closePrs, deleteLabel, prs, log, issue, reply, retell, prompt, prompts, configure };
}
const branch = (n) => `factory/${n}-ticket-${n}`;

test("independent tickets go to main, overlapping ones stack, blocked ones are skipped", () => {
  const f = setup(
    [ticket(1, "a"), ticket(2, "b"), ticket(3, "a"), ticket(4, "c", { state: "needs-answer", reason: "which?" })],
    { 1: ["a", spec(1)], 2: ["b", spec(2)], 3: ["a", spec(3)] },
  );
  f.run(["plan", "v1"]);
  const out = f.run(["build", "v1"]);
  const bases = Object.fromEntries(f.prs().map((p) => [p.headRefName, p.baseRefName]));
  assert.deepEqual(bases, { [branch(1)]: "main", [branch(2)]: "main", [branch(3)]: branch(1) });
  assert.match(out, /#4 skipped: which\?/);
  assert.match(f.prs()[0].body, /^Only automated checks ran\. Manual verification may still be required\./);
});

test("a wrong guess about files is caught and the branch is stacked", () => {
  const f = setup([ticket(1, "a"), ticket(2, "b")], { 1: ["shared", spec(1)], 2: ["shared", spec(2)] });
  f.run(["plan", "v1"]);
  // The second conflicts for real here, so it must stop and say so, not push
  assert.throws(() => f.run(["build", "v1", "--parallel", "1"]), /conflict/i);
  assert.equal(f.prs().length, 1);
});

test("a failure stops its group, and running again carries on without repeating", () => {
  const f = setup([ticket(1, "a"), ticket(2, "a")], { 1: ["a", spec(1)], 2: ["a", spec(2)] });
  f.run(["plan", "v1"]);
  f.configure({ checks: [["false"]] });
  assert.throws(() => f.run(["build", "v1"]));
  assert.equal(f.prs().length, 0);
  f.configure();
  f.run(["build", "v1"]);
  f.run(["build", "v1"]);
  assert.equal(f.prs().length, 2);
  assert.equal(f.log().match(/gh pr create/g).length, 2);
});

test("a ticket with an unapproved mockup is not built", () => {
  const f = setup([ticket(1, "a", { mockup: "drawn" })], {});
  f.run(["plan", "v1"]);
  assert.match(f.run(["build", "v1"]), /#1 skipped: mockup drawn/);
  assert.equal(f.prs().length, 0);
});

test("a leftover worktree the factory has no record of is named, not built on", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  mkdirSync(join(f.repo, "../repo-factory/1"), { recursive: true });
  assert.throws(() => f.run(["build", "v1"]), /repo-factory\/1 already exists/);
  assert.equal(f.prs().length, 0);
});

const asking = (question) => ticket(1, "a", { state: "needs-answer", question, reason: "not settled" });

test("an open question is posted on the issue once, and the issue is labelled", () => {
  const f = setup([asking("Which colour?")], {});
  f.run(["plan", "v1"]);
  f.run(["plan", "v1"]);
  assert.equal(f.issue(1).comments.length, 1);
  assert.match(f.issue(1).comments[0].body, /Which colour\?/);
  assert.deepEqual(f.issue(1).labels, ["needs-answer"]);
});

test("the team's reply reaches the planner, an outsider's doesn't, and a settled question loses its label", () => {
  const f = setup([asking("Which colour?")], {});
  f.run(["plan", "v1"]);
  f.reply(1, "OUTSIDER says red", "NONE");
  f.reply(1, "TEAM says blue");
  f.retell([ticket(1, "a")]);
  f.run(["plan", "v1"]);
  assert.match(f.prompt(), /TEAM says blue/);
  assert.doesNotMatch(f.prompt(), /OUTSIDER/);
  assert.deepEqual(f.issue(1).labels, ["ready-to-build"]);
});

test("a follow-up is asked after a reply, but the same question isn't", () => {
  const f = setup([asking("Which colour?")], {});
  f.run(["plan", "v1"]);
  f.reply(1, "Let me think");
  f.run(["plan", "v1"]);
  assert.equal(f.issue(1).comments.length, 2);
  f.retell([asking("Which shade of blue?")]);
  f.run(["plan", "v1"]);
  assert.match(f.issue(1).comments.at(-1).body, /Which shade of blue\?/);
});

test("a dry run of plan says what it would post, and posts nothing", () => {
  const f = setup([asking("Which colour?")], {});
  const out = f.run(["plan", "v1", "--dry-run"]);
  assert.match(out, /Would comment on #1: Which colour\?/);
  assert.match(out, /Would label #1: \+needs-answer/);
  assert.deepEqual(f.issue(1), { labels: [], comments: [] });
});

test("a ticket waiting for a mockup is labelled so", () => {
  const f = setup([ticket(1, "a", { mockup: "missing" })], {});
  f.run(["plan", "v1"]);
  assert.deepEqual(f.issue(1).labels, ["needs-mockup"]);
});

test("a ready ticket is labelled so, even while it waits for another, and loses it when a question opens", () => {
  const f = setup([ticket(1, "a"), ticket(2, "b", { dependsOn: [1] })], {});
  f.run(["plan", "v1"]);
  assert.deepEqual(f.issue(1).labels, ["ready-to-build"]);
  assert.deepEqual(f.issue(2).labels, ["ready-to-build"]);
  f.retell([asking("Which colour?"), ticket(2, "b", { dependsOn: [1] })]);
  assert.match(f.run(["plan", "v1", "--dry-run"]), /Would label #1: \+needs-answer -ready-to-build/);
  assert.deepEqual(f.issue(1).labels, ["ready-to-build"]);
  f.run(["plan", "v1"]);
  assert.deepEqual(f.issue(1).labels, ["needs-answer"]);
  assert.deepEqual(f.issue(2).labels, ["ready-to-build"]);
});

test("a dry run of plan says it would label a ready ticket, and labels nothing", () => {
  const f = setup([ticket(1, "a")], {});
  assert.match(f.run(["plan", "v1", "--dry-run"]), /Would label #1: \+ready-to-build/);
  assert.deepEqual(f.issue(1).labels, []);
});

test("a built ticket loses the ready label, and plan leaves it off while the pull request is open", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  assert.deepEqual(f.issue(1).labels, []);
  f.run(["plan", "v1"]);
  assert.deepEqual(f.issue(1).labels, []);
  f.closePrs();
  f.run(["plan", "v1"]);
  assert.deepEqual(f.issue(1).labels, ["ready-to-build"]);
});

test("build takes the ready label off a ticket that already has a pull request", () => {
  const f = setup([ticket(1, "a")], {});
  f.run(["plan", "v1"]);
  f.openPr(branch(1));
  f.run(["build", "v1"]);
  assert.deepEqual(f.issue(1).labels, []);
});

test("plan takes the ready label off a ticket that has a pull request, whatever its title is now", () => {
  const f = setup([ticket(1, "a")], {});
  f.run(["plan", "v1"]);
  f.openPr("factory/1-an-earlier-title");
  f.run(["plan", "v1"]);
  assert.deepEqual(f.issue(1).labels, []);
});

test("a ticket whose issue has left the open list since the plan is still finished", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  f.retell([]);
  assert.match(f.run(["build", "v1"]), /#1 done/);
});

test("a ready label that can't be removed doesn't fail a built ticket or stop its group", () => {
  const f = setup([ticket(1, "a"), ticket(2, "a")], { 1: ["a", spec(1)], 2: ["a", spec(2)] });
  f.run(["plan", "v1"]);
  f.deleteLabel("ready-to-build");
  const out = f.run(["build", "v1"]);
  assert.match(out, /#1: could not remove the ready-to-build label/);
  assert.match(out, /#2 done/);
  assert.equal(f.prs().length, 2);
});

test("a failed build keeps the ready label", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  f.configure({ checks: [["false"]] });
  assert.throws(() => f.run(["build", "v1"]));
  assert.deepEqual(f.issue(1).labels, ["ready-to-build"]);
});

test("a planner that couldn't read the canvas stops the plan and posts nothing", () => {
  const f = setup([asking("Which colour?")], {});
  f.retell([asking("Which colour?")], { noCanvas: true });
  assert.throws(() => f.run(["plan", "v1"]), /could not read the canvas/);
  assert.deepEqual(f.issue(1), { labels: [], comments: [] });
});

test("a question met while building is posted on the issue", () => {
  const f = setup([ticket(1, "a")], {});
  f.run(["plan", "v1"]);
  f.retell([ticket(1, "a")], { buildQuestion: "Who may see it?" });
  assert.throws(() => f.run(["build", "v1"]), /Needs your answer/);
  assert.match(f.issue(1).comments[0].body, /Who may see it\?/);
  assert.deepEqual(f.issue(1).labels, ["needs-answer"]);
});

test("the canvas is the one the milestone's description links to", () => {
  const f = setup([ticket(1, "a", { mockup: "missing" })], {});
  f.run(["plan", "v1"]);
  assert.ok(f.prompt().includes(CANVAS));
  f.run(["mock", "v1"]);
  assert.ok(f.prompt().includes(CANVAS));
});

test("without a canvas link, plan still runs and mock says what to add", () => {
  const f = setup([ticket(1, "a", { mockup: "missing" })], {});
  f.retell([ticket(1, "a", { mockup: "missing" })], { description: "", noCanvas: true });
  f.run(["plan", "v1"]);
  assert.doesNotMatch(f.prompt(), /claude\.ai/);
  assert.throws(() => f.run(["mock", "v1"]), /Add the canvas link to the description of milestone v1/);
});

test("two canvas links are refused, not guessed between", () => {
  const f = setup([ticket(1, "a")], {});
  f.retell([ticket(1, "a")], { description: `${CANVAS} and https://claude.ai/artifact/Other456` });
  assert.throws(() => f.run(["plan", "v1"]), /more than one canvas/);
});

test("without a config file it says what to add", () => {
  const f = setup([ticket(1, "a")], {});
  rmSync(join(f.repo, "factory.config.json"));
  assert.throws(() => f.run(["plan", "v1"]), /factory\.config\.json/);
});

test("a misspelt setting is refused, not ignored", () => {
  const f = setup([ticket(1, "a")], {});
  f.configure({ chekcs: [] });
  assert.throws(() => f.run(["plan", "v1"]), /unknown setting chekcs/);
});

test("each lane's ports and the shared settings reach the checks, and agents get the rules file", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.configure({ ports: { WEB_PORT: 5000 }, env: { DB: "local" }, checks: [["sh", "-c", 'test "$WEB_PORT/$DB" = 5000/local']] });
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  assert.equal(f.prs().length, 1);
  assert.match(f.prompt(), /docs\/RULES\.md|code-review/);
});

test("it works from a folder inside the checkout", () => {
  const f = setup([ticket(1, "a")], {});
  mkdirSync(join(f.repo, "sub"));
  f.run(["plan", "v1"], {}, join(f.repo, "sub"));
  assert.ok(existsSync(join(f.repo, ".factory/v1/plan.md")));
});

test("the milestone's description reaches every agent as shared notes", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.retell([ticket(1, "a", { mockup: "missing" })], { description: `No card games in site text.\nMockups: ${CANVAS}` });
  f.run(["plan", "v1"]);
  f.run(["mock", "v1"]);
  f.retell([ticket(1, "a")], { description: "No card games in site text." });
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  // plan, mock, plan, build, review
  assert.equal(f.prompts().length, 5);
  for (const prompt of f.prompts()) assert.match(prompt, /<milestone-notes>\nNo card games in site text\./);
});

test("a milestone without a description adds nothing", () => {
  const f = setup([ticket(1, "a")], {});
  f.retell([ticket(1, "a")], { description: null });
  f.run(["plan", "v1"]);
  assert.doesNotMatch(f.prompt(), /milestone-notes/);
});
