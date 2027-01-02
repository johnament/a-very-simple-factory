import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ticket, spec, setup, branch, failure, steps, progress, worktree, inTree, inRepo, onOrigin, planned, unopened, plans, planBody } from "./test/helpers.mjs";

test("plan posts one comment on each issue and updates it in place, and keeps nothing in .factory", () => {
  const f = setup([ticket(1, "a", { approach: "the first way" }), ticket(2, "b", { dependsOn: [1] })], {});
  f.run(["plan", "v1"]);
  assert.equal(plans(f, 1).length, 1);
  assert.match(planBody(f, 1), /^State: ready$/m);
  assert.match(planBody(f, 1), /the first way/);
  assert.match(planBody(f, 2), /^Depends on: #1$/m);
  assert.match(planBody(f, 2), /^- `b`$/m);
  const { url } = plans(f, 1)[0];
  f.retell([ticket(1, "a", { approach: "the second way" }), ticket(2, "b", { dependsOn: [1] })]);
  f.run(["plan", "v1"]);
  assert.equal(plans(f, 1).length, 1);
  assert.equal(plans(f, 1)[0].url, url);
  assert.match(planBody(f, 1), /the second way/);
  assert.ok(!existsSync(join(f.repo, ".factory")));
});

test("the planner gets the current plan to revise, not as a reply, and posting it asks nothing", () => {
  const f = setup([ticket(1, "a", { approach: "THE APPROACH" })], {});
  f.run(["plan", "v1"]);
  f.editPlan(1, "THE APPROACH", "EDITED BY HAND");
  f.run(["plan", "v1"]);
  const prompt = f.prompt();
  assert.deepEqual(JSON.parse(prompt.match(/<issues>\n(.*)\n<\/issues>/)[1])[0].comments, []);
  assert.match(prompt.match(/<current-plans>\n(.*)\n<\/current-plans>/)[1], /EDITED BY HAND/);
  assert.equal(f.issue(1).comments.length, 1);
});

test("build uses the comment as a person edited it", () => {
  const f = setup([ticket(1, "a", { approach: "THE APPROACH" }), ticket(2, "b")], { 1: ["a", spec(1)], 2: ["b", spec(2)] });
  f.run(["plan", "v1"]);
  // As GitHub's editor saves it
  f.editPlan(1, "THE APPROACH", "EDITED BY HAND");
  f.editPlan(1, /\n/g, "\r\n");
  f.editPlan(2, "State: ready", "State: needs-answer (hold this)");
  const out = f.run(["build", "v1"]);
  assert.match(out, /#2 skipped: hold this/);
  assert.match(f.prompts().find((p) => p.startsWith("Build issue #1")), /Approach: EDITED BY HAND\n/);
});

test("a comment that can't be read skips its ticket and says why", () => {
  for (const [from, to, why] of [
    ["State: ready", "State: soon", /State/],
    ["Depends on: -", "Depends on: the other one", /Depends on/],
    ["<!-- ticket-factory:progress -->", "", /progress/],
    [/<!-- ticket-factory:data[^]*$/, "", /data/],
  ]) {
    const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
    f.run(["plan", "v1"]);
    f.editPlan(1, from, to);
    const out = f.run(["build", "v1"]);
    assert.match(out, /#1 skipped: its plan comment can't be read/);
    assert.match(out, why);
    assert.equal(f.prs().length, 0);
  }
});

test("an unapproved mockup is not built, whatever the comment is edited to say", () => {
  const f = setup([ticket(1, "a", { mockup: "drawn" })], {});
  f.run(["plan", "v1"]);
  f.editPlan(1, /^State: .*$/m, "State: ready");
  assert.match(f.run(["build", "v1"]), /#1 skipped: mockup drawn/);
});

test("a plan comment is read only when the running account posted it", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  const copy = planBody(f, 1);
  f.dropPlan(1);
  f.reply(1, copy, "NONE");
  assert.throws(() => f.run(["build", "v1"]), /No plan yet/);
});

test("the comment records building, failed with a bounded reason, and done with the branch and base", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.configure({ checks: [["sh", "-c", "echo SECRET-OUTPUT; exit 1"]] });
  f.run(["plan", "v1"]);
  assert.throws(() => f.run(["build", "v1"]), /SECRET-OUTPUT/);
  assert.match(planBody(f, 1), /\*\*Progress:\*\* failed/);
  assert.doesNotMatch(planBody(f, 1), /SECRET-OUTPUT|repo-factory/);
  // A plan run keeps it
  f.run(["plan", "v1"]);
  assert.match(planBody(f, 1), /\*\*Progress:\*\* failed/);
  f.configure();
  f.run(["build", "v1"]);
  assert.match(planBody(f, 1), /\*\*Progress:\*\* done\nBranch: `factory\/1-ticket-1`\nBase: `main` at `[0-9a-f]{40}`/);
});

test("a long record is cut to fit in a comment", () => {
  const f = setup([ticket(1, "a", { approach: "x".repeat(80000) })], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  assert.match(f.run(["build", "v1"]), /#1 done/);
  assert.ok(planBody(f, 1).length <= 65536);
});

test("on another machine a ticket continues from its pushed branch", () => {
  const f = unopened();
  const pushed = onOrigin(f);
  // As on a machine that has neither the worktree nor the branch
  inRepo(f, "worktree", "remove", "--force", worktree(f));
  inRepo(f, "branch", "-D", branch(1));
  f.run(["build", "v1"]);
  assert.deepEqual(steps(f), ["build", "review"]);
  assert.equal(onOrigin(f), pushed);
  assert.equal(f.prs().length, 1);
});

test("on another machine, steps done on work that was never pushed are not counted", () => {
  const f = unopened();
  inTree(f, "commit", "-q", "--allow-empty", "-m", "never pushed");
  // As recorded of a later build there that stopped before its push
  f.editData(1, (d) => Object.assign(d.progress, { step: "checked", head: inTree(f, "rev-parse", "HEAD") }));
  inRepo(f, "worktree", "remove", "--force", worktree(f));
  inRepo(f, "branch", "-D", branch(1));
  f.run(["build", "v1"]);
  assert.deepEqual(steps(f), ["build", "review", "build", "review"]);
  assert.equal(f.prs().length, 1);
});

test("an approach a person edited stays part of what was built once a plan has written over it", () => {
  const edit = (f) => f.editPlan(1, "Approach:\na", "Approach:\nBY HAND");
  const replan = (f) => {
    f.retell([ticket(1, "a", { approach: "BY HAND" })]);
    f.run(["plan", "v1"]);
    f.run(["build", "v1"]);
  };
  // Edited after the build, which a plan then keeps: built again
  const after = unopened();
  edit(after);
  replan(after);
  assert.deepEqual(steps(after), ["build", "review", "build", "review"]);
  // Edited before it: the plan changes nothing that was built
  const before = planned();
  edit(before);
  assert.throws(() => before.run(["build", "v1"], { FAKE_NO_PR: "1" }), /502/);
  replan(before);
  assert.deepEqual(steps(before), ["build", "review"]);
});

test("a plan comment edited while the planner ran is left as edited", () => {
  const f = setup([ticket(1, "a", { approach: "THE APPROACH" }), ticket(2, "b")], {});
  f.run(["plan", "v1"]);
  f.retell([ticket(1, "a", { approach: "REVISED" }), ticket(2, "b", { approach: "REVISED" })], { meanwhile: [[1, "THE APPROACH", "EDITED MEANWHILE"]] });
  const out = f.run(["plan", "v1"]);
  assert.match(out, /#1: its plan comment was edited while planning/);
  assert.match(planBody(f, 1), /EDITED MEANWHILE/);
  assert.match(planBody(f, 2), /REVISED/);
  assert.doesNotMatch(out, /Ready: #1/);
});

test("mock reads the other issues again for each ticket it draws", () => {
  const f = setup([ticket(1, "a", { mockup: "missing" }), ticket(2, "b", { mockup: "missing" })], {});
  f.retell([ticket(1, "a", { mockup: "missing" }), ticket(2, "b", { mockup: "missing" })], { issues: [{ number: 1 }, { number: 2 }, { number: 9 }] });
  f.run(["plan", "v1"]);
  f.retell([], { issues: [{ number: 1 }, { number: 2 }, { number: 9 }], approvesWhileDrawing: 9 });
  f.run(["mock", "v1"]);
  assert.match(f.prompt(), /APPROVED WHILE DRAWING/);
});

test("a dry run of plan writes no comment", () => {
  const f = setup([ticket(1, "a")], {});
  assert.match(f.run(["plan", "v1", "--dry-run"]), /Would write the plan on #1/);
  assert.deepEqual(f.issue(1).comments, []);
});

test("the next plan carries finished records and approvals into the comments, once", () => {
  const f = setup([ticket(1, "a"), ticket(2, "b")], { 1: ["a", spec(1)], 2: ["b", spec(2)] });
  mkdirSync(join(f.repo, ".factory/old"), { recursive: true });
  writeFileSync(join(f.repo, ".factory/old/state.json"), JSON.stringify({ 1: { status: "done", branch: branch(1), at: 1 } }));
  writeFileSync(join(f.repo, ".factory/approvals.json"), JSON.stringify([{ issue: 2, approval: "OLD QUOTE" }]));
  f.run(["plan", "v1", "--dry-run"]);
  assert.deepEqual(f.issue(1).comments, []);
  f.run(["plan", "v1"]);
  assert.match(planBody(f, 1), /\*\*Progress:\*\* done/);
  assert.match(planBody(f, 2), /OLD QUOTE/);
  assert.match(f.run(["build", "v1"]), /#1 skipped: already built\. To build it again, delete the factory's plan comment/);
  // Once the person has done that, the old record doesn't bring it back
  f.dropPlan(1);
  f.run(["plan", "v1"]);
  assert.doesNotMatch(planBody(f, 1), /\*\*Progress:\*\* done/);
});

test("a plan comment past the first 100 comments of an issue is still found", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  for (let i = 0; i < 100; i++) f.reply(1, `chat ${i}`);
  f.run(["plan", "v1"]);
  f.run(["plan", "v1"]);
  assert.equal(plans(f, 1).length, 1);
  assert.match(f.run(["build", "v1"]), /#1 done/);
});

test("a ticket started over in a new worktree isn't told of an earlier worktree's failure", () => {
  const f = planned();
  f.configure({ checks: [["false"]] });
  assert.throws(() => f.run(["build", "v1"]));
  f.configure();
  inRepo(f, "worktree", "remove", "--force", worktree(f));
  inRepo(f, "branch", "-D", branch(1));
  f.run(["build", "v1"]);
  assert.doesNotMatch(f.prompts().at(-2), /last-failure/);
});

test("why an agent stopped is not copied onto the issue", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.retell([ticket(1, "a")], { buildFails: "SECRET-WORDS" });
  f.run(["plan", "v1"]);
  assert.throws(() => f.run(["build", "v1"]), /SECRET-WORDS/);
  assert.match(planBody(f, 1), /\*\*Progress:\*\* failed/);
  assert.doesNotMatch(planBody(f, 1), /SECRET-WORDS/);
});
