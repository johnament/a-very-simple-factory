import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const here = import.meta.dirname;
const ticket = (number, path, extra = {}) => ({ number, title: `Ticket ${number}`, state: "ready", reason: "", approach: "a", question: "", touches: [path], dependsOn: [], mockupWaits: "", mockup: "not-needed", approval: "", ...extra });
const spec = (n) => `app/e2e/t${n}.spec.ts`;

function setup(tickets, writes) {
  const root = mkdtempSync(join(tmpdir(), "factory-"));
  const repo = join(root, "repo");
  const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" });
  git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(root, "clone", "-q", "origin.git", "repo");
  git(repo, "config", "user.email", "t@example.test");
  git(repo, "config", "user.name", "t");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  cpSync(here, join(repo, "scripts/factory"), { recursive: true });
  writeFileSync(join(repo, ".gitignore"), ".factory/\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "start");
  git(repo, "push", "-q", "origin", "HEAD:main");
  const env = {
    ...process.env,
    FACTORY_CLAUDE: join(here, "test/fake-claude.mjs"),
    FACTORY_GH: join(here, "test/fake-gh.mjs"),
    FACTORY_SETUP: "[]",
    FACTORY_PROJECT: "",
    FACTORY_CHECKS: '[["true"]]',
    FAKE_SCENARIO: join(root, "scenario.json"),
    FAKE_PRS: join(root, "prs.json"),
    FAKE_LOG: join(root, "log"),
  };
  writeFileSync(env.FAKE_SCENARIO, JSON.stringify({ tickets, writes }));
  writeFileSync(env.FAKE_PRS, "[]");
  writeFileSync(env.FAKE_LOG, "");
  chmodSync(env.FACTORY_CLAUDE, 0o755);
  chmodSync(env.FACTORY_GH, 0o755);
  const run = (args, more = {}) => execFileSync("node", ["scripts/factory/factory.mjs", ...args], { cwd: repo, env: { ...env, ...more }, encoding: "utf8", stdio: "pipe" });
  const prs = () => JSON.parse(readFileSync(env.FAKE_PRS, "utf8"));
  const log = () => readFileSync(env.FAKE_LOG, "utf8");
  return { repo, run, prs, log };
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
  assert.match(f.prs()[0].body, /^Not clicked through in a browser/);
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
  assert.throws(() => f.run(["build", "v1"], { FACTORY_CHECKS: '[["false"]]' }));
  assert.equal(f.prs().length, 0);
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

test("answers survive planning again", () => {
  const f = setup([ticket(1, "a", { state: "needs-answer", question: "Which?" })], {});
  f.run(["plan", "v1"]);
  const file = join(f.repo, ".factory/v1/plan.md");
  writeFileSync(file, readFileSync(file, "utf8").replace("Answer: ", "Answer: the blue one"));
  f.run(["plan", "v1"]);
  assert.match(readFileSync(file, "utf8"), /Answer: the blue one/);
});

test("a leftover worktree the factory has no record of is named, not built on", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  mkdirSync(join(f.repo, "../repo-factory/1"), { recursive: true });
  assert.throws(() => f.run(["build", "v1"]), /repo-factory\/1 already exists/);
  assert.equal(f.prs().length, 0);
});
