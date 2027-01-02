import assert from "node:assert/strict";
import { chmodSync, existsSync, rmSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ticket, spec, setup, branch, failure, steps, worktree, inTree, inRepo, onOrigin, planned, unopened } from "./test/helpers.mjs";

test("a stopped ticket says why, where its work is, what the agent said and how to resume", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.retell([ticket(1, "a")], { leaves: [1] });
  f.run(["plan", "v1"]);
  const out = failure(() => f.run(["build", "v1"]));
  assert.match(out, /#1: There are uncommitted changes\./);
  assert.match(out, /Worktree: \S+repo-factory\/1 \(branch factory\/1-ticket-1\)/);
  assert.match(out, /The repair agent said: repaired nothing/);
  assert.match(out, /To resume, fix the cause, then run: factory build v1\n/);
  const record = f.data(1).progress;
  assert.deepEqual(record.said, { agent: "repair", summary: "repaired nothing" });
});

test("a ticket stopped by a question says to answer it before building again", () => {
  const f = setup([ticket(1, "a")], {});
  f.retell([ticket(1, "a")], { buildQuestion: "Which colour?" });
  f.run(["plan", "v1"]);
  assert.match(failure(() => f.run(["build", "v1"])), /To resume, answer on #1, then run: factory build v1\n/);
});

// A signing program that fails as a locked 1Password does
const lockedSigning = () => {
  const program = join(mkdtempSync(join(tmpdir(), "factory-sign-")), "sign");
  writeFileSync(program, "#!/bin/sh\necho '1Password: agent returned an error' >&2\nexit 1\n");
  chmodSync(program, 0o755);
  const settings = [["commit.gpgsign", "true"], ["gpg.format", "ssh"], ["gpg.ssh.program", program], ["user.signingkey", "key::ssh-ed25519 AAAA"]];
  return Object.fromEntries([["GIT_CONFIG_COUNT", String(settings.length)], ...settings.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])]);
};

test("build stops before starting when a commit can't be signed, with git's error", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  assert.match(failure(() => f.run(["build", "v1"], lockedSigning())), /Cannot make a commit, so nothing was built:[^]*1Password: agent returned an error/);
  assert.doesNotMatch(f.log(), /step build/);
  assert.equal(existsSync(join(f.repo, "../repo-factory/1")), false);
});

test("work left uncommitted is committed on the next run, not built again, then checked, reviewed and published", () => {
  const f = planned({ leaves: [1] });
  assert.throws(() => f.run(["build", "v1"]), /uncommitted changes/);
  f.run(["build", "v1"]);
  assert.deepEqual(steps(f), ["build", "repair", "commit", "review"]);
  assert.equal(f.prs().length, 1);
  assert.equal(inTree(f, "status", "--porcelain"), "");
});

test("a pull request that couldn't be opened is opened on the next run, with no agent run again", () => {
  const f = unopened();
  const head = onOrigin(f);
  f.run(["build", "v1"]);
  assert.deepEqual(steps(f), ["build", "review"]);
  assert.equal(onOrigin(f), head);
  assert.match(f.prs()[0].body, /expected 1/);
});

test("a commit made by hand since is taken, checked and reviewed again, and replaces what was pushed", () => {
  const f = unopened();
  inTree(f, "commit", "-q", "--amend", "-m", "by hand");
  f.run(["build", "v1"]);
  assert.deepEqual(steps(f), ["build", "review", "review"]);
  assert.equal(onOrigin(f), inTree(f, "rev-parse", "HEAD"));
  assert.equal(f.prs().length, 1);
});

test("work left uncommitted after the review is committed and reviewed again", () => {
  const f = unopened();
  writeFileSync(join(worktree(f), "more"), "x\n");
  f.run(["build", "v1"]);
  assert.deepEqual(steps(f), ["build", "review", "commit", "review"]);
  assert.equal(f.prs().length, 1);
});

test("a ticket whose checks failed is checked again, not built again", () => {
  const f = planned();
  f.configure({ checks: [["false"]] });
  assert.throws(() => f.run(["build", "v1"]));
  f.configure();
  f.run(["build", "v1"]);
  assert.deepEqual(steps(f), ["build", "repair", "review"]);
});

test("a ticket that stopped with a question is built again", () => {
  const f = planned({ buildQuestion: "Which colour?" });
  assert.throws(() => f.run(["build", "v1"]), /Which colour/);
  f.retell([ticket(1, "a")]);
  f.run(["build", "v1"]);
  assert.deepEqual(steps(f), ["build", "build", "review"]);
  assert.match(f.prompts().at(-2), /may be commits from an earlier attempt, or uncommitted work/);
});

test("a ticket edited and planned again is built again", () => {
  const f = unopened();
  f.retell([ticket(1, "a")], { issues: [{ number: 1, body: "also this" }] });
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  assert.deepEqual(steps(f), ["build", "review", "build", "review"]);
  assert.equal(f.prs().length, 1);
});

