import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ticket, spec, setup, branch, loose, next, backlog, override, planned } from "./test/helpers.mjs";

const reviews = (f) => f.prompts().filter((prompt) => prompt.includes("File bugs "));

test("a review files only what matters, in a triage milestone made once, whatever the review wording", () => {
  const f = setup([ticket(1, "a"), ticket(2, "b")], { 1: ["a", spec(1)], 2: ["b", spec(2)] });
  override(f);
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  assert.equal(reviews(f).length, 2);
  for (const prompt of reviews(f)) {
    assert.match(prompt, /file a bug only for a problem a person is likely to meet in normal use, or that loses work or publishes it wrongly/);
    assert.match(prompt, /comment on it instead of filing another, and start the comment with the line <!-- ticket-factory:note -->/);
    assert.match(prompt, /File bugs in milestone Triage, features in Follow-up/);
  }
  assert.deepEqual(f.created().map((m) => m.title), ["Triage"]);
});

const option = (call, name) => (call.args.includes(name) ? call.args[call.args.indexOf(name) + 1] : undefined);

test("a review runs with no schema, and its session is then resumed for findings and summary", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  f.run(["build", "v1", "--budget", "4", "--model", "m"]);
  const [, , review, report, ...more] = f.calls();
  assert.deepEqual(more, []);
  assert.match(review.prompt, /File bugs /);
  assert.equal(option(review, "--json-schema"), undefined);
  assert.equal(option(review, "--resume"), undefined);
  assert.match(option(report, "--resume"), /^session-/);
  assert.deepEqual(Object.keys(JSON.parse(option(report, "--json-schema")).properties), ["findings", "summary"]);
  for (const name of ["--disallowedTools", "--model", "--permission-mode", "--permission-prompts"]) assert.equal(option(report, name), option(review, name), name);
  // The two share the one budget
  assert.equal(option(review, "--max-budget-usd"), "4");
  assert.equal(option(report, "--max-budget-usd"), "3.75");
  assert.match(f.prs()[0].body, /\*\*Code review:\*\* none/);
});

test("a review that spent the whole budget is not resumed, and the ticket stops", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.retell([ticket(1, "a")], { reviewCost: 10 });
  f.run(["plan", "v1"]);
  // What the review said is shown, as it may have fixed or filed something
  assert.throws(() => f.run(["build", "v1"]), /error_max_budget_usd[^]*Before that the agent said: reviewed/);
  assert.doesNotMatch(f.log(), /^resume$/m);
  assert.equal(f.prs().length, 0);
});

test("whatever the review wording, a review with no report is said so, and filing is the review agent's own", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  override(f);
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  const [prompt] = reviews(f);
  assert.match(prompt, /^Our own review wording\./);
  assert.match(prompt, /If a review you run returns no report, say so plainly in findings, and say what you checked by hand/);
  assert.match(prompt, /Filing and commenting are your own job, once any review you run has returned/);
  assert.match(prompt, /In findings list everything filed or commented on, including by the review run/);
  assert.doesNotMatch(prompt, /code-review skill/);
});

test("the triage milestone can be named, an open one is used, and a closed one is left closed", () => {
  for (const [state, where] of [["open", "in milestone Inbox"], ["closed", "with no milestone"]]) {
    const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
    f.configure({ triageMilestone: "inbox" });
    f.retell([ticket(1, "a")], { milestones: [{ title: "Inbox", description: "", state }] });
    f.run(["plan", "v1"]);
    f.run(["build", "v1"]);
    assert.match(reviews(f)[0], new RegExp(`File bugs ${where}, features`));
    assert.deepEqual(f.created(), []);
  }
});

test("a triageMilestone that isn't a name is refused", () => {
  for (const triageMilestone of ["", 3]) {
    const f = setup([], {});
    f.configure({ triageMilestone });
    assert.throws(() => f.run(["plan", "v1"]), /"triageMilestone" must be a milestone title/);
  }
});

test("a code review's note on an issue is not taken for the person's answer", () => {
  const f = setup([ticket(1, "a", { state: "needs-answer", question: "Which?" })], {});
  f.reply(1, "<!-- ticket-factory:note -->\nAnother case of this");
  f.run(["plan", "v1"]);
  assert.match(f.prompt(), /"from":"review"/);
  assert.match(f.prompt(), /"review" a related case/);
  // The question is still asked, though a note is there
  assert.equal(f.asked(1).length, 2);
});

test("the planner isn't offered the triage milestone to put a backlog ticket in", () => {
  const f = backlog([ticket(1, "a")], [loose(1)], {}, { milestones: [{ title: "Triage", description: "untriaged", state: "open" }] });
  f.run(["plan"]);
  assert.doesNotMatch(f.prompt(), /untriaged/);
});

