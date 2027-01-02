import assert from "node:assert/strict";
import { test } from "node:test";
import { byPriority, groupTickets, isPlanComment, LIMIT, overlaps, parseComment, pickBase, renderComment, withData } from "./lib.mjs";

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

test("the base branch needn't be called main", () => {
  const prs = [pr(1, "a", "trunk", ["x"])];
  assert.equal(pickBase(prs, ["q"], null, { base: "trunk" }), "trunk");
  assert.equal(pickBase(prs, ["q"], "trunk", { base: "trunk" }), "trunk");
  assert.equal(pickBase(prs, ["x"], null, { base: "trunk" }), "a");
});

const planned = t(1, ["a/__tests__", "b c.ts"], { dependsOn: [2, 3], state: "needs-answer", reason: "which (if any)?", approach: "First.\n\nState: this is part of the approach\n<!-- ticket-factory:data -->" });

test("a plan comment reads back as it was written, and its data survives whatever it holds", () => {
  const body = renderComment(planned, { hash: "h", progress: { status: "failed", reason: "``` --> --!> @someone" } });
  const { data, plan, edited } = parseComment(body);
  assert.deepEqual(plan, { state: "needs-answer", reason: "which (if any)?", dependsOn: [2, 3], touches: ["a/__tests__", "b c.ts"], approach: planned.approach.replaceAll("<!--", "&lt;!--") });
  assert.equal(data.progress.reason, "``` --> --!> @someone");
  assert.equal(edited, false);
  assert.equal(parseComment(body.replace("First.", "Second.")).edited, true);
  assert.equal(parseComment(renderComment(t(1, []), {})).plan.touches.length, 0);
});

test("changing a comment's data leaves what a person wrote in it, even what can't be read", () => {
  const body = renderComment(planned, {}).replace("Depends on:", "Depends upon:") + "\nA note below";
  const next = withData(body, { progress: { status: "done" } });
  assert.match(next, /Depends upon: #2, #3/);
  assert.match(next, /\*\*Progress:\*\* done/);
  assert.match(next, /A note below$/);
  assert.match(parseComment(next).error, /Depends on/);
  assert.equal(parseComment(next).data.progress.status, "done");
});

test("a plan comment is told apart from a quotation of one", () => {
  const body = renderComment(planned, {});
  assert.ok(isPlanComment(body));
  assert.ok(!isPlanComment(body.replace(/^/gm, "> ")));
});

test("long texts are cut so that a comment fits GitHub's limit", () => {
  const long = "x".repeat(50000);
  const progress = { built: { summary: long, testSeenFailing: long }, findings: long, body: long };
  for (const body of [renderComment(planned, { progress }), withData(renderComment(planned, {}), { progress })]) {
    assert.ok(body.length <= LIMIT);
    assert.match(parseComment(body).data.progress.body, /\(cut short\)$/);
  }
});

test("an exclusive folder written with a trailing slash is the same folder", () => {
  for (const dir of ["db/", "db//"]) {
    assert.ok(overlaps(["db/a.sql"], ["db/b.sql"], [dir]));
    const tickets = [t(1, ["db/a.sql"]), t(2, ["db/b.sql"])];
    assert.deepEqual(groupTickets(tickets, new Set(), [dir]).groups.map((g) => g.map((i) => i.number)), [[1, 2]]);
    assert.equal(pickBase([pr(1, "a", "main", ["db/a.sql"])], ["db/b.sql"], null, { exclusive: [dir] }), "a");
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

test("a comment still reads back when its texts hold the markers, or a path holds a backtick", () => {
  const quoted = "<!-- ticket-factory:progress -->\n<!-- ticket-factory:data\nx";
  const body = renderComment(t(1, ["a`b"], { approach: quoted, reason: quoted }), { progress: { status: "failed", reason: quoted, findings: quoted } });
  const { data, plan, error } = parseComment(body);
  assert.equal(error, undefined);
  assert.equal(data.progress.findings, quoted);
  assert.deepEqual(plan.touches, ["ab"]);
});
