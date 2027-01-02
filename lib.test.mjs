import assert from "node:assert/strict";
import { test } from "node:test";
import { byPriority, groupTickets, overlaps, pickBase, renderPlanMd } from "./lib.mjs";

const t = (number, touches, extra = {}) => ({ number, title: `T${number}`, state: "ready", touches, dependsOn: [], reason: "", approach: "a", question: "", approval: "", ...extra });

test("files, folders and anything in an exclusive folder overlap", () => {
  assert.ok(overlaps(["a/b.ts"], ["a/b.ts"]));
  assert.ok(overlaps(["a/"], ["a/b.ts"]));
  assert.ok(overlaps(["db/schema"], ["db/migrations/1.sql"], ["db"]));
  assert.ok(!overlaps(["db/schema"], ["db/migrations/1.sql"]));
  assert.ok(!overlaps(["a/b.ts"], ["a/bc.ts"]));
});

test("tickets that overlap or depend share a group, in dependency order", () => {
  const { groups } = groupTickets([t(1, ["x"], { dependsOn: [3] }), t(2, ["y"]), t(3, ["z"])], new Set());
  assert.deepEqual(groups.map((g) => g.map((i) => i.number)), [[3, 1], [2]]);
});

test("a ticket that isn't ready blocks those that depend on it", () => {
  const { groups, skipped } = groupTickets([t(1, ["x"], { state: "needs-answer", reason: "which?" }), t(2, ["y"], { dependsOn: [1] })], new Set());
  assert.equal(groups.length, 0);
  assert.deepEqual(skipped.map((s) => [s.number, s.reason]), [[1, "which?"], [2, "waits for #1"]]);
});

const pr = (number, head, base, files) => ({ number, headRefName: head, baseRefName: base, files: files.map((path) => ({ path })) });

test("base is main, the top of the overlapping stack, or nothing if two stacks overlap", () => {
  const prs = [pr(1, "a", "main", ["x"]), pr(2, "b", "a", ["y"]), pr(3, "c", "main", ["z"])];
  assert.equal(pickBase(prs, ["q"]), "main");
  assert.equal(pickBase(prs, ["x"]), "b");
  assert.equal(pickBase(prs, ["q"], "a"), "b");
  assert.equal(pickBase(prs, ["x", "z"]), null);
});

test("the plan file shows each question and has nowhere to answer it", () => {
  const md = renderPlanMd([t(5, ["x"], { state: "needs-answer", question: "Which?" })]);
  assert.match(md, /Question: Which\?/);
  assert.match(md, /Answer open questions on the issues/);
  assert.doesNotMatch(md, /^Answer:/m);
});

test("the base branch needn't be called main", () => {
  const prs = [pr(1, "a", "trunk", ["x"])];
  assert.equal(pickBase(prs, ["q"], null, { base: "trunk" }), "trunk");
  assert.equal(pickBase(prs, ["q"], "trunk", { base: "trunk" }), "trunk");
  assert.equal(pickBase(prs, ["x"], null, { base: "trunk" }), "a");
});

const sharing = (md, number) => md.split(/^## /m).find((s) => s.startsWith(`#${number} `)).match(/^Shares files with: (.*)$/m)?.[1];

test("the plan file says which files a ticket shares with which tickets", () => {
  const md = renderPlanMd([t(4, ["factory.mjs", "README.md"]), t(2, ["factory.mjs", "prompts.mjs"]), t(3, ["prompts.mjs", "factory.mjs", "README.md"])]);
  assert.equal(sharing(md, 3), "#4 (factory.mjs, README.md), #2 (prompts.mjs, factory.mjs)");
  assert.equal(sharing(md, 4), "#2 (factory.mjs), #3 (factory.mjs, README.md)");
});

test("where a folder overlaps a file in it, the plan file shows the file, once", () => {
  const md = renderPlanMd([t(1, ["a/", "a/b.ts"]), t(2, ["a/b.ts"])]);
  assert.equal(sharing(md, 1), "#2 (a/b.ts)");
  assert.equal(sharing(md, 2), "#1 (a/b.ts)");
});

test("the plan file shows anything in an exclusive folder as that folder", () => {
  const md = renderPlanMd([t(1, ["db/schema.sql", "db/seed.sql"]), t(2, ["db/migrations/1.sql"])], ["db"]);
  assert.equal(sharing(md, 1), "#2 (db)");
  assert.equal(sharing(md, 2), "#1 (db)");
});

test("the plan file has no shared files line for a ticket that shares none", () => {
  const md = renderPlanMd([
    t(1, ["x"]),
    t(2, ["y"], { dependsOn: [1] }),
    t(3, ["z"]),
    t(4, ["z"], { state: "needs-answer", question: "Which?" }),
  ]);
  assert.doesNotMatch(md, /Shares files with/);
});

test("an exclusive folder written with a trailing slash is the same folder", () => {
  for (const dir of ["db/", "db//"]) {
    assert.ok(overlaps(["db/a.sql"], ["db/b.sql"], [dir]));
    const tickets = [t(1, ["db/a.sql"]), t(2, ["db/b.sql"])];
    assert.deepEqual(groupTickets(tickets, new Set(), [dir]).groups.map((g) => g.map((i) => i.number)), [[1, 2]]);
    assert.equal(pickBase([pr(1, "a", "main", ["db/a.sql"])], ["db/b.sql"], null, { exclusive: [dir] }), "a");
    assert.equal(sharing(renderPlanMd(tickets, [dir]), 1), "#2 (db)");
  }
});

test("a dependency takes the priority of what waits on it, and one worth closing goes last", () => {
  const t = (number, more) => ({ number, dependsOn: [], ...more });
  const order = byPriority([t(1, { priority: "high", worthClosing: "dup" }), t(2), t(3, { priority: "low" }), t(4, { priority: "high", dependsOn: [3] })]);
  assert.deepEqual(order.map((x) => x.number), [3, 4, 2, 1]);
});

test("pickBase puts every required branch under the new one, or picks none", () => {
  const pr = (headRefName, baseRefName = "main", files = []) => ({ headRefName, baseRefName, files: files.map((path) => ({ path })) });
  assert.equal(pickBase([pr("a"), pr("b")], [], ["a", "b"]), null);
  assert.equal(pickBase([pr("a"), pr("b", "a")], [], ["a", "b"]), "b");
  // Another branch forks off the lower one, which the higher one already holds
  assert.equal(pickBase([pr("a"), pr("b", "a"), pr("x", "a")], [], ["a", "b"]), "b");
});

test("pickBase takes the higher branch where the required one forks, and survives a pull request from main", () => {
  const pr = (headRefName, baseRefName = "main", files = []) => ({ headRefName, baseRefName, files: files.map((path) => ({ path })) });
  const prs = [pr("a"), pr("b", "a", ["f"]), pr("x", "a"), pr("main", "main")];
  assert.equal(pickBase(prs, ["f"], ["a"]), "b");
  assert.equal(pickBase(prs, [], ["a", "b"]), "b");
});
