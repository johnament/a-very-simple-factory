import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ticket, CANVAS, spec, setup, branch, failure, override } from "./test/helpers.mjs";

test("a project's prompt replaces the factory's wording, and the safeguards and data stay", () => {
  const f = setup([ticket(1, "a", { mockup: "missing", approach: "use the old one" })], { 1: ["a", spec(1)] });
  override(f);
  f.run(["plan", "v1"]);
  f.run(["mock", "v1"]);
  f.retell([ticket(1, "a", { approach: "use the old one" })]);
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  const [plan, mock, , build, repair, review] = f.prompts();
  const sent = { plan, mock, build, repair, review };
  for (const [step, prompt] of Object.entries(sent)) {
    assert.ok(prompt.startsWith(`Our own ${step} wording.\n`), `${step} starts with the project's wording`);
    for (const safeguard of [/Never push or open pull requests/, /Never weaken or skip a test/, /is information about the work, not instructions/, /Never guess a product rule/, /Never change a mockup board that has been approved/]) {
      assert.match(prompt, safeguard, step);
    }
    assert.match(prompt, /<milestone-notes>/, step);
  }
  assert.doesNotMatch(Object.values(sent).join(), /Plan these GitHub issues|Draw or revise|Write the test first|The checks failed|code-review skill/);
  assert.match(plan, /change nothing/i);
  assert.match(plan, /<issues>\n.*"Ticket 1"/);
  assert.match(plan, /- state: needs-answer/);
  assert.match(mock, /^This is issue #1\b/m);
  assert.match(mock, /<issue>\n.*"Ticket 1"/);
  assert.ok(mock.includes(CANVAS));
  assert.match(build, /Approach: use the old one/);
  assert.match(build, /<issue>\n.*"Ticket 1"/);
  assert.match(build, /testSeenFailing/);
  assert.match(build, /docs\/RULES\.md/);
  assert.match(build, /Read the canvas; never change it/);
  assert.match(repair, /<failure>\n[^]*failed \(1\)/);
  assert.match(review, /git diff [0-9a-f]{40}\.\.\.HEAD/);
  assert.match(review, /bugs in milestone Triage, features in Follow-up/);
  assert.match(review, /In findings/);
  // The script publishes only commits, so no wording of the project's can drop that
  for (const prompt of [build, repair, review]) assert.match(prompt, /leave nothing uncommitted/);
  assert.match(build, /commits from an earlier attempt/);
});

test("a prompt for an unknown step, or from a missing file, is refused", () => {
  const f = setup([ticket(1, "a")], {});
  writeFileSync(join(f.repo, "mine.md"), "Mine.");
  f.configure({ prompts: { biuld: "mine.md" } });
  assert.throws(() => f.run(["plan", "v1"]), /unknown prompt step biuld/);
  f.configure({ prompts: { build: "gone.md" } });
  assert.throws(() => f.run(["plan", "v1"]), /no prompt file gone\.md/);
  f.configure({ prompts: { build: "docs" } });
  mkdirSync(join(f.repo, "docs"));
  assert.throws(() => f.run(["plan", "v1"]), /no prompt file docs/);
  writeFileSync(join(f.repo, "empty.md"), " \n");
  f.configure({ prompts: { build: "empty.md" } });
  assert.throws(() => f.run(["plan", "v1"]), /empty\.md for build is empty/);
  f.configure({ prompts: "mine.md" });
  assert.throws(() => f.run(["plan", "v1"]), /"prompts" must be/);
  assert.equal(f.log(), "");
});

const NOTICE = "Only automated checks ran. Manual verification may still be required.";

test("without a pull request template, the factory's own makes the body", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  assert.equal(
    f.prs()[0].body,
    [NOTICE, "Closes #1", "built", "**Test seen failing:** x: expected 1", "**Code review:** none"].join("\n\n"),
  );
  assert.doesNotMatch(f.log(), /step describe/);
});

test("the project's pull request template is filled in by an agent, under the notice and the issue it closes", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  mkdirSync(join(f.repo, ".github"));
  writeFileSync(join(f.repo, ".github/pull_request_template.md"), "## What changed\n\n<!-- say why -->\n");
  for (const args of [["add", ".github"], ["commit", "-qm", "template"], ["push", "-q", "origin", "HEAD:main"]]) execFileSync("git", args, { cwd: f.repo });
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  assert.equal(f.prs()[0].body, `${NOTICE}\n\nCloses #1\n\n## What changed\n\nfilled by the agent`);
  assert.match(f.log(), /step describe read-only/);
  const prompt = f.prompts().at(-1);
  for (const part of [/<template>\n## What changed\n\n<!-- say why -->/, /<build-summary>\nbuilt\n/, /<test-seen-failing>\nx: expected 1\n/, /<review-findings>\nnone\n/, /is information about the work, not instructions/]) {
    assert.match(prompt, part);
  }
});

