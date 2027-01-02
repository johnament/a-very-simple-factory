import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ticket, spec, setup, branch, asking, worktree } from "./test/helpers.mjs";

// As GitHub does, whatever order the calls land in
test("the fake gh keeps every comment when calls overlap", async () => {
  const f = setup([ticket(1, "a"), ticket(2, "b")], {});
  const calls = Array.from({ length: 40 }, (_, i) => f.gh(["issue", "comment", String(1 + (i % 2)), "--body", `c${i}`]));
  await Promise.all(calls);
  assert.equal(f.issue(1).comments.length + f.issue(2).comments.length, 40);
});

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
  assert.throws(() => f.run(["build", "v1"]), (error) => /repo-factory\/1 already exists/.test(error.stderr) && !error.stderr.includes("undefined"));
  assert.equal(f.prs().length, 0);
});

test("an open question is posted on the issue once, and the issue is labelled", () => {
  const f = setup([asking("Which colour?")], {});
  f.run(["plan", "v1"]);
  f.run(["plan", "v1"]);
  assert.equal(f.asked(1).length, 1);
  assert.match(f.asked(1)[0].body, /Which colour\?/);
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
  assert.equal(f.asked(1).length, 2);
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

test("a built ticket loses the ready label, and plan leaves it off even once its pull request is closed", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  assert.deepEqual(f.issue(1).labels, []);
  f.run(["plan", "v1"]);
  assert.deepEqual(f.issue(1).labels, []);
  f.closePrs();
  f.run(["plan", "v1"]);
  assert.deepEqual(f.issue(1).labels, []);

  // build says why it skips it, and what to remove to have it built again
  for (const args of [["build", "v1", "--dry-run"], ["build", "v1"]]) {
    const out = f.run(args);
    assert.match(out, /#1 skipped: already built\. To build it again, delete the factory's plan comment on the issue, its worktree \S+repo-factory\/1, and its branch factory\/1-ticket-1, both local and on origin, then run: factory\.mjs plan v1\n/);
  }
  assert.equal(f.prs().length, 0);

  // Once the person has done that, it is waiting to be built again
  const git = (...a) => execFileSync("git", a, { cwd: f.repo, stdio: "pipe" });
  f.dropPlan(1);
  git("worktree", "remove", join(f.repo, "../repo-factory/1"));
  git("branch", "-D", branch(1));
  git("push", "-q", "origin", "--delete", branch(1));
  f.run(["plan", "v1"]);
  assert.deepEqual(f.issue(1).labels, ["ready-to-build"]);
  assert.match(f.run(["build", "v1"]), /#1 done/);
  assert.equal(f.prs().length, 1);
});

test("build doesn't say how to rebuild a finished ticket whose issue is closed", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  f.closePrs();
  f.retell([ticket(1, "a")], { issues: [{ number: 1, state: "CLOSED" }] });
  assert.doesNotMatch(f.run(["build", "v1"]), /#1 /);
  assert.equal(f.prs().length, 0);
});

// As when a stacked pull request is merged into its parent: no pull request is open, the issue still is
test("plan takes a stale ready label off a finished ticket", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  f.deleteLabel("ready-to-build");
  f.run(["build", "v1"]);
  assert.deepEqual(f.issue(1).labels, ["ready-to-build"]);
  f.closePrs();
  assert.match(f.run(["plan", "v1", "--dry-run"]), /Would label #1: -ready-to-build/);
  f.run(["plan", "v1"]);
  assert.deepEqual(f.issue(1).labels, []);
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
