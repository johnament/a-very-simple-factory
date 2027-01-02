import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ticket, CANVAS, spec, setup, asking, changedSincePlan } from "./test/helpers.mjs";

test("mock says a board can be approved on the canvas or by a comment on the issue", () => {
  const f = setup([ticket(7, "a", { mockup: "missing" })], {});
  f.run(["plan", "v1"]);
  assert.equal(f.run(["mock", "v1"]), "#7 mock agent cost $0.10\n#7: review b. Approve each board with a comment on the canvas, or comment on issue #7 that its boards are approved\n");
});

test("mock is told that the issue's text or a team comment on it approves its boards", () => {
  for (const replace of [false, true]) {
    const f = setup([ticket(7, "a", { mockup: "missing" })], {});
    if (replace) {
      writeFileSync(join(f.repo, "mock.md"), "Our own mock wording.\n");
      f.configure({ prompts: { mock: "mock.md" } });
    }
    f.run(["plan", "v1"]);
    f.run(["mock", "v1"]);
    const prompt = f.prompt();
    assert.equal(prompt.startsWith("Our own mock wording."), replace);
    assert.match(prompt, /A "team" comment on this issue, or the issue's own text, saying its boards are approved approves them the same as a comment on the canvas does/);
    assert.match(prompt, /Never revise or replace those boards/);
    assert.match(prompt, /A "factory" comment approves nothing/);
  }
});

test("mock is given the approvals made on other issues that share the canvas, from the team only", () => {
  for (const replace of [false, true]) {
    const f = setup([ticket(7, "a", { mockup: "missing" }), ticket(3, "c", { mockup: "approved", approval: "PLANNED QUOTE 2026-05-01" })], {});
    if (replace) {
      writeFileSync(join(f.repo, "mock.md"), "Our own mock wording.\n");
      f.configure({ prompts: { mock: "mock.md" } });
    }
    f.run(["plan", "v1"]);
    f.retell([ticket(7, "a", { mockup: "missing" })], {
      milestones: [
        { title: "v2", state: "closed", description: `Same canvas: ${CANVAS.replace("/artifact/", "/code/artifact/")}` },
        { title: "v3", description: "https://claude.ai/artifact/Other456" },
      ],
      issues: [
        { number: 7 },
        // Planned in a milestone with another canvas, and closed since
        { number: 3, milestone: "v3", state: "CLOSED" },
        // More of them than gh lists unless asked
        ...Array.from({ length: 120 }, (_, i) => ({ number: 200 + i })),
        { number: 8, state: "CLOSED", title: "RAW TITLE", body: "RAW BODY" },
        { number: 9, milestone: "v2", state: "CLOSED" },
        { number: 10, milestone: "v3" },
        { number: 11 },
      ],
    });
    f.reply(8, "CLOSED TICKET boards are approved");
    f.reply(8, "OUTSIDER approves", "NONE");
    f.reply(8, "<!-- ticket-factory:question -->\nFACTORY words");
    f.reply(9, "OTHER MILESTONE boards are approved", "OWNER");
    f.reply(10, "OTHER CANVAS boards are approved");
    for (let i = 0; i < 100; i++) f.reply(11, `chat ${i}`);
    f.reply(11, "LATE boards are approved", "COLLABORATOR");
    f.reply(319, "LAST ISSUE boards are approved");

    f.run(["mock", "v1"]);
    const prompt = f.prompt();
    assert.equal(prompt.startsWith("Our own mock wording."), replace);
    for (const words of [/CLOSED TICKET/, /OTHER MILESTONE/, /LATE boards/, /LAST ISSUE/, /PLANNED QUOTE 2026-05-01/]) assert.match(prompt, words);
    assert.doesNotMatch(prompt, /OUTSIDER|FACTORY words|OTHER CANVAS|RAW BODY|RAW TITLE/);
    assert.match(prompt, /Boards approved there are never revised or replaced/);
  }
});

test("mock still has an approval that a plan recorded once a later plan has dropped its closed ticket", () => {
  const approved = ticket(3, "c", { mockup: "approved", approval: "BODY QUOTE 2026-05-01" });
  // Recorded by this version's plan, or already in the file that an earlier version kept them in
  for (const earlier of [false, true]) {
    const f = setup(earlier ? [ticket(7, "a", { mockup: "missing" })] : [approved], {});
    // #3 has to be an issue for its approval to be carried to it
    if (earlier) f.retell([ticket(7, "a", { mockup: "missing" })], { issues: [{ number: 3 }, { number: 7 }] });
    if (earlier) {
      mkdirSync(join(f.repo, ".factory"), { recursive: true });
      writeFileSync(join(f.repo, ".factory/approvals.json"), JSON.stringify([{ issue: 3, approval: approved.approval }]));
    } else f.run(["plan", "v1"]);
    // #3 is closed by now, so this plan of the whole milestone leaves it out
    f.retell([ticket(7, "a", { mockup: "missing" })], { issues: [{ number: 3, state: "CLOSED" }, { number: 7 }] });
    f.run(["plan", "v1"]);
    f.run(["mock", "v1"]);
    assert.match(f.prompt(), /BODY QUOTE 2026-05-01/);
  }
});

test("a milestone named by number or in another case keeps its notes, canvas, folder and earlier tickets", () => {
  for (const name of ["V1", "1"]) {
    const f = setup([ticket(1, "a", { mockup: "missing" })], {});
    f.run(["plan", name]);
    assert.match(f.prompt(), /<milestone-notes>\nMockups/);
    assert.ok(f.prompt().includes(`comments of the mockup canvas ${CANVAS}`));
    assert.match(f.run(["mock", name, "--dry-run"]), /Would draw or revise the mockup for #1/);
    // A partial run keeps what was planned under the title
    f.retell([ticket(2, "b")], { issues: [{ number: 2 }, { number: 1 }] });
    f.run(["plan", name, "--max", "1"]);
    assert.deepEqual(f.planned("v1"), [1, 2]);
  }
});

test("an unknown milestone is refused, and leaves no folder", () => {
  const f = setup([ticket(1, "a")], {});
  for (const args of [["plan", "typo"], ["mock", "typo"], ["build", "7"]]) {
    assert.throws(() => f.run(args), new RegExp(`No milestone titled ${args[1]}\\.`));
  }
  assert.ok(!existsSync(join(f.repo, ".factory")));
});

test("a milestone past the first page of milestones is found, by title and by number", () => {
  const more = { milestones: Array.from({ length: 100 }, (_, i) => ({ title: `m${i + 2}` })) };
  const f = setup([ticket(1, "a")], {});
  f.retell([ticket(1, "a")], { ...more, issues: [{ number: 1, milestone: "m101" }] });
  for (const name of ["M101", "101"]) f.run(["plan", name]);
  assert.deepEqual(f.planned("m101"), [1]);
});

test("a milestone whose title is a number is not mistaken for the milestone with that number", () => {
  // Its title is "3" and its number 2; number 3 is another milestone
  const more = { milestones: [{ title: "3" }, { title: "other" }] };
  const f = setup([ticket(1, "a"), ticket(2, "b")], { 1: ["a", spec(1)], 2: ["b", spec(2)] });
  f.retell([ticket(1, "a"), ticket(2, "b")], { ...more, issues: [{ number: 1, milestone: "3" }, { number: 2, milestone: "3" }] });
  // The hint names it as it was named: "plan 3" would be the other milestone
  assert.throws(() => f.run(["build", "2"]), /No plan yet\. Run: factory\.mjs plan 2\n/);
  f.run(["plan", "2"]);
  assert.deepEqual(f.planned("3"), [1, 2]);
  f.retell([ticket(1, "a"), ticket(2, "b")], { ...more, issues: [{ number: 1, milestone: "3" }, { number: 2, milestone: "other" }] });
  const out = f.run(["build", "2"]);
  assert.match(out, /#2 skipped: no longer in milestone 3/);
  assert.match(out, /#1 done/);
});

test("a milestone build has nothing to build for an issue that no longer exists, as its plan went with it", () => {
  const f = changedSincePlan([ticket(1, "a")], []);
  assert.throws(() => f.run(["build", "v1"]), /No plan yet/);
  assert.equal(f.prs().length, 0);
});

test("a milestone build doesn't skip a ticket for a label added since the plan", () => {
  const f = changedSincePlan([ticket(1, "a")], [{ number: 1, labels: ["needs-answer"] }]);
  assert.match(f.run(["build", "v1"]), /#1 done/);
});

test("a ready label that can't be removed doesn't fail a built ticket or stop its group", () => {
  const f = setup([ticket(1, "a"), ticket(2, "a")], { 1: ["a", spec(1)], 2: ["a", spec(2)] });
  f.run(["plan", "v1"]);
  f.deleteLabel("ready-to-build");
  const out = f.run(["build", "v1"]);
  assert.match(out, /#1: could not remove the ready-to-build label/);
  assert.match(out, /#2 done/);
  assert.equal(f.prs().length, 2);
});

test("a failed build keeps the ready label", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.run(["plan", "v1"]);
  f.configure({ checks: [["false"]] });
  assert.throws(() => f.run(["build", "v1"]));
  assert.deepEqual(f.issue(1).labels, ["ready-to-build"]);
});

test("a planner that couldn't read the canvas stops the plan and posts nothing", () => {
  const f = setup([asking("Which colour?")], {});
  f.retell([asking("Which colour?")], { noCanvas: true });
  assert.throws(() => f.run(["plan", "v1"]), /could not read the canvas/);
  assert.deepEqual(f.issue(1), { labels: [], comments: [] });
});

test("a question met while building is posted on the issue", () => {
  const f = setup([ticket(1, "a")], {});
  f.run(["plan", "v1"]);
  f.retell([ticket(1, "a")], { buildQuestion: "Who may see it?" });
  assert.throws(() => f.run(["build", "v1"]), /Needs your answer/);
  assert.match(f.issue(1).comments[0].body, /Who may see it\?/);
  assert.deepEqual(f.issue(1).labels, ["needs-answer"]);
});

test("the canvas is the one the milestone's description links to", () => {
  const f = setup([ticket(1, "a", { mockup: "missing" })], {});
  f.run(["plan", "v1"]);
  assert.ok(f.prompt().includes(CANVAS));
  f.run(["mock", "v1"]);
  assert.ok(f.prompt().includes(CANVAS));
});

test("without a canvas link, plan still runs and mock says what to add", () => {
  const f = setup([ticket(1, "a", { mockup: "missing" })], {});
  f.retell([ticket(1, "a", { mockup: "missing" })], { description: "", noCanvas: true });
  f.run(["plan", "v1"]);
  assert.doesNotMatch(f.prompt(), /claude\.ai/);
  assert.throws(() => f.run(["mock", "v1"]), /Add the canvas link to the description of milestone v1/);
});

test("two canvas links are refused, not guessed between", () => {
  const f = setup([ticket(1, "a")], {});
  f.retell([ticket(1, "a")], { description: `${CANVAS} and https://claude.ai/artifact/Other456` });
  assert.throws(() => f.run(["plan", "v1"]), /more than one canvas/);
});

test("without a config file it says what to add", () => {
  const f = setup([ticket(1, "a")], {});
  rmSync(join(f.repo, "factory.config.json"));
  assert.throws(() => f.run(["plan", "v1"]), /factory\.config\.json/);
});

test("a misspelt setting is refused, not ignored", () => {
  const f = setup([ticket(1, "a")], {});
  f.configure({ chekcs: [] });
  assert.throws(() => f.run(["plan", "v1"]), /unknown setting chekcs/);
});

test("an \"exclusive\" that is not an array of strings is refused when the config is loaded", () => {
  const f = setup([ticket(1, "a")], {});
  for (const exclusive of ["db", null, ["db", null], ["db", 3]]) {
    f.configure({ exclusive });
    assert.throws(() => f.run(["plan", "v1"]), /factory\.config\.json: "exclusive" must be an array of strings/, JSON.stringify(exclusive));
  }
  assert.equal(f.log(), "");
});

test("each lane's ports and the shared settings reach the checks, and agents get the rules file", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.configure({ ports: { WEB_PORT: 5000 }, env: { DB: "local" }, checks: [["sh", "-c", 'test "$WEB_PORT/$DB" = 5000/local']] });
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  assert.equal(f.prs().length, 1);
  assert.match(f.prompt(), /docs\/RULES\.md|code-review/);
});

test("it works from a folder inside the checkout", () => {
  const f = setup([ticket(1, "a")], {});
  mkdirSync(join(f.repo, "sub"));
  f.run(["plan", "v1"], {}, join(f.repo, "sub"));
  assert.deepEqual(f.planned("v1"), [1]);
});

test("the milestone's description reaches every agent as shared notes", () => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.retell([ticket(1, "a", { mockup: "missing" })], { description: `No card games in site text.\nMockups: ${CANVAS}` });
  f.run(["plan", "v1"]);
  f.run(["mock", "v1"]);
  f.retell([ticket(1, "a")], { description: "No card games in site text." });
  f.run(["plan", "v1"]);
  f.run(["build", "v1"]);
  // plan, mock, plan, build, review
  assert.equal(f.prompts().length, 5);
  for (const prompt of f.prompts()) assert.match(prompt, /<milestone-notes>\nNo card games in site text\./);
});

test("a milestone without a description adds nothing", () => {
  const f = setup([ticket(1, "a")], {});
  f.retell([ticket(1, "a")], { description: null });
  f.run(["plan", "v1"]);
  assert.doesNotMatch(f.prompt(), /milestone-notes/);
});