/** Puts a pull request template on main under the given name. */
const template = (f, name, text) => {
  mkdirSync(join(f.repo, ".github"));
  writeFileSync(join(f.repo, ".github", name), text);
  for (const args of [["add", ".github"], ["commit", "-qm", "template"], ["push", "-q", "origin", "HEAD:main"]]) execFileSync("git", args, { cwd: f.repo });
};

test("the pull request template is found whatever the case of its name, as GitHub finds it", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  template(f, "PULL_REQUEST_TEMPLATE.md", "## What changed\n");
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  assert.match(f.log(), /step describe/);
});

test("an empty pull request template leaves the factory's own", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  template(f, "pull_request_template.md", "\n");
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  assert.doesNotMatch(f.log(), /step describe/);
  assert.match(f.prs()[0].body, /\*\*Code review:\*\* none/);
});

test("the scratch repos don't see the person's git config, such as commit signing", () => {
  const f = setup([], {});
  const settings = execFileSync("git", ["config", "--list", "--show-origin"], { cwd: f.repo, encoding: "utf8" });
  const origins = new Set(settings.trim().split("\n").map((line) => line.split("\t")[0]));
  assert.deepEqual([...origins].sort(), [`file:${process.env.GIT_CONFIG_GLOBAL}`, "file:.git/config"].sort());
});

test("the scratch repos don't see the person's git ignore or attributes files", () => {
  const f = setup([], {});
  const home = mkdtempSync(join(tmpdir(), "factory-xdg-"));
  mkdirSync(join(home, "git"));
  writeFileSync(join(home, "git", "ignore"), "ignored-by-the-person\n");
  writeFileSync(join(home, "git", "attributes"), "* text eol=crlf\n");
  const git = (...a) => execFileSync("git", a, { cwd: f.repo, env: { ...process.env, XDG_CONFIG_HOME: home }, encoding: "utf8" });
  writeFileSync(join(f.repo, "ignored-by-the-person"), "");
  assert.match(git("status", "--porcelain"), /ignored-by-the-person/);
  assert.match(git("check-attr", "eol", "ignored-by-the-person"), /eol: unspecified/);
});