test("a review is given your other open issues to add a case to, and lists none itself", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  f.retell([ticket(1, "a")], { issues: [{ number: 1 }, { number: 2, title: "Mine" }, { number: 3, title: "An outsider's", author: "them" }, { number: 4, title: "Has a pull request" }] });
  f.openPr("factory/4-older");
  f.run(["build", "v1"]);
  const [prompt] = reviews(f);
  assert.deepEqual(JSON.parse(prompt.match(/<open-issues>\n(.*)\n<\/open-issues>/)[1]), [{ number: 2, title: "Mine" }]);
  assert.match(prompt, /about the same problem/);
  assert.match(prompt, /A feature worth having is still filed/);
});

test("agents that can edit code aren't given a review's notes", () => {
  const f = setup([ticket(1, "a"), ticket(2, "b", { mockup: "missing" })], { 1: ["a", spec(1)] });
  override(f);
  for (const n of [1, 2]) f.reply(n, "<!-- ticket-factory:note -->\nUNVETTED NOTE");
  f.run(["plan", "v1"]);
  f.run(["mock", "v1"]);
  f.run(["build", "v1"]);
  const [planner, ...others] = f.prompts();
  assert.match(planner, /UNVETTED NOTE/);
  assert.equal(others.length, 4);
  for (const prompt of others) assert.doesNotMatch(prompt, /UNVETTED NOTE/);
});

test("reviews of the triage milestone's own tickets file bugs with no milestone", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.configure({ triageMilestone: " V1 " });
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  assert.match(reviews(f)[0], /File bugs with no milestone,/);
});

test("a triage milestone that can't be made doesn't fail the ticket", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  assert.match(f.run(["build", "v1"], { FAKE_NO_MILESTONES: "1" }), /could not make the Triage milestone[^]*#1 done/);
  assert.match(reviews(f)[0], /File bugs with no milestone,/);
});

test("plan says which tickets to work on first, which to close and which to do together", () => {
  const f = setup(
    [
      ticket(1, "a", { priority: "low", priorityReason: "rare", worthClosing: "needs an unusual setup", together: [] }),
      ticket(2, "b", { priority: "high", priorityReason: "loses work", worthClosing: "", together: [3, 99] }),
      ticket(3, "c", { priority: "high", priorityReason: "#4 waits on it", worthClosing: "", together: [2] }),
      ticket(4, "d", { priority: "medium", priorityReason: "a feature", worthClosing: "", together: [], dependsOn: [3] }),
    ],
    {},
  );
  assert.deepEqual(next(f.run(["plan", "v1"])), [
    "Work on first: #2 (loses work)",
    "Work on first: #3 (#4 waits on it)",
    "Worth closing: #1 (needs an unusual setup)",
    "Best done together: #2, #3",
    "Ready: #2, #3, #1. Run: factory build v1",
  ]);
  assert.match(f.prompt(), /how likely a person is to meet the problem/);
  assert.match(f.prompt(), /A "team" comment saying how urgent the issue is, or to keep it open, settles priority/);
  assert.deepEqual([f.data(2).priority, f.data(2).priorityReason, f.data(2).together], ["high", "loses work", [3]]);
  assert.equal(f.data(1).worthClosing, "needs an unusual setup");
});

test("build takes higher priority first where dependencies allow", () => {
  const f = setup(
    [ticket(1, "a", { priority: "low" }), ticket(2, "b"), ticket(3, "c", { priority: "low" }), ticket(4, "d", { priority: "high", dependsOn: [3] })],
    {},
  );
  f.run(["plan", "v1"]);
  assert.equal(f.run(["build", "v1", "--dry-run"]), "Group 1: #3 -> #4\nGroup 2: #2\nGroup 3: #1\n");
});

test("work on first leaves out a ticket with a pull request, and says what a blocked one waits for", () => {
  const high = { priority: "high", priorityReason: "r", worthClosing: "", together: [] };
  const f = setup([ticket(1, "a", high), ticket(2, "b"), ticket(3, "c", { ...high, dependsOn: [2], together: [2] })], {});
  f.openPr("factory/1-ticket-1");
  assert.deepEqual(next(f.run(["plan", "v1"])).slice(0, 2), ["Work on first: #3 (r), after #2", "Best done together: #2, #3"]);
  assert.match(f.prompt(), /settles priority and worthClosing/);
  assert.deepEqual(f.data(2).together, [3]);
});

test("the planner is told the priority of tickets planned earlier", () => {
  const f = backlog([ticket(1, "a", { priority: "high", priorityReason: "r", worthClosing: "", together: [] })], [loose(1)]);
  f.run(["plan"]);
  f.tell([ticket(2, "b")], [loose(1, { labels: ["ready-to-build"] }), loose(2)]);
  f.run(["plan", "--unplanned"]);
  assert.match(f.prompt(), /<planned-earlier>\n.*"priority":"high"/);
});