test("a worktree that is not on its ticket's branch is left alone", () => {
  const f = unopened();
  inTree(f, "checkout", "-q", "--detach");
  assert.throws(() => f.run(["build", "v1"]), /is on no branch, not factory\/1-ticket-1/);
  assert.equal(f.prs().length, 0);
});

test("work that only the repair made is still described on a later run", () => {
  const f = planned({ idle: [1], repairs: [spec(1)], noReview: true });
  assert.throws(() => f.run(["build", "v1"]), /out of budget/);
  f.retell([ticket(1, "a")]);
  f.run(["build", "v1"]);
  assert.match(f.prs()[0].body, /built/);
});

test("what the commit agent left out stops the ticket, and no other agent is given it", () => {
  const f = planned({ leaves: [1] });
  assert.throws(() => f.run(["build", "v1"]));
  writeFileSync(join(worktree(f), "secret"), "x\n");
  f.retell([ticket(1, "a")], { leavesOut: ["secret"] });
  assert.match(failure(() => f.run(["build", "v1"])), /left these uncommitted[^]*secret[^]*Commit, ignore or move/);
  assert.deepEqual(steps(f), ["build", "repair", "commit"]);
  assert.equal(inTree(f, "status", "--porcelain"), "?? secret");
  assert.equal(f.prs().length, 0);
});

test("a commit pushed by hand to the ticket's branch is carried on from", () => {
  const f = unopened();
  inTree(f, "commit", "-q", "--allow-empty", "-m", "by hand");
  inTree(f, "push", "-q", "origin", "HEAD");
  // And one more since, so there is something to push
  inTree(f, "commit", "-q", "--allow-empty", "-m", "more");
  f.run(["build", "v1"]);
  assert.equal(onOrigin(f), inTree(f, "rev-parse", "HEAD"));
  assert.equal(f.prs().length, 1);
});

test("someone else's commit on the pushed branch is not overwritten", () => {
  const f = unopened();
  const theirs = inTree(f, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "theirs");
  inTree(f, "push", "-q", "origin", `${theirs}:refs/heads/${branch(1)}`);
  assert.throws(() => f.run(["build", "v1"]), /failed to push/);
  assert.throws(() => f.run(["build", "v1"]), /failed to push/);
  assert.equal(onOrigin(f), theirs);
  // Building again would not help
  assert.deepEqual(steps(f), ["build", "review"]);
});

test("a rejected push goes back to the build agent, which is told why", () => {
  const f = planned();
  const hook = join(f.repo, "../origin.git/hooks/pre-receive");
  writeFileSync(hook, "#!/bin/sh\necho 'no secrets allowed' >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  assert.throws(() => f.run(["build", "v1"]), /no secrets allowed/);
  rmSync(hook);
  f.run(["build", "v1"]);
  assert.deepEqual(steps(f), ["build", "review", "build", "review"]);
  assert.match(f.prompts().at(-2), /<last-failure>[^]*no secrets allowed/);
});

test("a push that never reached the remote is tried again with no agent", () => {
  const f = planned();
  inRepo(f, "config", "remote.origin.pushurl", "/nonexistent");
  assert.throws(() => f.run(["build", "v1"]));
  inRepo(f, "config", "--unset", "remote.origin.pushurl");
  f.run(["build", "v1"]);
  assert.deepEqual(steps(f), ["build", "review"]);
});

test("after a conflict the build agent is told, and what it resolves is published", () => {
  const f = setup([ticket(1, "a"), ticket(2, "b")], { 1: ["shared", spec(1)], 2: ["shared", spec(2)] });
  f.run(["plan", "v1"]);
  assert.throws(() => f.run(["build", "v1", "--parallel", "1"]), /conflict/i);
  f.retell([ticket(1, "a"), ticket(2, "b")], { resolves: [branch(1)] });
  f.run(["build", "v1"]);
  assert.match(f.prompts().at(-2), /<last-failure>[^]*Conflict with/);
  assert.equal(f.prs().find((pr) => pr.headRefName === branch(2)).baseRefName, branch(1));
});

test("a team comment added after a ticket stopped has it built again", () => {
  const f = unopened();
  f.reply(1, "use the other endpoint");
  f.run(["build", "v1"]);
  assert.deepEqual(steps(f), ["build", "review", "build", "review"]);
});

test("work that was left uncommitted is described as the review finds it, not as the build left it", () => {
  const f = planned({ leaves: [1] });
  assert.throws(() => f.run(["build", "v1"]));
  f.run(["build", "v1"]);
  assert.match(f.prs()[0].body, /what the change does now/);
  assert.doesNotMatch(f.prs()[0].body, /signing failed/);
});