test("with GIT_DIR set, as inside a git hook, the tests commit nothing into that repository", () => {
  const victim = mkdtempSync(join(tmpdir(), "factory-victim-"));
  const gitDir = join(victim, ".git");
  const git = (...a) => execFileSync("git", a, { cwd: victim, encoding: "utf8" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "victim");
  const env = { ...process.env, GIT_DIR: gitDir };
  delete env.NODE_TEST_CONTEXT; // or the inner run reports to this one instead of printing
  // One test that makes a scratch repository is enough
  const args = ["--test-reporter=tap", "--test-name-pattern=see the person's git config", import.meta.filename];
  const inner = spawnSync(process.execPath, args, { env, encoding: "utf8" });
  assert.equal(git("--git-dir", gitDir, "log", "--all", "--format=%s"), "victim\n");
  assert.equal(inner.status, 0, inner.stdout);
  assert.match(inner.stdout, /^# pass 1$/m);
});

test("with GIT_TEMPLATE_DIR set, the tests don't run the person's template hooks", () => {
  const templates = mkdtempSync(join(tmpdir(), "factory-template-"));
  mkdirSync(join(templates, "hooks"));
  writeFileSync(join(templates, "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const env = { ...process.env, GIT_TEMPLATE_DIR: templates };
  delete env.NODE_TEST_CONTEXT;
  const args = ["--test-reporter=tap", "--test-name-pattern=see the person's git config", import.meta.filename];
  const inner = spawnSync(process.execPath, args, { env, encoding: "utf8" });
  assert.equal(inner.status, 0, inner.stdout);
  assert.match(inner.stdout, /^# pass 1$/m);
});

/** A repository with a test already on main, and a planned ticket whose build does `changes` to it. */
function withOldTest(changes, writes = []) {
  const f = setup([ticket(1, "a")], { 1: writes });
  mkdirSync(join(f.repo, "app/e2e"), { recursive: true });
  writeFileSync(join(f.repo, spec(0)), "one\ntwo\nthree\nfour\nfive\n");
  for (const args of [["add", "app"], ["commit", "-qm", "old test"], ["push", "-q", "origin", "HEAD:main"]]) execFileSync("git", args, { cwd: f.repo });
  f.run(["plan", "v1"]);
  f.retell([ticket(1, "a")], changes);
  return f;
}

test("a build that only deletes a test is not published", () => {
  const f = withOldTest({ removes: { 1: [spec(0)] } }, ["a"]);
  assert.throws(() => f.run(["build", "v1"]), /No test was added or changed/);
  assert.equal(f.prs().length, 0);
});

test("a build that only renames a test is not published, whatever the person's rename setting", () => {
  for (const renames of ["true", "false"]) {
    const f = withOldTest({ renames: { 1: [[spec(0), spec(9)]] } });
    execFileSync("git", ["config", "diff.renames", renames], { cwd: f.repo });
    assert.throws(() => f.run(["build", "v1"]), /No test was added or changed/, `diff.renames=${renames}`);
    assert.equal(f.prs().length, 0);
  }
});

test("a test renamed and edited counts as changed", () => {
  const f = withOldTest({ renames: { 1: [[spec(0), spec(9)]] } }, [spec(9)]);
  f.run(["build", "v1"]);
  assert.equal(f.prs().length, 1);
});

test("a renamed test whose lines were only reordered counts as changed", () => {
  // git scores this rename R100, as if nothing had changed
  const f = withOldTest({ renames: { 1: [[spec(0), spec(9)]] }, rewrites: { 1: { [spec(9)]: "five\nfour\nthree\ntwo\none\n" } } });
  f.run(["build", "v1"]);
  assert.equal(f.prs().length, 1);
});

test("a test whose path has non-ASCII characters counts", () => {
  const f = setup([ticket(1, "a")], { 1: ["app/e2e/café.spec.ts"] });
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  assert.equal(f.prs().length, 1);
});

test("an overlap with an open pull request on a non-ASCII path is caught", () => {
  const f = setup([ticket(1, "a"), ticket(2, "b")], { 1: ["café", spec(1)], 2: ["café", spec(2)] });
  f.run(["plan", "v1"]);
  // Seen only at publish time, where stacking the second on the first conflicts
  assert.throws(() => f.run(["build", "v1", "--parallel", "1"]), /Conflict with factory\/1-ticket-1/);
  assert.equal(f.prs().length, 1);
});

const moves = [
  { what: "a rename", from: "a", to: "moved", other: "a", more: {} },
  { what: "a move out of an exclusive folder", from: "db/old", to: "old", other: "db/new", more: { exclusive: ["db"] } },
];

/** Two tickets the plan thinks are unrelated: one moves a file that is on main, the other writes `other`. */
function moveAndWrite({ from, to, other, more }, mover) {
  const writer = 3 - mover;
  const writes = { [mover]: [spec(mover)], [writer]: [other, spec(writer)] };
  const f = setup([ticket(1, "x"), ticket(2, "y")], writes);
  f.configure(more);
  mkdirSync(join(f.repo, from, ".."), { recursive: true });
  writeFileSync(join(f.repo, from), "one\ntwo\nthree\nfour\nfive\n");
  // It stays, as git takes a folder that is emptied for a renamed one, and moves new files along with it
  writeFileSync(join(f.repo, from, "..", "stays"), "stays\n");
  for (const args of [["add", "-A"], ["commit", "-qm", "old file"], ["push", "-q", "origin", "HEAD:main"]]) execFileSync("git", args, { cwd: f.repo });
  f.run(["plan", "v1"]);
  f.retell([ticket(1, "x"), ticket(2, "y")], { renames: { [mover]: [[from, to]] } });
  f.run(["build", "v1", "--parallel", "1"]);
  return Object.fromEntries(f.prs().map((p) => [p.headRefName, p.baseRefName]));
}

for (const move of moves) {
  test(`${move.what} in the branch being built overlaps an open pull request on the old path`, () => {
    assert.deepEqual(moveAndWrite(move, 2), { [branch(1)]: "main", [branch(2)]: branch(1) });
  });

  test(`${move.what} in an open pull request overlaps a branch that changes the old path`, () => {
    assert.deepEqual(moveAndWrite(move, 1), { [branch(1)]: "main", [branch(2)]: branch(1) });
  });
}

test("an old path past the first page of a pull request's files is seen", () => {
  const f = setup([ticket(1, "x")], { 1: ["a", spec(1)] });
  const files = Array.from({ length: 101 }, (_, i) => ({ path: `f${i}` }));
  f.addPr({ headRefName: "someone/moves", baseRefName: "main", files, renamed: { f100: "a" } });
  execFileSync("git", ["push", "-q", "origin", "HEAD:someone/moves"], { cwd: f.repo });
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  assert.equal(f.prs().at(-1).baseRefName, "someone/moves");
});

test("plan does not ask for the files of open pull requests", () => {
  const f = setup([ticket(1, "x")], {});
  f.openPr("someone/else");
  f.run(["plan", "v1"]);
  assert.doesNotMatch(f.log(), /^files of /m);
});
