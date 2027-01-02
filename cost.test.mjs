// What each agent may spend, what it did spend, and what is said when the cap stops it
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ticket, spec, setup, failure, planned, planBody, inRepo } from "./test/helpers.mjs";

const one = (more = {}) => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  f.retell([ticket(1, "a")], more);
  return f;
};
const caps = (f) => f.calls().map((call) => call.args[call.args.indexOf("--max-budget-usd") + 1]);
const costs = (out) => out.split("\n").filter((line) => / agent cost /.test(line));
/** Both outputs of a run that fails. */
const failed = (work) => {
  try {
    work();
  } catch (error) {
    return error;
  }
  assert.fail("it did not fail");
};

test("with no --budget each agent is capped at 5 dollars, and --budget overrides it", () => {
  const f = one();
  f.run(["plan", "v1"]);
  assert.deepEqual(caps(f), ["5"]);
  f.run(["plan", "v1", "--budget", "12"]);
  assert.deepEqual(caps(f), ["5", "12"]);
  assert.match(failure(() => f.run(["nonsense"])), /\[--budget 5\]/);
});

test("the run prints what each agent cost, a review's two calls as one", () => {
  const f = setup([ticket(1, "a"), ticket(2, "b", { state: "needs-mockup", mockup: "missing" })], { 1: ["a", spec(1)] });
  assert.deepEqual(costs(f.run(["plan", "v1"])), ["plan agent cost $0.10"]);
  assert.deepEqual(costs(f.run(["mock", "v1"])), ["#2 mock agent cost $0.10"]);
  assert.deepEqual(costs(f.run(["build", "v1"])), ["#1 build agent cost $0.10", "#1 review agent cost $0.30"]);
});

test("the repair, commit and describe agents have their cost printed too", () => {
  const f = planned({ leaves: [1] });
  assert.match(failed(() => f.run(["build", "v1"])).stdout, /^#1 repair agent cost \$0\.10$/m);
  f.retell([ticket(1, "a")]);
  assert.match(f.run(["build", "v1"]), /^#1 commit agent cost \$0\.10$/m);
  const t = planned();
  mkdirSync(join(t.repo, ".github"));
  writeFileSync(join(t.repo, ".github/pull_request_template.md"), "## What changed\n");
  inRepo(t, "add", ".github");
  inRepo(t, "commit", "-qm", "template");
  inRepo(t, "push", "-q", "origin", "HEAD:main");
  assert.match(t.run(["build", "v1"]), /^#1 describe agent cost \$0\.10$/m);
});

test("an agent that did not finish has the cost it reported printed", () => {
  const f = one({ buildFails: "boom" });
  f.run(["plan", "v1"]);
  const error = failed(() => f.run(["build", "v1"]));
  assert.match(error.stdout, /^#1 build agent cost \$0\.10$/m);
  assert.match(error.stderr, /error_during_execution: boom/);
});

test("an API error is named by its cause, not as a success, and stderr is still shown", () => {
  const f = one({ apiError: "no such model" });
  f.run(["plan", "v1"]);
  const error = failed(() => f.run(["build", "v1"]));
  assert.match(error.stderr, /The agent did not finish: api_error 404: no such model\nstderr of the failed run/);
  assert.match(planBody(f, 1), /failed[^\n]*The agent did not finish: api_error 404/);
  assert.doesNotMatch(planBody(f, 1), /success|no such model|stderr of/);
});

test("a build stopped by the cap says so, and how to run again with a higher one", () => {
  const f = one({ capped: "build" });
  f.run(["plan", "v1"]);
  const error = failed(() => f.run(["build", "v1", "--model", "m"]));
  assert.match(error.stdout, /^#1 build agent cost \$5\.50$/m);
  assert.match(error.stderr, /#1: The agent was stopped by the --budget cap of \$5/);
  assert.match(error.stderr, /To resume, run again with a higher --budget: factory build v1 --model m --budget <more than 5>/);
  assert.match(planBody(f, 1), /failed[^\n]*stopped by the --budget cap of \$5/);
  assert.doesNotMatch(planBody(f, 1), /Reached maximum budget|--model/);
});

test("a plan or mock stopped by the cap names the command to run again", () => {
  const f = one({ capped: "plan" });
  const error = failed(() => f.run(["plan", "v1", "--max", "3", "--budget", "2"]));
  assert.match(error.stdout, /^plan agent cost \$5\.50$/m);
  assert.match(error.stderr, /stopped by the --budget cap of \$2[^]*Run again with a higher --budget: factory plan v1 --max 3 --budget <more than 2>/);
  const drawn = [ticket(1, "a", { state: "needs-mockup", mockup: "missing" })];
  const m = setup(drawn, {});
  m.run(["plan", "v1"]);
  m.retell(drawn, { capped: "mock" });
  assert.match(failure(() => m.run(["mock", "v1"])), /stopped by the --budget cap of \$5[^]*factory mock v1 --budget <more than 5>/);
});

test("a review capped while reporting costs its running total, and one not resumed its first call's", () => {
  for (const [more, cost] of [[{ capped: "report" }, "0.30"], [{ reviewCost: 10 }, "10.00"]]) {
    const f = one(more);
    f.run(["plan", "v1"]);
    const error = failed(() => f.run(["build", "v1"]));
    assert.deepEqual(costs(error.stdout).slice(1), [`#1 review agent cost $${cost}`]);
    assert.match(error.stderr, /stopped by the --budget cap[^]*Before that the agent said: reviewed[^]*factory build v1 --budget <more than 5>/);
  }
});
