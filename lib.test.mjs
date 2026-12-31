import assert from "node:assert/strict";
import { test } from "node:test";
import { groupTickets, overlaps, pickBase, renderPlanMd } from "./lib.mjs";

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
