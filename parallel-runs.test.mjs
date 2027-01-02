import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ticket, spec, setup, branch, progress, tickets, planned, planBody } from "./test/helpers.mjs";

/** Two tickets on their own and one that depends on the first, with the first one's build agent held at work. */
const held = (more = {}) => {
  const tickets = [ticket(1, "a"), ticket(2, "b", { dependsOn: [1] }), ticket(3, "c")];
  const f = setup(tickets, { 1: ["a", spec(1)], 2: ["b", spec(2)], 3: ["c", spec(3)] });
  f.retell(tickets, { holds: [1], ...more });
  f.configure({ ports: { WEB_PORT: 5000 } });
  f.run(["plan", "v1"]);
  return f;
};

const portOf = (f, n) => [...f.log().matchAll(new RegExp(`^port #${n} (\\d+)$`, "gm"))].map((m) => Number(m[1]));

test("a second run leaves a ticket that is being built, and what depends on it, and builds the rest on other ports", async (t) => {
  const f = held();
  const first = f.start(t, ["build", "v1", "--parallel", "1"]);
  await f.atWork(1, first);
  const second = f.start(t, ["build", "v1"]);
  await second.finished();
  assert.match(second.out, /#1 skipped: already being built by another run \(process \d+/);
  assert.match(second.out, /#2 skipped: waits for #1/);
  assert.match(second.out, /#3 done/);
  assert.equal(progress(f, 1), "building");
  f.release(1);
  await first.finished();
  // Read again once claimed, so the first run knows the other built it
  assert.match(first.out, /#3 skipped: already built/);
  assert.deepEqual([1, 2, 3].map((n) => progress(f, n)), ["done", "done", "done"]);
  assert.equal(f.prs().length, 3);
  assert.equal(f.log().match(/step build/g).length, 3);
  assert.notEqual(portOf(f, 1)[0], portOf(f, 3)[0]);
});

test("a run builds a ticket another has worked on since it started from the issue as it is now", async (t) => {
  const tickets = [ticket(1, "a"), ticket(3, "c")];
  const f = setup(tickets, { 1: ["a", spec(1)], 3: ["c", spec(3)] });
  f.retell(tickets, { holds: [1] });
  f.run(["plan", "v1"]);
  const first = f.start(t, ["build", "v1", "--parallel", "1"]);
  await f.atWork(1, first);
  f.retell(tickets, { buildQuestion: "Which colour?" });
  assert.throws(() => f.run(["build", "v1"]), /#3: Needs your answer/);
  f.reply(3, "TEAM says blue");
  f.retell(tickets);
  f.release(1);
  await first.finished();
  const prompt = f.prompts().find((p) => /^Build issue #3\b/m.test(p) && p.includes("TEAM says blue"));
  assert.ok(prompt, "the build agent was not given what was said on the issue since the run started");
  assert.equal(progress(f, 3), "done");
});

test("a run skips a ticket edited since it was planned, if another has worked on it meanwhile", async (t) => {
  const tickets = [ticket(1, "a"), ticket(3, "c")];
  const f = setup(tickets, { 1: ["a", spec(1)], 3: ["c", spec(3)] });
  f.retell(tickets, { holds: [1] });
  f.run(["plan", "v1"]);
  const first = f.start(t, ["build", "v1", "--parallel", "1"]);
  await f.atWork(1, first);
  f.retell(tickets, { buildQuestion: "Which colour?" });
  assert.throws(() => f.run(["build", "v1"]), /#3: Needs your answer/);
  f.retell(tickets, { issues: [{ number: 1 }, { number: 3, body: "Edited" }] });
  const asked = f.log().match(/step build/g).length;
  f.release(1);
  await first.finished();
  assert.match(first.out, /#3 skipped: its title or body changed since it was planned/);
  assert.equal(f.log().match(/step build/g).length, asked);
});

test("a run that was killed doesn't keep its ticket or its ports", async (t) => {
  const f = held();
  const first = f.start(t, ["build", "v1", "--parallel", "1"]);
  await f.atWork(1, first);
  await first.kill();
  f.release(1);
  assert.match(f.run(["build", "v1", "--parallel", "1"]), /#1 done/);
  assert.equal(f.prs().length, 3);
  // Killed in its build agent, then built by the second run from the first slot
  assert.deepEqual(portOf(f, 1), [5000, 5000]);
});

test("two runs never publish at once, so the second stacks on the first's overlapping pull request", async (t) => {
  const tickets = [ticket(1, "a"), ticket(2, "b")];
  const f = setup(tickets, { 1: ["migrations/one", spec(1)], 2: ["migrations/two", spec(2)] });
  f.retell(tickets, { holds: [1, 2] });
  f.configure({ exclusive: ["migrations"] });
  f.run(["plan", "v1"]);
  const opening = join(f.root, "open-pr");
  const first = f.start(t, ["build", "v1", "--parallel", "1"], { FAKE_HOLD_PR: opening });
  await f.atWork(1, first);
  const second = f.start(t, ["build", "v1", "--parallel", "1"]);
  await f.atWork(2, second);
  f.release(1);
  await f.until(() => existsSync(`${opening}.holding`), first);
  f.release(2);
  await f.until(() => f.log().match(/step review/g)?.length === 2, second);
  // Time for the second to open its pull request, if nothing held it back
  await new Promise((resolve) => setTimeout(resolve, 2000));
  assert.equal(f.prs().length, 0);
  writeFileSync(opening, "");
  await Promise.all([first.finished(), second.finished()]);
  assert.deepEqual(Object.fromEntries(f.prs().map((p) => [p.headRefName, p.baseRefName])), { [branch(1)]: "main", [branch(2)]: branch(1) });
});

test("a plan run during a build keeps the build's progress", async (t) => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  f.retell([ticket(1, "a", { approach: "REVISED" })]);
  // The plan run has read the comment, and not yet written it, when the build records its progress
  const writing = join(f.root, "edit-comment");
  const planning = f.start(t, ["plan", "v1"], { FAKE_HOLD_EDIT: writing });
  await f.until(() => existsSync(`${writing}.holding`), planning);
  const building = f.start(t, ["build", "v1"]);
  // Time for the build to get on, if nothing held it back
  await new Promise((resolve) => setTimeout(resolve, 3000));
  writeFileSync(writing, "");
  await Promise.all([planning.finished(), building.finished()]);
  assert.equal(progress(f, 1), "done");
  assert.match(planBody(f, 1), /REVISED/);
});
