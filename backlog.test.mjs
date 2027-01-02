import assert from "node:assert/strict";
import { test } from "node:test";
import { ticket, CANVAS, spec, branch, loose, backlog, tickets, planned } from "./test/helpers.mjs";

test("without a milestone, plan takes your own open issues that have none", () => {
  const f = backlog(tickets(1, 2, 3, 4), [loose(1), loose(2, { author: "someone" }), { number: 3, milestone: "v1" }, loose(4, { state: "CLOSED" })]);
  f.run(["plan"]);
  assert.deepEqual(f.given(), [1]);
  // A ticket the planner was not given is not taken from it
  assert.deepEqual(f.planned(), [1]);
});

test("a backlog ticket is put in the milestone the planner matched, and the others are named", () => {
  const two = [ticket(1, "a", { milestone: "v1" }), ticket(2, "b", { milestone: "" }), ticket(3, "c", { milestone: "made up" })];
  const f = backlog(two, [loose(1), loose(2), loose(3)], {}, { milestones: [{ title: "old", description: "Finished", state: "closed" }] });
  const dry = f.run(["plan", "--dry-run"]);
  assert.match(dry, /Would assign #1 to milestone v1/);
  assert.equal(f.issue(1).milestone, undefined);
  assert.match(f.prompt(), /<milestones>\n.*"v1".*Mockups/);
  assert.doesNotMatch(f.prompt(), /Finished|milestone-notes/);
  const out = f.run(["plan"]);
  assert.match(out, /#1: assigned to milestone v1/);
  assert.equal(f.issue(1).milestone, "v1");
  assert.match(out, /#2: not put into a milestone; none is similar enough/);
  assert.match(out, /#3: not put into a milestone/);
  assert.equal(f.issue(3).milestone, undefined);
});

test("--issue plans one issue whoever opened it, and only an open issue", () => {
  const f = backlog(tickets(1, 2), [loose(1), loose(2, { author: "someone" }), loose(3, { state: "CLOSED" }), loose(4, { pull: true })]);
  f.run(["plan", "--issue", "2"]);
  assert.deepEqual(f.given(), [2]);
  assert.throws(() => f.run(["plan", "--issue", "3"]), /#3 is not an open issue/);
  assert.throws(() => f.run(["plan", "--issue", "4"]), /#4 is not an open issue/);
  assert.throws(() => f.run(["plan", "v1", "--issue", "1"]), /--issue can't be combined/);
  assert.throws(() => f.run(["plan", "--issue", "1", "--max", "1"]), /--issue can't be combined/);
});

test("--sort updated, --max and --label narrow your issues, and gh's order stays without them", () => {
  const issues = [
    loose(1, { updatedAt: "2026-02-01" }),
    loose(2, { updatedAt: "2026-04-01", labels: ["bug"] }),
    loose(3, { updatedAt: "2026-03-01", labels: ["bug"] }),
    loose(4, { updatedAt: "2026-05-01", labels: ["bug"], author: "someone" }),
  ];
  const f = backlog(tickets(1, 2, 3, 4), issues);
  f.run(["plan"]);
  assert.deepEqual(f.given(), [1, 2, 3]);
  f.run(["plan", "--sort", "updated", "--max", "2"]);
  assert.deepEqual(f.given(), [2, 3]);
  f.run(["plan", "--label", "bug"]);
  assert.deepEqual(f.given(), [2, 3]);
  assert.throws(() => f.run(["plan", "--sort", "created"]), /Usage/);
  assert.throws(() => f.run(["plan", "--max", "0"]), /Usage/);
});

test("--unplanned leaves out labelled issues, and keeps what was planned before", () => {
  const issues = [{ number: 1 }, { number: 2, labels: ["needs-answer"] }, { number: 3, labels: ["needs-mockup"] }];
  const f = backlog(tickets(1, 2, 3), issues);
  f.run(["plan", "v1"]);
  f.tell(tickets(1, 2, 3, 4), [...issues, { number: 4 }]);
  f.run(["plan", "v1", "--unplanned"]);
  assert.deepEqual(f.given(), [4]);
  // 2 and 3 lost their labels in the first run, which found them ready
  assert.deepEqual(f.planned("v1").sort(), [1, 2, 3, 4]);
  assert.match(f.run(["plan", "v1", "--unplanned"]), /No issues to plan/);
});

test("--unplanned leaves out finished tickets, which take none of the --max places", () => {
  const f = backlog(tickets(1), [{ number: 1 }], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  f.closePrs();
  assert.deepEqual(f.issue(1).labels, []);
  assert.match(f.run(["plan", "v1", "--unplanned", "--max", "1"]), /No issues to plan/);
  f.tell(tickets(2, 3, 4), [{ number: 1 }, { number: 2 }, { number: 3 }, { number: 4 }]);
  f.run(["plan", "v1", "--unplanned", "--max", "2"]);
  assert.deepEqual(f.given(), [2, 3]);
  // The finished ticket stays in the plan
  assert.deepEqual(f.planned("v1"), [1, 2, 3]);
  // Its record counts from any folder's state, and without --max too
  f.tell(tickets(1, 5), [loose(1), loose(5)]);
  f.run(["plan", "--unplanned"]);
  assert.deepEqual(f.given(), [5]);
});

test("--unplanned still lets a new ticket depend on one finished from another folder's plan", () => {
  const two = [ticket(1, "a", { milestone: "v1" }), ticket(2, "b", { dependsOn: [1] })];
  const f = backlog(two.slice(0, 1), [loose(1)], { 1: ["a", spec(1)], 2: ["b", spec(2)] });
  // Planned and built without a milestone, which the plan then gave it
  f.run(["plan"]);
  f.run(["build"]);
  f.tell(two.slice(1), [loose(1), { number: 2 }]);
  f.run(["plan", "v1", "--unplanned"]);
  assert.deepEqual(f.given(), [2]);
  assert.match(f.prompt(), /<planned-earlier>\n\[\{"number":1,/);
  assert.deepEqual(f.planned("v1"), [1, 2]);
  f.run(["build", "v1"]);
  assert.deepEqual(f.prs().map((p) => [p.headRefName, p.baseRefName]), [[branch(1), "main"], [branch(2), branch(1)]]);
});

for (const narrowed of [["--max", "1"], ["--label", "bug"]]) {
  test(`${narrowed[0]} still lets a new ticket depend on one finished from another folder's plan`, () => {
    const two = [ticket(1, "a", { milestone: "v1" }), ticket(2, "b", { dependsOn: [1] })];
    const f = backlog(two.slice(0, 1), [loose(1)], { 1: ["a", spec(1)], 2: ["b", spec(2)] });
    f.run(["plan"]);
    f.run(["build"]);
    // #1 comes second and has no label, so the run doesn't take it
    f.tell(two.slice(1), [{ number: 2, labels: ["bug"] }, loose(1, { milestone: "v1" })]);
    f.run(["plan", "v1", ...narrowed]);
    assert.deepEqual(f.given(), [2]);
    assert.match(f.prompt(), /<planned-earlier>\n\[\{"number":1,/);
    assert.deepEqual(f.planned("v1"), [1, 2]);
    f.run(["build", "v1"]);
    assert.deepEqual(f.prs().map((p) => [p.headRefName, p.baseRefName]), [[branch(1), "main"], [branch(2), branch(1)]]);
  });
}

test("build without a milestone builds what was planned, with each assigned milestone's notes", () => {
  const two = [ticket(1, "a", { milestone: "v1" }), ticket(2, "b", { milestone: "" })];
  const f = backlog(two, [loose(1), loose(2)], { 1: ["a", spec(1)], 2: ["b", spec(2)] });
  f.run(["plan"]);
  // The assigned ticket is no longer in the backlog, but a second run must not lose it
  f.run(["plan"]);
  assert.deepEqual(f.given(), [2]);
  f.run(["build", "--parallel", "1"]);
  assert.equal(f.prs().length, 2);
  const about = (start, n) => f.prompts().find((p) => p.startsWith(start) && p.includes(`#${n}`));
  assert.match(about("Build issue", 1), /<milestone-notes>\nMockups/);
  assert.ok(about("Build issue", 1).includes(`approved board on ${CANVAS}`));
  assert.doesNotMatch(about("Build issue", 2), /milestone-notes|approved board/);
  assert.match(about("Use the code-review", 1), /bugs in milestone Triage,/);
  assert.match(about("Use the code-review", 2), /bugs in milestone Triage,/);
});

test("build without a milestone skips a ticket since closed or waiting", () => {
  const all = [ticket(1, "a"), ticket(2, "b"), ticket(3, "c", { dependsOn: [2] })];
  const f = backlog(all, [loose(1), loose(2), loose(3)]);
  f.run(["plan"]);
  f.tell(all, [loose(1, { state: "CLOSED" }), loose(2, { labels: ["needs-answer"] }), loose(3)]);
  const out = f.run(["build"]);
  assert.match(out, /#1 skipped: closed/);
  assert.match(out, /#2 skipped: labelled needs-answer/);
  assert.match(out, /#3 skipped: waits for #2/);
  assert.equal(f.prs().length, 0);
});

test("a build started without a milestone is carried on under one, from the same worktree", () => {
  const f = backlog([ticket(1, "a", { milestone: "v1" })], [loose(1)], { 1: ["a", spec(1)] });
  f.run(["plan"]);
  f.configure({ checks: [["false"]] });
  assert.throws(() => f.run(["build"]));
  f.configure();
  f.tell([ticket(1, "a")], [{ number: 1 }]);
  f.run(["plan", "v1"]);
  assert.match(f.run(["build", "v1"]), /#1 done/);
  // And the backlog knows it is finished
  f.closePrs();
  f.run(["build"]);
  assert.equal(f.prs().length, 0);
});

test("mock needs a milestone, and only plan chooses issues", () => {
  const f = backlog(tickets(1), [loose(1)]);
  assert.throws(() => f.run(["mock"]), /Usage/);
  assert.throws(() => f.run(["build", "--issue", "1"]), /Usage/);
  assert.throws(() => f.run(["build", "v1", "--max", "1"]), /Usage/);
});

test("--issue on an issue in a milestone plans it with that milestone's notes and canvas", () => {
  const f = backlog(tickets(1), [{ number: 1 }]);
  f.run(["plan", "--issue", "1"]);
  assert.match(f.prompt(), /<milestone-notes>\nMockups/);
  assert.ok(f.prompt().includes(`comments of the mockup canvas ${CANVAS}`));
});

test("build without a milestone skips a ticket whose issue no longer exists", () => {
  const f = backlog(tickets(1, 2), [loose(1), loose(2)], { 2: ["b", spec(2)] });
  f.run(["plan"]);
  f.tell(tickets(1, 2), [loose(2)]);
  const out = f.run(["build"]);
  assert.doesNotMatch(out, /#1 /);
  assert.match(out, /#2 done/);
});

test("without a milestone, an outsider's edit is skipped until that issue is planned again", () => {
  const f = backlog(tickets(2), [loose(2, { author: "someone" })], { 2: ["f2", spec(2)] });
  f.run(["plan", "--issue", "2"]);
  // A plain plan doesn't see it, so it must not vet the edit
  f.tell(tickets(1), [loose(1), loose(2, { author: "someone", body: "Edited" })]);
  f.run(["plan"]);
  const out = f.run(["build", "--dry-run"]);
  assert.match(out, /#2 skipped: its title or body changed since it was planned; read the edit, then run: factory\.mjs plan --issue 2\n/);
  f.tell(tickets(2), [loose(2, { author: "someone", body: "Edited" })]);
  f.run(["plan", "--issue", "2"]);
  assert.match(f.run(["build"]), /#2 done/);
});

test("narrowing a milestone that doesn't exist is refused, not found empty", () => {
  const f = backlog(tickets(1), [{ number: 1 }]);
  assert.throws(() => f.run(["plan", "v2", "--sort", "updated"]), /No milestone titled v2/);
  f.run(["plan", "V1", "--sort", "updated"]);
  assert.deepEqual(f.given(), [1]);
  assert.throws(() => f.run(["plan", "typo", "--unplanned"]), /No milestone titled typo/);
  assert.throws(() => f.run(["plan", ""]), /Usage/);
});

test("a partial run can make a new ticket depend on one planned earlier", () => {
  const f = backlog(tickets(1), [loose(1)]);
  f.run(["plan"]);
  assert.doesNotMatch(f.prompt(), /<planned-earlier>/);
  f.tell([ticket(2, "b", { dependsOn: [1] })], [loose(1), loose(2)]);
  f.run(["plan", "--unplanned"]);
  assert.match(f.prompt(), /<planned-earlier>\n\[\{"number":1,"title":"Ticket 1"/);
  assert.deepEqual(f.planned(), [1, 2]);
});
