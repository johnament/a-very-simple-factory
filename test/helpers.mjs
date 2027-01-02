// What the tests of the factory share: scratch repositories that the fake gh and claude work in
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseComment } from "../lib.mjs";

export const here = join(import.meta.dirname, "..");
// Scratch repositories must not take the person's git config: commit signing, say,
// hangs or fails. Git reads ~/.config/git/ignore and attributes unless core names
// other files, whatever GIT_CONFIG_GLOBAL says. Set here so that git, the factory and the fakes all inherit it.
export const gitConfig = join(mkdtempSync(join(tmpdir(), "factory-git-")), "config");
writeFileSync(gitConfig, "[user]\n\tname = t\n\temail = t@example.test\n[core]\n\texcludesFile = /dev/null\n\tattributesFile = /dev/null\n");
process.env.GIT_CONFIG_GLOBAL = gitConfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_ATTR_NOSYSTEM = "1";
// Nor the variables that point git at a repository or give it config. A hook sets GIT_DIR, say,
// and the scratch repositories' commits would then land in the person's.
for (const name of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).trim().split("\n")) delete process.env[name];
// Not one of those, but git copies its hooks into every repository it makes.
delete process.env.GIT_TEMPLATE_DIR;
// Nor the person's Claude setup, whose plugins and servers the factory reads
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "factory-claude-"));
export const ticket = (number, path, extra = {}) => ({ number, title: `Ticket ${number}`, state: "ready", reason: "", approach: "a", question: "", touches: [path], dependsOn: [], mockupWaits: "", mockup: "not-needed", approval: "", ...extra });
export const CANVAS = "https://claude.ai/artifact/TestCanvas123";
export const spec = (n) => `app/e2e/t${n}.spec.ts`;
export function setup(tickets, writes) {
  const root = mkdtempSync(join(tmpdir(), "factory-"));
  const repo = join(root, "repo");
  const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" });
  git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(root, "clone", "-q", "origin.git", "repo");
  const config = { tests: "^app/e2e/.*\\.spec\\.ts$", checks: [["true"]], rules: "docs/RULES.md" };
  const configure = (more) => writeFileSync(join(repo, "factory.config.json"), JSON.stringify({ ...config, ...more }));
  configure();
  writeFileSync(join(repo, ".gitignore"), ".factory/\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "start");
  git(repo, "push", "-q", "origin", "HEAD:main");
  const env = {
    ...process.env,
    FACTORY_CLAUDE: join(here, "test/fake-claude.mjs"),
    FACTORY_GH: join(here, "test/fake-gh.mjs"),
    FACTORY_PROJECT: "",
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    FAKE_SCENARIO: join(root, "scenario.json"),
    FAKE_PRS: join(root, "prs.json"),
    FAKE_LOG: join(root, "log"),
    FAKE_ISSUES: join(root, "issues.json"),
    FAKE_PROMPT: join(root, "prompt"),
  };
  writeFileSync(env.FAKE_SCENARIO, JSON.stringify({ tickets, writes, description: `Mockups: ${CANVAS}.` }));
  writeFileSync(env.FAKE_PRS, "[]");
  writeFileSync(env.FAKE_ISSUES, JSON.stringify({ labels: [], issues: {} }));
  writeFileSync(env.FAKE_LOG, "");
  mkdirSync(env.CLAUDE_CONFIG_DIR);
  chmodSync(env.FACTORY_CLAUDE, 0o755);
  chmodSync(env.FACTORY_GH, 0o755);
  const run = (args, more = {}, cwd = repo) => execFileSync("node", [join(here, "factory.mjs"), ...args], { cwd, env: { ...env, ...more }, encoding: "utf8", stdio: "pipe" });
  const prs = () => JSON.parse(readFileSync(env.FAKE_PRS, "utf8"));
  const log = () => readFileSync(env.FAKE_LOG, "utf8");
  const hub = () => JSON.parse(readFileSync(env.FAKE_ISSUES, "utf8"));
  const issue = (n) => hub().issues[n] ?? { labels: [], comments: [] };
  const reply = (n, body, authorAssociation = "MEMBER") => {
    const data = hub();
    (data.issues[n] ??= { labels: [], comments: [] }).comments.push({ body, authorAssociation, createdAt: new Date().toISOString() });
    writeFileSync(env.FAKE_ISSUES, JSON.stringify(data));
  };
  const retell = (tickets, more = {}) => writeFileSync(env.FAKE_SCENARIO, JSON.stringify({ tickets, writes, description: `Mockups: ${CANVAS}.`, ...more }));
  const prompt = () => readFileSync(env.FAKE_PROMPT, "utf8");
  const prompts = () => readFileSync(`${env.FAKE_PROMPT}.all`, "utf8").split("\n=== agent ===\n").slice(1);
  // Every run of claude, with its options and what it was given
  const calls = () => readFileSync(`${env.FAKE_PROMPT}.calls`, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  // The tools each agent was denied, as [step, tools]
  const denied = () => readFileSync(`${env.FAKE_PROMPT}.denied`, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const openPr = (headRefName) => writeFileSync(env.FAKE_PRS, JSON.stringify([...prs(), { number: 100 + prs().length, headRefName, baseRefName: "main", files: [] }]));
  const addPr = (pr) => writeFileSync(env.FAKE_PRS, JSON.stringify([...prs(), { number: 100 + prs().length, ...pr }]));
  const closePrs = () => writeFileSync(env.FAKE_PRS, "[]");
  // Merged on GitHub, with a merge commit on main
  const mergePr = (head) => {
    const at = (...a) => git(join(root, "origin.git"), ...a).trim();
    const oid = at("rev-parse", head);
    const merge = at("commit-tree", `${head}^{tree}`, "-p", "main", "-p", oid, "-m", `merge ${head}`);
    at("update-ref", "refs/heads/main", merge);
    writeFileSync(env.FAKE_ISSUES, JSON.stringify({ ...hub(), merged: [{ headRefName: head, headRefOid: oid, mergeCommit: { oid: merge } }] }));
    writeFileSync(env.FAKE_PRS, JSON.stringify(prs().filter((p) => p.headRefName !== head)));
  };
  const deleteLabel = (name) => writeFileSync(env.FAKE_ISSUES, JSON.stringify({ ...hub(), labels: hub().labels.filter((l) => l !== name) }));
  const created = () => hub().milestones ?? [];
  // The factory's plan comment on an issue, edited or deleted as a person would on GitHub
  const onPlan = (n, change) => {
    const data = hub();
    const { comments } = data.issues[n];
    const i = comments.findIndex((c) => c.body.startsWith("<!-- ticket-factory:plan -->"));
    assert.ok(i >= 0, `no plan comment on #${n}`);
    change(comments, i);
    writeFileSync(env.FAKE_ISSUES, JSON.stringify(data));
  };
  const editPlan = (n, from, to) =>
    onPlan(n, (comments, i) => {
      const body = comments[i].body.replace(from, to);
      assert.notEqual(body, comments[i].body, `${from} is not in the plan of #${n}`);
      comments[i].body = body;
    });
  const dropPlan = (n) => onPlan(n, (comments, i) => comments.splice(i, 1));
  /** What is hidden in the plan comment of an issue, and a way to change it. */
  const data = (n) => parseComment(issue(n).comments.find(isPlan).body).data;
  const editData = (n, change) => {
    const next = data(n);
    change(next);
    editPlan(n, /<!-- ticket-factory:data\n.*\n-->/, () => `<!-- ticket-factory:data\n${JSON.stringify(next)}\n-->`);
  };
  /** The comments on an issue other than the plan: its questions and replies. */
  const asked = (n) => issue(n).comments.filter((c) => !isPlan(c));
  /** The tickets planned for a milestone, or without one, in the order they were planned. */
  const planned = (folder = ".backlog") =>
    Object.keys(hub().issues)
      .filter((n) => issue(n).comments.some(isPlan))
      .map((n) => [Number(n), data(n)])
      .filter(([, d]) => (folder === ".backlog" ? d.backlog : d.milestone === folder))
      .sort(([, a], [, b]) => a.seq[0] - b.seq[0] || a.seq[1] - b.seq[1])
      .map(([n]) => n);
  /** Calls the fake gh without waiting, as parallel builds do. */
  const gh = (args) => promisify(execFile)(env.FACTORY_GH, args, { cwd: repo, env });
  /** A run left going while others work. It leads its own process group, so that it can be killed with its agents. */
  const start = (t, args, more = {}) => {
    const child = spawn("node", [join(here, "factory.mjs"), ...args], { cwd: repo, env: { ...env, ...more }, detached: true, stdio: "pipe" });
    const run = { out: "", running: true };
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => (run.out += d));
    const exited = new Promise((resolve) => child.on("close", (code) => ((run.running = false), resolve(code))));
    run.kill = () => (run.running && process.kill(-child.pid, "SIGKILL"), exited);
    run.finished = async () => {
      let timer;
      const late = new Promise((resolve) => (timer = setTimeout(resolve, 60_000, "still running")));
      assert.equal(await Promise.race([exited, late]), 0, run.out);
      clearTimeout(timer);
    };
    t.after(run.kill);
    return run;
  };
  /** Waits for a run to get somewhere. */
  const until = async (there, run) => {
    for (const deadline = Date.now() + 60_000; !there(); await new Promise((resolve) => setTimeout(resolve, 20))) {
      assert.ok(run.running && Date.now() < deadline, `the run never got there:\n${run.out}`);
    }
  };
  const releaseFile = (n) => `${env.FAKE_PROMPT}.release-${n}`;
  const atWork = (n, run) => until(() => existsSync(`${releaseFile(n)}.holding`), run);
  const release = (n) => writeFileSync(releaseFile(n), "");
  return { start, until, atWork, release, root, gh, data, editData, asked, planned, editPlan, dropPlan, repo, run, mergePr, created, openPr, addPr, closePrs, deleteLabel, prs, log, issue, reply, retell, prompt, prompts, calls, denied, configure };
}
export const branch = (n) => `factory/${n}-ticket-${n}`;
export const isPlan = (c) => c.body.startsWith("<!-- ticket-factory:plan -->");
export const asking = (question) => ticket(1, "a", { state: "needs-answer", question, reason: "not settled" });
// A backlog: issues with no milestone, planned without naming one
export const loose = (number, extra = {}) => ({ number, milestone: null, ...extra });
/** What plan printed after it said where the plan is. */
export const next = (out) => out.slice(out.indexOf("\n", out.indexOf("The plan: ")) + 1).trimEnd().split("\n").filter(Boolean);
export const failure = (work) => {
  try {
    work();
  } catch (error) {
    return error.stderr;
  }
  assert.fail("it did not fail");
};
/** The agents that ran, in order. */
export const steps = (f) => [...f.log().matchAll(/^step (\w+)/gm)].map((m) => m[1]).filter((step) => step !== "plan");
export const progress = (f, n) => f.data(n).progress.status;
// Planned in v1, then changed before the build
export function changedSincePlan(tickets, issues) {
  const writes = Object.fromEntries(tickets.map((t) => [t.number, [t.touches[0], spec(t.number)]]));
  const f = setup(tickets, writes);
  f.run(["plan", "v1"]);
  f.retell(tickets, { issues });
  return f;
}
export const backlog = (tickets, issues, writes = {}, more = {}) => {
  const f = setup(tickets, writes);
  f.tell = (tickets, issues, extra = {}) => f.retell(tickets, { issues, ...more, ...extra });
  f.tell(tickets, issues);
  // The issues the last planner was given
  f.given = () => JSON.parse(f.prompt().match(/<issues>\n(.*)\n<\/issues>/)[1]).map((i) => i.number);
  return f;
};
export const worktree = (f) => join(f.repo, "../repo-factory/1");
export const tickets = (...numbers) => numbers.map((n) => ticket(n, `f${n}`));
export const inTree = (f, ...args) => execFileSync("git", args, { cwd: worktree(f), encoding: "utf8", stdio: "pipe" }).trim();
/** Gives every step the project's own wording. */
export const override = (f) => {
  for (const step of STEPS) writeFileSync(join(f.repo, `${step}.md`), `Our own ${step} wording.\n`);
  f.configure({ prompts: Object.fromEntries(STEPS.map((s) => [s, `${s}.md`])), checks: [["sh", "-c", 'test -f "$MARK" || { touch "$MARK"; exit 1; }']], env: { MARK: join(f.repo, "../checked") } });
};
export const inRepo = (f, ...args) => execFileSync("git", args, { cwd: f.repo, stdio: "pipe" });
export const STEPS = ["plan", "mock", "build", "repair", "review"];
export const onOrigin = (f) => execFileSync("git", ["ls-remote", "origin", `refs/heads/${branch(1)}`], { cwd: f.repo, encoding: "utf8" }).split("\t")[0];
export const planned = (more = {}) => {
  const f = setup([ticket(1, "a")], { 1: ["a", spec(1)] });
  if (Object.keys(more).length) f.retell([ticket(1, "a")], more);
  f.run(["plan", "v1"]);
  return f;
};
/** A ticket built, checked, reviewed, described and pushed, whose pull request could not be opened. */
export const unopened = () => {
  const f = planned();
  assert.throws(() => f.run(["build", "v1"], { FAKE_NO_PR: "1" }), /502/);
  return f;
};
// The plan and progress of a ticket are kept in one comment on its issue

export const plans = (f, n) => f.issue(n).comments.filter(isPlan);
export const planBody = (f, n) => plans(f, n)[0].body;
