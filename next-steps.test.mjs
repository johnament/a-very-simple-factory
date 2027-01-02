import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { ticket, CANVAS, spec, setup, branch, loose, next, backlog, planned } from "./test/helpers.mjs";

const APPROVE = "approve each board with a comment on the canvas or comment on its issue that its boards are approved";

test("after plan, each next step that applies is printed with its tickets", () => {
  const f = setup(
    [
      ticket(1, "a"),
      ticket(2, "b", { state: "needs-answer", question: "Which?" }),
      ticket(3, "c", { state: "needs-answer", question: "Why?" }),
      ticket(4, "d", { state: "needs-mockup", mockup: "missing" }),
      ticket(5, "e", { state: "needs-mockup", mockup: "missing", mockupWaits: "the layout is undecided" }),
      ticket(6, "f", { dependsOn: [2] }),
      ticket(7, "g", { dependsOn: [1] }),
    ],
    {},
  );
  assert.deepEqual(next(f.run(["plan", "v1"])), [
    "Answer on #2, #3, then run: factory plan v1",
    `Mockups needed for #4: run factory mock v1, ${APPROVE}, then run factory plan v1`,
    "#5 waits for its mockup: the layout is undecided",
    "Ready: #1. Run: factory build v1",
  ]);
});

test("without a canvas link, the next step for a mockup says to add one first", () => {
  const f = setup([], {});
  f.retell([ticket(1, "a", { state: "needs-mockup", mockup: "missing" })], { description: "" });
  assert.deepEqual(next(f.run(["plan", "v1"])), [
    `Mockups needed for #1: add the canvas link to the description of milestone v1, then run factory mock v1, ${APPROVE}, then run factory plan v1`,
  ]);
});

test("build isn't suggested for a finished ticket or one with a pull request, and a finished dependency doesn't hold one back", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  assert.deepEqual(next(f.run(["plan", "v1"])), []);
  f.retell([ticket(1, "a"), ticket(2, "b"), ticket(3, "c", { dependsOn: [1] })]);
  f.openPr("factory/2-an-older-title");
  assert.deepEqual(next(f.run(["plan", "v1"])), ["Ready: #3. Run: factory build v1"]);
});

test("without a milestone, the next steps use factory build, and a mockup needs a milestone first", () => {
  const all = [
    ticket(1, "a"),
    ticket(2, "b", { state: "needs-answer", question: "Which?" }),
    ticket(3, "c", { state: "needs-mockup", mockup: "missing" }),
  ];
  const f = backlog(all, [loose(1), loose(2), loose(3)]);
  assert.deepEqual(next(f.run(["plan"])), [
    "Answer on #2, then run: factory plan",
    `Mockups needed for #3: put it in a milestone whose description has the canvas link, then run factory plan <milestone> and factory mock <milestone>, ${APPROVE}, then run factory plan <milestone>`,
    "Ready: #1. Run: factory build",
  ]);
});

test("a backlog ticket given a milestone is planned again under it, or by its number", () => {
  const all = [
    ticket(1, "a", { milestone: "v1", state: "needs-answer", question: "Which?" }),
    ticket(2, "b", { milestone: "v1", state: "needs-mockup", mockup: "missing" }),
  ];
  const f = backlog(all, [loose(1), loose(2)]);
  assert.deepEqual(next(f.run(["plan"])), [
    "Answer on #1, then run: factory plan v1 (or factory plan --issue 1)",
    `Mockups needed for #2: run factory plan v1, then factory mock v1, ${APPROVE}, then run factory plan v1`,
  ]);
});

test("without a milestone, a ticket this run didn't look at is planned again by its number", () => {
  const f = backlog([ticket(1, "a")], [loose(1)]);
  f.run(["plan"]);
  // Asked while building, say: build skips it until it is planned again
  f.tell([ticket(2, "b")], [loose(1, { labels: ["needs-answer"] }), loose(2)]);
  assert.deepEqual(next(f.run(["plan", "--unplanned"])), ["Answer on #1, then run: factory plan --issue 1", "Ready: #2. Run: factory build"]);
});

test("a milestone with a space in its title is quoted in the commands", () => {
  const f = setup([], {});
  f.retell([ticket(1, "a")], { milestones: [{ title: "Next up", description: "", state: "open" }], issues: [{ number: 1, milestone: "Next up" }] });
  assert.deepEqual(next(f.run(["plan", "next up"])), ["Ready: #1. Run: factory build 'Next up'"]);
});

for (const [title, asTyped, quoted] of [
  ["Next up", "next up", "'next up'"],
  ["Ann's", "Ann's", "'Ann'\\''s'"],
]) {
  test(`build quotes the milestone ${title} in the commands it suggests`, () => {
    const f = setup([], {});
    const more = { milestones: [{ title, description: "", state: "open" }] };
    const retell = (issue) => f.retell([ticket(1, "a")], { ...more, issues: [{ number: 1, milestone: title, ...issue }] });
    retell();
    assert.throws(() => f.run(["build", asTyped]), (e) => e.message.includes(`No plan yet. Run: factory.mjs plan ${quoted}\n`));
    f.run(["plan", asTyped]);
    retell({ body: "Edited" });
    assert.equal(
      f.run(["build", asTyped, "--dry-run"]),
      `#1 skipped: its title or body changed since it was planned; read the edit, then run: factory.mjs plan ${quoted}\n`,
    );
    // A plan with no record of the text suggests the same command
    f.editData(1, (d) => delete d.hash);
    assert.equal(f.run(["build", asTyped, "--dry-run"]), `#1 skipped: the plan has no record of its text; run: factory.mjs plan ${quoted}\n`);
  });
}

test("a carried ticket whose text was edited is to be planned again, not built", () => {
  const f = backlog([ticket(1, "a")], [loose(1)]);
  f.run(["plan"]);
  f.tell([ticket(2, "b")], [loose(1, { body: "Edited" }), loose(2)]);
  assert.deepEqual(next(f.run(["plan", "--unplanned"])), [
    "#1: its title or body changed since it was planned; read the edit, then run: factory plan --issue 1",
    "Ready: #2. Run: factory build",
  ]);
});

test("with two canvas links, the next step for a mockup says to leave one", () => {
  const two = { description: `${CANVAS} and https://claude.ai/artifact/Other456` };
  const f = backlog([ticket(1, "a", { milestone: "v1", state: "needs-mockup", mockup: "missing" })], [loose(1)], {}, two);
  assert.deepEqual(next(f.run(["plan"])), [
    `Mockups needed for #1: leave only one canvas link in the description of milestone v1, then run factory plan v1, then factory mock v1, ${APPROVE}, then run factory plan v1`,
  ]);
});

test("with GIT_DIR set, build commits on the ticket's branch and leaves the checkout alone, and keeps config given in the environment", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  const git = (...a) => execFileSync("git", a, { cwd: f.repo, encoding: "utf8" });
  const main = git("rev-parse", "main");
  f.run(["build", "v1"], {
    GIT_DIR: join(f.repo, ".git"),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "counted",
    GIT_CONFIG_PARAMETERS: "'user.email'='parameters@example.test'",
  });
  assert.equal(git("rev-parse", "main"), main);
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(git("log", "--format=%s %an %ae", `main..${branch(1)}`), "build 1 counted parameters@example.test\n");
});