for (const [what, third, message] of [
  ["a finished dependency and a later ticket that shares a file", ticket(3, "b", { dependsOn: [1] }), "depends on one stack of open pull requests and overlaps another"],
  ["two finished dependencies on separate branches", ticket(3, "c", { dependsOn: [1, 5] }), "depends on work in separate stacks of open pull requests"],
]) {
  test(`with ${what}, build doesn't leave a dependency out`, () => {
    const first = [ticket(1, "a"), ticket(5, "b")];
    const f = setup(first, { 1: ["a", spec(1)], 5: ["b", spec(5)], 3: [third.touches[0], spec(3)] });
    f.run(["plan", "v1"]);
    f.run(["build", "v1"]);
    f.retell([...first, third]);
    f.run(["plan", "v1"]);
    assert.throws(() => f.run(["build", "v1"]), (e) => e.stderr.includes(`#3: It ${message}. Merge one first.`));
    assert.equal(f.prs().length, 2);
  });
}

test("after one of two dependencies is merged, build doesn't use a stack that lacks it", () => {
  const first = [ticket(1, "a"), ticket(5, "b")];
  const f = setup(first, { 1: ["a", spec(1)], 5: ["b", spec(5)], 3: ["c", spec(3)] });
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  f.mergePr(branch(5));
  f.retell([...first, ticket(3, "c", { dependsOn: [1, 5] })]);
  f.run(["plan", "v1"]);
  assert.throws(() => f.run(["build", "v1"]), (e) => /#3: #5 is merged, but factory\/1-ticket-1 doesn't hold it\. Update or merge that stack first\./.test(e.stderr));
  assert.equal(f.prs().length, 1);
});

/** A record of a finished ticket as an earlier version left it. */
const oldRecord = (f, folder, record) => {
  mkdirSync(join(f.repo, ".factory", folder), { recursive: true });
  writeFileSync(join(f.repo, ".factory", folder, "state.json"), JSON.stringify({ 1: { status: "done", branch: branch(1), ...record } }));
};

for (const [what, recorded, touches] of [["as it was built", ticket(1, "a"), ["a"]], ["with no files, for one built before that was recorded", undefined, []]]) {
  test(`a finished ticket an earlier version recorded is carried in ${what}`, () => {
    const f = setup([ticket(1, "a"), ticket(2, "b")], {});
    // The latest record wins, whichever folder holds it
    oldRecord(f, ".backlog", { status: "failed", at: 1 });
    oldRecord(f, "zz", { ticket: recorded, at: 2 });
    f.retell([ticket(3, "c")], { issues: [{ number: 1 }, { number: 3, labels: ["next"] }] });
    f.run(["plan", "v1", "--label", "next"]);
    assert.match(f.prompt(), new RegExp(`<planned-earlier>\\n\\[\\{"number":1,"title":"Ticket 1","touches":${JSON.stringify(touches).replace("[", "\\[")}`));
    assert.match(f.asked(1).length === 0 && f.issue(1).comments[0].body, /\*\*Progress:\*\* done/);
  });
}

test("mock draws nothing for a finished ticket", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  f.editPlan(1, "State: ready", "State: needs-mockup");
  assert.equal(f.run(["mock", "v1"]), "#1 skipped: already built\n");
});

test("a record in a folder of a milestone whose title has a slash is carried into its comment", () => {
  const title = "release/1.0";
  const f = setup([], {});
  oldRecord(f, title, {});
  f.retell([ticket(3, "c")], { milestones: [{ title, description: "", state: "open" }], issues: [{ number: 1, milestone: title }, { number: 3, milestone: title }] });
  f.run(["plan", title]);
  assert.equal(f.data(1).milestone, title);
  assert.equal(f.data(1).progress.status, "done");
});

test("a ticket whose pull request is found open is recorded done, on the branch it has", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.configure({ checks: [["false"]] });
  f.run(["plan", "v1"]);
  assert.throws(() => f.run(["build", "v1"]));
  f.openPr(branch(1));
  f.retell([ticket(1, "changed")]);
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  assert.deepEqual([f.data(1).progress.status, f.data(1).progress.branch], ["done", branch(1)]);
});

test("a partial plan looks each finished ticket up at most once, and a finished one gets no mockup label", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  f.retell([ticket(1, "a", { state: "needs-mockup", mockup: "missing" })]);
  f.run(["plan", "v1"]);
  assert.ok(!f.issue(1).labels.includes("needs-mockup"));
  f.retell([ticket(3, "c")], { issues: [{ number: 1, state: "CLOSED" }, { number: 3, labels: ["next"] }] });
  const views = () => f.log().match(/^view #1$/gm)?.length ?? 0;
  const before = views();
  f.run(["plan", "v1", "--label", "next"]);
  assert.ok(views() - before <= 1);
});
