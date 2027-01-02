#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { byPriority, chain, groupTickets, isUnder, overlaps, pickBase, renderPlanMd } from "./lib.mjs";
import { loadConfig } from "./config.mjs";
import * as p from "./prompts.mjs";
import { agent, exec, gh, git } from "./run.mjs";

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    parallel: { type: "string", default: "3" },
    budget: { type: "string", default: "10" },
    model: { type: "string" },
    issue: { type: "string" },
    max: { type: "string" },
    label: { type: "string" },
    sort: { type: "string" },
    unplanned: { type: "boolean" },
    "dry-run": { type: "boolean", default: false },
  },
});
const [command, named] = positionals;
const usage = (message) => {
  console.error(message);
  process.exit(2);
};
// Which issues plan takes; build takes what was planned
const chosen = ["issue", "max", "label", "sort", "unplanned"].filter((name) => opts[name] !== undefined);
const count = (value) => value === undefined || /^[1-9]\d*$/.test(value);
if (
  !["plan", "mock", "build"].includes(command) ||
  (command === "mock" && !named) ||
  named === "" ||
  (command !== "plan" && chosen.length) ||
  !count(opts.issue) ||
  !count(opts.max) ||
  (opts.sort !== undefined && opts.sort !== "updated")
) {
  usage(`Usage: factory.mjs plan [<milestone>] [--issue n] [--max n] [--label name] [--sort updated] [--unplanned]
       factory.mjs mock <milestone>
       factory.mjs build [<milestone>]
All take [--parallel 3] [--budget 10] [--model m] [--dry-run]`);
}
if (opts.issue && (named || chosen.length > 1)) usage("--issue can't be combined with a milestone, --max, --label, --sort or --unplanned.");

// The project is the checkout it is run in, not wherever this script lives
const fail = (error) => {
  console.error(error.message);
  process.exit(1);
};
// Git's variables that choose a repository, as a hook sets GIT_DIR, would turn the commands of git, the
// agents and the checks away from the worktree each is run in. Its two that only carry config stay
const CONFIG = ["GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"];
const local = await git(process.cwd(), "rev-parse", "--local-env-vars").catch(fail);
for (const name of local.split("\n")) if (!CONFIG.includes(name)) delete process.env[name];
const root = await git(process.cwd(), "rev-parse", "--show-toplevel").catch(fail);
let config;
try {
  config = loadConfig(root);
} catch (error) {
  fail(error);
}
const { exclusive, remote } = config;
let milestonesRead;
const milestones = () => (milestonesRead ??= gh(root, "api", "--paginate", "--slurp", "repos/{owner}/{repo}/milestones?state=all&per_page=100").then((s) => JSON.parse(s).flat()));
const isTriage = (m) => m.title.toLowerCase() === config.triageMilestone.toLowerCase();
let triageRead;
const findTriage = async () => {
  let found = (await milestones()).find(isTriage);
  if (!found) {
    const title = config.triageMilestone;
    // No description: it would reach agents as the person's notes for the tickets in it
    const failed = await gh(root, "api", "repos/{owner}/{repo}/milestones", "-f", `title=${title}`).then(() => null, (error) => error);
    if (!failed) return title;
    // It may have been made since the milestones were read
    milestonesRead = undefined;
    found = (await milestones()).find(isTriage);
    if (!found) throw failed;
  }
  return found.state === "open" ? found.title : "";
};
/** The milestone a review files bugs in, made if there is none, or "" if there is none to use. Looked up once. */
const triageMilestone = () =>
  (triageRead ??= findTriage().catch((error) => {
    triageRead = undefined;
    console.log(`could not make the ${config.triageMilestone} milestone, so bugs found in review get none: ${error.message}`);
    return "";
  }));
/** The milestone named, by its number or else by its title in any case, as gh takes it. */
const lookUp = async (name) => {
  const list = await milestones();
  const found = list.find((m) => String(m.number) === name) ?? list.find((m) => m.title.toLowerCase() === name.toLowerCase());
  if (!found) throw new Error(`No milestone titled ${name}.`);
  return found;
};
// From here on it goes by its title, however it was named
const chosenMilestone = named === undefined ? undefined : await lookUp(named).catch(fail);
const milestone = chosenMilestone?.title;
// Without a milestone, plans are kept in a folder of their own
const dir = join(root, ".factory", milestone ?? ".backlog");
const trees = resolve(root, "..", `${basename(root)}-factory`);
const file = (name) => join(dir, name);
const read = (name, fallback) => (existsSync(file(name)) ? readFileSync(file(name), "utf8") : fallback);
mkdirSync(dir, { recursive: true });

const project = process.env.FACTORY_PROJECT ?? (await exec("hivemind", ["project"], { cwd: root }).then((s) => s.trim(), () => ""));
const memory = p.memoryNote(project, config);
const canvasLinks = (text) => [...new Set(text.match(/https:\/\/claude\.ai\/(?:code\/)?artifact\/[A-Za-z0-9-]+/g))];
/** A milestone's shared notes, and the mockup canvas they link to, or "". No milestone has neither. */
const readMilestone = async (name) => {
  const notes = name ? ((await milestones()).find((m) => m.title === name)?.description ?? "").trim() : "";
  const links = canvasLinks(notes);
  if (links.length > 1) throw new Error(`Milestone ${name} links to more than one canvas: ${links.join(", ")}. Leave one.`);
  return { notes, canvas: links[0] ?? "" };
};
const run = async ({ prompt, milestone: name = milestone, ...more }) => {
  const { notes } = await readMilestone(name);
  return agent({ cwd: root, budget: opts.budget, model: opts.model, prompt: prompt + memory + p.milestoneNotes(notes), ...more });
};
// Anyone may comment on an issue, so only the team's words reach an agent
const TEAM = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
// The factory posts from the person's account, so it marks what it wrote
const MARK = "<!-- ticket-factory:question -->";
const FIELDS = "number,title,body,comments,labels";
const teamComments = (comments) =>
  comments.filter((c) => TEAM.has(c.authorAssociation)).map((c) => ({ from: c.body.includes(MARK) ? "factory" : c.body.includes(p.NOTE) ? "review" : "team", body: c.body, at: c.createdAt }));
const teamOnly = (i) => ({ ...i, labels: i.labels.map((l) => l.name), comments: teamComments(i.comments) });
const view = async (number) => teamOnly(JSON.parse(await gh(root, "issue", "view", String(number), "--json", `${FIELDS},milestone,state,url`)));
/** The issue as it stands, or undefined if there is none by that number any more. */
const find = (number) =>
  view(number).catch((error) => {
    if (!error.message.includes("Could not resolve")) throw error;
  });
const unnoted = (issue) => ({ ...issue, comments: issue.comments.filter((c) => c.from !== "review") });
/** What is recorded of an issue's title and body, to tell whether they are still what was planned. */
const textHash = ({ title, body }) => createHash("sha256").update(JSON.stringify([title, body])).digest("hex");
/** What a build started from: the issue's text and what the team has said on it. */
const builtFrom = (issue) =>
  createHash("sha256").update(JSON.stringify([textHash(issue), issue.comments.filter((c) => c.from === "team").map((c) => c.body)])).digest("hex");
const issues = async () => {
  if (opts.issue) {
    // Naming an issue vouches for it, whoever opened it
    const issue = await view(opts.issue);
    if (issue.state !== "OPEN" || issue.url.includes("/pull/")) throw new Error(`#${opts.issue} is not an open issue.`);
    return [issue];
  }
  const search = [
    !milestone && "no:milestone",
    opts.sort && "sort:updated-desc",
    ...(opts.unplanned ? Object.keys(LABELS).map((name) => `-label:${name}`) : []),
  ].filter(Boolean);
  const args = [
    // gh reads an all-digit value as a number, so a title that is one has to be given as its number
    ...(milestone ? ["--milestone", /^\d+$/.test(milestone) ? String(chosenMilestone.number) : milestone] : []),
    // Outsiders can open issues but not set a milestone, so without one only your own are taken
    ...(!milestone || opts.label ? ["--author", "@me"] : []),
    ...(opts.label ? ["--label", opts.label] : []),
    ...(search.length ? ["--search", search.join(" ")] : []),
  ];
  // A finished ticket has no label either, so with --unplanned it is left out here. Ask for enough
  // more that they take none of the places
  const finished = opts.unplanned ? done() : new Set();
  const limit = Number(opts.max ?? 100);
  const list = JSON.parse(await gh(root, "issue", "list", ...args, "--state", "open", "--limit", String(limit + finished.size), "--json", FIELDS));
  return list.filter((i) => !finished.has(i.number)).slice(0, limit).map(teamOnly);
};
const openPrs = async () => JSON.parse(await gh(root, "pr", "list", "--state", "open", "--limit", "100", "--json", "number,headRefName,baseRefName,files"));
/** The same pull requests, each renamed file listed under both its paths. A call each, so only for the overlap check. */
const withOldPaths = (prs) =>
  // gh lists only the new path of a rename; the REST file list has the old one too
  Promise.all(prs.map(async (pr) => {
    const pages = JSON.parse(await gh(root, "api", "--paginate", "--slurp", `repos/{owner}/{repo}/pulls/${pr.number}/files?per_page=100`));
    const old = pages.flat().filter((f) => f.status === "renamed").map((f) => ({ path: f.previous_filename }));
    return { ...pr, files: [...pr.files, ...old] };
  }));
/** A milestone name quoted, if need be, so that a shell reads it as one word. */
const quoted = (name) => (/^[\w.-]+$/.test(name) ? name : `'${name.replaceAll("'", `'\\''`)}'`);
const plan = () => {
  const text = read("plan.json");
  if (!text) throw new Error(`No plan yet. Run: factory.mjs plan${named ? ` ${quoted(named)}` : ""}`);
  return JSON.parse(text).tickets;
};

const READY = "ready-to-build";
// Each label, with the ticket state it marks
const LABELS = {
  "needs-answer": { state: "needs-answer", description: "A question is open on this issue" },
  "needs-mockup": { state: "needs-mockup", description: "Waiting for an approved mockup" },
  [READY]: { state: "ready", description: "No open question or missing mockup" },
};

const ensureLabels = async () => {
  for (const [name, { description }] of Object.entries(LABELS)) await gh(root, "label", "create", name, "--description", description, "--force");
};
const ask = (number, question) =>
  gh(root, "issue", "comment", String(number), "--body", `${MARK}\n**The ticket factory needs an answer before this can be picked up:**\n\n${question}\n\nReply here; the next \`plan\` run reads it.`);

/** Whether a ticket has an open pull request, whatever its title was when it was opened. */
const hasPr = (prs, number) => prs.some((pr) => pr.headRefName.startsWith(`factory/${number}-`));

/** Puts each open question on its issue, and labels what each ticket waits for. */
async function report(tickets, all) {
  const dry = opts["dry-run"];
  if (!dry) await ensureLabels();
  const prs = await openPrs();
  for (const t of tickets) {
    const issue = all.find((i) => i.number === t.number);
    if (!issue) continue;
    const question = t.question || t.reason;
    const last = issue.comments.findLastIndex((c) => c.from === "factory");
    const replied = issue.comments.slice(last + 1).some((c) => c.from === "team");
    // Ask once. Ask again only when a reply left something open and the question moved on
    if (t.state === "needs-answer" && (last < 0 || (replied && !issue.comments[last].body.includes(question)))) {
      if (dry) console.log(`Would comment on #${t.number}: ${question}`);
      else {
        await ask(t.number, question);
        console.log(`#${t.number}: question posted`);
      }
    }
    const names = Object.keys(LABELS);
    // Work that is finished, or already has a pull request, isn't waiting to be started
    const started = state[t.number]?.status === "done" || hasPr(prs, t.number);
    // mock draws nothing for finished work, so nothing would take that label off again
    const finished = state[t.number]?.status === "done";
    const wanted = (n) => t.state === LABELS[n].state && !(n === READY && started) && !(n === "needs-mockup" && finished);
    const add = names.filter((n) => wanted(n) && !issue.labels.includes(n));
    const remove = names.filter((n) => !wanted(n) && issue.labels.includes(n));
    if (!add.length && !remove.length) continue;
    if (dry) console.log(`Would label #${t.number}: ${[...add.map((n) => `+${n}`), ...remove.map((n) => `-${n}`)].join(" ")}`);
    else await gh(root, "issue", "edit", String(t.number), ...add.flatMap((n) => ["--add-label", n]), ...remove.flatMap((n) => ["--remove-label", n]));
  }
}

/** Whether an issue is in the milestone this run was given. */
const isIn = (issue) => issue.milestone?.title === milestone;
/** Why there is nothing to work on, given what `find` returned, or false. */
const shut = (issue) => issue?.state !== "OPEN" && (issue ? "closed" : "no such issue");
const LEFT = `no longer in milestone ${milestone}`;

/** Why a ticket's issue can't be given to an agent that can edit code, or false: anyone may have edited it. */
const unvetted = (ticket, issue) => {
  if (ticket.hash === textHash(issue)) return false;
  // A plain plan doesn't see every backlog ticket, so name the issue
  const again = `run: factory.mjs plan ${named ? quoted(named) : `--issue ${ticket.number}`}`;
  return ticket.hash ? `its title or body changed since it was planned; read the edit, then ${again}` : `the plan has no record of its text; ${again}`;
};

/** Every ticket in every folder's plan. */
const allPlans = () =>
  readdirSync(join(root, ".factory"), { recursive: true })
    .filter((path) => basename(path) === "plan.json")
    .flatMap((path) => JSON.parse(readFileSync(join(root, ".factory", path), "utf8")).tickets);

/**
 * A finished ticket as it was built, whichever folder's plan it was read from: plans have no time, so an old
 * one could otherwise win. A record made before the ticket was kept with it has the plan of the folder that
 * recorded it. Any other ticket is as given.
 */
const asBuilt = (t) => {
  const record = state[t.number];
  if (record?.status !== "done") return t;
  if (record.ticket) return record.ticket;
  const path = join(root, ".factory", recordedIn[t.number], "plan.json");
  const planned = existsSync(path) && JSON.parse(readFileSync(path, "utf8")).tickets.find((o) => o.number === t.number);
  return planned || t;
};

/** What any folder planned for the finished tickets, or their build recorded. */
const finishedPlans = () => {
  const finished = done();
  return [...allPlans().filter((t) => finished.has(t.number)), ...[...finished].flatMap((n) => state[n].ticket ?? [])];
};

const APPROVALS = join(root, ".factory", "approvals.json");
/** Every approval any plan has recorded. Kept apart from the plans, as a later plan drops closed tickets. */
const recordedApprovals = (tickets = []) => {
  const kept = existsSync(APPROVALS) ? JSON.parse(readFileSync(APPROVALS, "utf8")) : [];
  const planned = [...allPlans(), ...tickets].filter((t) => t.approval).map((t) => ({ issue: t.number, approval: t.approval }));
  return [...new Map([...kept, ...planned].map((a) => [JSON.stringify(a), a])).values()];
};

/** Tickets planned earlier that this run didn't look at, and that are still to be done here. */
async function carryOver(seen) {
  const carried = [];
  // A finished ticket is listed by each plan that has it, and by its record
  const looked = new Set(seen.map((i) => i.number));
  // A partial run may not take a finished ticket. One built elsewhere and moved into this milestone is in
  // no earlier plan of it, and a new ticket may still depend on it
  const elsewhere = milestone ? finishedPlans() : [];
  for (const t of [...JSON.parse(read("plan.json", '{"tickets":[]}')).tickets, ...elsewhere]) {
    if (looked.has(t.number)) continue;
    looked.add(t.number);
    const issue = await find(t.number);
    if (issue?.state === "OPEN" && (!milestone || isIn(issue))) carried.push(asBuilt(t));
  }
  return carried;
}

/** Puts each ticket that has no milestone into the one the planner matched. */
async function assign(tickets, all, open) {
  for (const t of tickets) {
    if (all.find((i) => i.number === t.number).milestone) continue;
    if (!open.some((m) => m.title === t.milestone)) console.log(`#${t.number}: not put into a milestone; none is similar enough`);
    else if (opts["dry-run"]) console.log(`Would assign #${t.number} to milestone ${t.milestone}`);
    else {
      await gh(root, "issue", "edit", String(t.number), "--milestone", t.milestone);
      console.log(`#${t.number}: assigned to milestone ${t.milestone}`);
    }
  }
}

/** A milestone as it can be typed after a command. gh's rule: an all-digit value is read as a number. */
const typed = ({ title, number }) => quoted(/^\d+$/.test(title) ? String(number) : title);

/** Which tickets to do first, which to close and which to do along with each other. */
function advice(tickets, prs) {
  const numbers = new Set(tickets.map((t) => t.number));
  let together = [];
  for (const t of tickets) {
    const linked = [t.number, ...(t.together ?? []).filter((n) => numbers.has(n))];
    if (linked.length < 2) continue;
    const joined = together.filter((set) => linked.some((n) => set.has(n)));
    together = [...together.filter((set) => !joined.includes(set)), new Set([...joined.flatMap((set) => [...set]), ...linked])];
  }
  return [
    ...tickets
      .filter((t) => t.priority === "high" && !t.worthClosing && !hasPr(prs, t.number))
      .map((t) => {
        const after = t.dependsOn.filter((d) => numbers.has(d)).map((d) => `#${d}`);
        return `Work on first: #${t.number} (${t.priorityReason})${after.length ? `, after ${after.join(", ")}` : ""}`;
      }),
    ...tickets.filter((t) => t.worthClosing).map((t) => `Worth closing: #${t.number} (${t.worthClosing})`),
    ...together.map((set) => `Best done together: ${[...set].sort((a, b) => a - b).map((n) => `#${n}`).join(", ")}`),
  ];
}

/** What the person can do next about the planned tickets, a line for each thing, naming them. */
async function nextSteps(planned, seen) {
  const finished = done();
  const prs = await openPrs();
  // Each line, with the tickets it applies to
  const answer = new Map();
  const mock = new Map();
  const waits = [];
  const edited = [];
  const ready = [];
  const add = (lines, line, number) => lines.set(line, [...(lines.get(line) ?? []), `#${number}`]);
  const unfinished = byPriority(planned.filter((t) => !finished.has(t.number)));
  for (const t of unfinished) {
    // A backlog ticket may have been given a milestone. One this run didn't look at may have been edited
    // since, and a backlog one given a question
    const looked = seen.some((i) => i.number === t.number);
    const issue = milestone && looked ? undefined : await find(t.number);
    const labelled = !milestone && !looked && issue?.labels.find((n) => n === "needs-answer" || n === "needs-mockup");
    const ticketState = labelled || t.state;
    const its = milestone ? chosenMilestone : issue?.milestone;
    const name = its && typed(its);
    let again = `factory plan ${name}`;
    // A plain plan reads only your issues that have no milestone, and not always all of those
    if (!milestone) {
      const byNumber = `factory plan --issue ${t.number}`;
      again = name ? `${again} (or ${byNumber})` : looked && !opts.issue ? "factory plan" : byNumber;
    }
    // build and mock skip a ticket whose text is not what was planned
    const replan = () => edited.push(`#${t.number}: ${t.hash ? "its title or body changed since it was planned; read the edit, then" : "the plan has no record of its text;"} run: ${again}`);
    if (ticketState === "needs-answer") {
      add(answer, again, t.number);
    } else if (ticketState === "needs-mockup" && t.mockupWaits) waits.push(`#${t.number} waits for its mockup: ${t.mockupWaits}`);
    else if (ticketState === "needs-mockup" && milestone && !looked && t.hash !== textHash(issue)) replan();
    else if (ticketState === "needs-mockup") {
      const target = name ?? "<milestone>";
      let first = `run factory mock ${target}`;
      if (!its) first = `put it in a milestone whose description has the canvas link, then run factory plan ${target} and factory mock ${target}`;
      else {
        if (!milestone) first = `run factory plan ${target}, then factory mock ${target}`;
        // null: two links or more, which are as unusable as none
        const { canvas } = await readMilestone(its.title).catch(() => ({ canvas: null }));
        const fix = canvas === null ? "leave only one canvas link in" : !canvas && "add the canvas link to";
        if (fix) first = `${fix} the description of milestone ${its.title}, then ${first}`;
      }
      add(mock, `${first}, approve each board with a comment on the canvas or comment on its issue that its boards are approved, then run factory plan ${target}`, t.number);
    } else if (ticketState === "ready" && !hasPr(prs, t.number) && !t.dependsOn.some((d) => !finished.has(d) && planned.some((o) => o.number === d))) {
      if (looked || t.hash === textHash(issue)) ready.push(`#${t.number}`);
      else replan();
    }
  }
  return [
    ...advice(unfinished, prs),
    ...[...answer].map(([again, numbers]) => `Answer on ${numbers.join(", ")}, then run: ${again}`),
    ...[...mock].map(([steps, numbers]) => `Mockups needed for ${numbers.join(", ")}: ${steps}`),
    ...waits,
    ...edited,
    ...(ready.length ? [`Ready: ${ready.join(", ")}. Run: factory build${milestone ? ` ${typed(chosenMilestone)}` : ""}`] : []),
  ];
}

async function makePlan() {
  const all = await issues();
  // A run that may not see every ticket keeps the rest of the earlier plan
  const partial = !milestone || opts.max || opts.label || opts.unplanned;
  if (partial && !all.length) return console.log("No issues to plan.");
  // A named issue already in a milestone is planned with its notes and canvas
  const name = milestone ?? (opts.issue ? all[0].milestone?.title : undefined);
  const { canvas } = await readMilestone(name);
  const carried = partial ? await carryOver(all) : [];
  const earlier = carried.map(({ number, title, touches, dependsOn, priority }) => ({ number, title, touches, dependsOn, priority }));
  const open = milestone ? null : (await milestones()).filter((m) => m.state === "open" && !isTriage(m)).map(({ title, description }) => ({ title, description }));
  const prompt = p.planPrompt({ issues: JSON.stringify(all), canvas, milestones: open && JSON.stringify(open), earlier: earlier.length && JSON.stringify(earlier), config });
  const result = await run({ prompt, schema: p.PLAN_SCHEMA, readOnly: true, milestone: name });
  const { canvasRead } = result;
  // Only what it was given: issue text must not be able to add another issue to the build
  const tickets = result.tickets.filter((t) => all.some((i) => i.number === t.number));
  // Without the canvas, mockup approvals are guesswork
  if (canvas && !canvasRead) throw new Error("The planning agent could not read the canvas. Nothing was written or posted.");
  for (const t of tickets) {
    // Nothing is built from a mockup that isn't approved, whatever state the agent gave
    const waiting = t.mockup === "missing" || t.mockup === "drawn";
    if (waiting && t.state === "ready") Object.assign(t, { state: "needs-mockup", reason: `mockup ${t.mockup}` });
    if (!waiting && t.state === "needs-mockup") Object.assign(t, { state: "ready", reason: "" });
  }
  // Of the text the planner was given. Carried tickets keep theirs, as nobody has looked at their issues since
  for (const t of tickets) t.hash = textHash(all.find((i) => i.number === t.number));
  const planned = [...carried, ...tickets];
  // Each of a pair names the other, and neither names itself or one no longer planned
  const along = (t) => planned.filter((o) => o !== t && (t.together?.includes(o.number) || o.together?.includes(t.number))).map((o) => o.number);
  for (const [t, together] of planned.map((t) => [t, along(t)])) if (t.together || together.length) t.together = together;
  // Before the plan is rewritten, so that what the old one recorded is kept too
  const approvals = recordedApprovals(tickets);
  if (approvals.length) writeFileSync(APPROVALS, JSON.stringify(approvals, null, 2));
  writeFileSync(file("plan.json"), JSON.stringify({ tickets: planned }, null, 2));
  writeFileSync(file("plan.md"), renderPlanMd(planned, exclusive));
  await report(tickets, all);
  if (!milestone) await assign(tickets, all, open);
  console.log(`The plan: ${file("plan.md")}`);
  for (const line of await nextSteps(planned, all)) console.log(line);
}

/**
 * What may approve a board of this canvas apart from the canvas and the ticket's own issue: the team's
 * comments on the other issues of every milestone that links to it, and what any plan recorded. No other
 * text of those issues is taken, as the agent that reads this can edit code.
 */
async function otherApprovals(canvas, number) {
  // By its id, as one canvas has two forms of link
  const sharing = (await milestones()).filter((m) => canvasLinks(m.description ?? "").some((link) => basename(link) === basename(canvas)));
  const comments = [];
  for (const { title, number: id } of sharing) {
    // gh reads an all-digit value as a number
    const name = /^\d+$/.test(title) ? String(id) : title;
    const list = JSON.parse(await gh(root, "issue", "list", "--milestone", name, "--state", "all", "--limit", "100000", "--json", "number,comments"));
    for (const issue of list) {
      if (issue.number === number) continue;
      // A list carries only the first 100 comments of an issue
      const all = issue.comments.length < 100 ? teamComments(issue.comments) : (await view(issue.number)).comments;
      const team = all.filter((c) => c.from === "team").map(({ body, at }) => ({ body, at }));
      if (team.length) comments.push({ issue: issue.number, comments: team });
    }
  }
  const recorded = recordedApprovals();
  return comments.length || recorded.length ? JSON.stringify({ comments, recorded }) : "";
}

async function makeMockups() {
  const { canvas } = await readMilestone(milestone);
  // One at a time: they all write to the same canvas
  for (const ticket of plan().filter((t) => t.state === "needs-mockup")) {
    // Looked up by number, as it may have been closed or moved since the plan
    const found = await find(ticket.number);
    const skip = (done().has(ticket.number) && "already built") || shut(found) || (!isIn(found) && LEFT) || unvetted(ticket, found);
    if (skip) console.log(`#${ticket.number} skipped: ${skip}`);
    else if (ticket.mockupWaits) console.log(`#${ticket.number} waits: ${ticket.mockupWaits}`);
    else if (!canvas) throw new Error(`Add the canvas link to the description of milestone ${milestone}.`);
    else if (opts["dry-run"]) console.log(`Would draw or revise the mockup for #${ticket.number}`);
    else {
      const approvals = await otherApprovals(canvas, ticket.number);
      const prompt = p.mockPrompt({ ticket, issue: JSON.stringify(unnoted(found)), approvals, canvas, config });
      const { boards, canvasRead } = await run({ prompt, schema: p.MOCK_SCHEMA, draws: true });
      if (!canvasRead) throw new Error(`#${ticket.number}: the agent could not read the canvas`);
      if (!boards.length) console.log(`#${ticket.number}: no board changed`);
      else console.log(`#${ticket.number}: review ${boards.join(", ")}. Approve each board with a comment on the canvas, or comment on issue #${ticket.number} that its boards are approved`);
    }
  }
}

// Only one group at a time may touch shared git state or publish
let queue = Promise.resolve();
const locked = (work) => {
  const result = queue.then(work);
  queue = result.catch(() => {});
  return result;
};

// Each folder records what it built. A ticket can move between them, so read all, and the latest record wins
const own = JSON.parse(read("state.json", "{}"));
const state = { ...own };
// The folder under .factory/ each record came from
const recordedIn = Object.fromEntries(Object.keys(own).map((number) => [number, milestone ?? ".backlog"]));
for (const path of readdirSync(join(root, ".factory"), { recursive: true })) {
  if (basename(path) !== "state.json") continue;
  for (const [number, record] of Object.entries(JSON.parse(readFileSync(join(root, ".factory", path), "utf8")))) {
    if (!state[number] || (record.at ?? 0) > (state[number].at ?? 0)) [state[number], recordedIn[number]] = [record, dirname(path)];
  }
}
const save = (number, patch) => {
  state[number] = own[number] = { ...state[number], ...patch, at: Date.now() };
  writeFileSync(file("state.json"), JSON.stringify(own, null, 2));
};

/** The numbers of the tickets recorded as finished. */
const done = () => new Set(Object.entries(state).filter(([, s]) => s.status === "done").map(([n]) => Number(n)));

const each = async (list, tree, env) => {
  for (const [cmd, ...args] of list) await exec(cmd, args, { cwd: join(tree, config.app), env });
};

const laneEnv = (lane) => ({
  ...config.env,
  ...Object.fromEntries(Object.entries(config.ports).map(([name, port]) => [name, String(port + lane * 100)])),
});

/** The steps of a build, in order. Each is recorded with the commit it was done on. */
const DONE = ["built", "checked", "reviewed", "described", "pushed"];

const branchName = (t) => `factory/${t.number}-${t.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40)}`;

/** Stops the run, with git's error, if the person's commit settings can't make a commit now: a locked signing key, say. */
async function canCommit() {
  const signs = await git(root, "config", "--type=bool", "--get", "commit.gpgsign").catch(() => "false");
  // commit-tree moves no branch, and signs only when told to
  await git(root, "commit-tree", ...(signs === "true" ? ["-S"] : []), "-m", "factory: can a commit be made?", "HEAD^{tree}").catch((error) => {
    throw new Error(`Cannot make a commit, so nothing was built:\n${error.message}`);
  });
}

/** Why a ticket stopped, where its work is, what the last agent said and how to carry on. */
function stopped(ticket, error, said) {
  const tree = join(trees, String(ticket.number));
  const branch = state[ticket.number]?.branch;
  const command = `factory build${milestone ? ` ${typed(chosenMilestone)}` : ""}`;
  // Without a milestone build skips a ticket labelled needs-answer, so plan has to take the label off
  const answer = `answer on #${ticket.number}, then run: ${milestone ? "" : `factory plan --issue ${ticket.number}, then `}${command}`;
  return [
    `#${ticket.number}: ${error.message}`,
    ...(said ? [`  The ${said.agent} agent said: ${said.summary}`] : []),
    ...(existsSync(tree) ? [`  Worktree: ${tree}${branch ? ` (branch ${branch})` : ""}`] : []),
    `  To resume, ${error.question ? answer : `fix the cause, then run: ${command}`}`,
  ].join("\n");
}

/** The reason the work isn't ready to publish, or null. */
async function problem(tree, since, env) {
  if (await git(tree, "status", "--porcelain")) return "There are uncommitted changes.";
  // Only added or modified files count: not a deletion, nor a rename that changes nothing. Blob ids say
  // which, as git scores a rename R100 even when its lines were reordered.
  // -M, so that diff.renames can't list a rename as an addition. With -z, as git otherwise quotes a path
  // with non-ASCII characters, each change is its metadata, then its path, or both paths of a rename
  const fields = (await git(tree, "diff", "--raw", "-M", "-z", `${since}...HEAD`)).split("\0").filter(Boolean);
  const changed = [];
  while (fields.length) {
    const [, , before, after, status] = fields.shift().split(" ");
    const renamed = status.startsWith("R");
    const path = fields.splice(0, renamed ? 2 : 1).at(-1);
    if (status !== "D" && !(renamed && before === after)) changed.push(path);
  }
  const test = new RegExp(config.tests);
  if (!changed.some((f) => test.test(f))) return `No ${config.testName} was added or changed.`;
  return each(config.checks, tree, env).then(() => null, (error) => error.message);
}

async function buildTicket(ticket, previous, issue, env, said) {
  // A backlog ticket put in a milestone since gets that milestone's notes and canvas
  const name = milestone ?? issue.milestone?.title;
  const { canvas } = await readMilestone(name);
  const tree = join(trees, String(ticket.number));
  // A leftover worktree stays on the branch it was made with, whatever a later plan calls the ticket
  const branch = (existsSync(tree) && state[ticket.number]?.branch) || branchName(ticket);
  // The label may not exist in the repository yet, so only take off one the issue has
  // A label left behind is no reason to fail a finished ticket
  const unready = async () => {
    if (!issue.labels.includes(READY)) return;
    await gh(root, "issue", "edit", String(ticket.number), "--remove-label", READY).catch((error) =>
      console.log(`#${ticket.number}: could not remove the ${READY} label: ${error.message}`),
    );
  };

  // The open pull requests of the tickets it depends on, whose code its branch has to hold. Also by name,
  // for one this checkout has no record of
  const openFor = (prs, d) => prs.filter((pr) => pr.headRefName === state[d]?.branch || pr.headRefName.startsWith(`factory/${d}-`)).map((pr) => pr.headRefName);
  const needed = (prs) => ticket.dependsOn.flatMap((d) => openFor(prs, d));
  /** A stack cut before a dependency was merged hasn't its code, though the base branch has. */
  const holdsMerged = async (prs, target) => {
    const merged = ticket.dependsOn.filter((d) => state[d]?.branch && !openFor(prs, d).length);
    if (target === config.base || !merged.length) return;
    await git(root, "fetch", "-q", remote);
    const within = (oid) => git(root, "merge-base", "--is-ancestor", oid, `${remote}/${target}`).then(() => true, () => false);
    for (const d of merged) {
      const [pr] = JSON.parse(await gh(root, "pr", "list", "--state", "merged", "--head", state[d].branch, "--json", "headRefOid,mergeCommit"));
      // Its own commits are there if the stack was built on it; the merge, if the stack was updated since
      if (pr && !(await within(pr.headRefOid)) && !(await within(pr.mergeCommit.oid))) {
        throw new Error(`#${d} is merged, but ${target} doesn't hold it. Update or merge that stack first.`);
      }
    }
  };
  const pick = async (prs, files, forced) => {
    const required = needed(prs);
    const target = pickBase(prs, files, forced, config);
    if (target) {
      await holdsMerged(prs, target);
      return target;
    }
    const apart = required.length && !pickBase(prs, [], required, config);
    const clash = apart ? "depends on work in separate stacks" : required.length ? "depends on one stack of open pull requests and overlaps another" : "overlaps two separate stacks";
    throw new Error(`It ${clash}${apart || !required.length ? " of open pull requests" : ""}. Merge one first.`);
  };

  const started = await locked(async () => {
    const prs = await openPrs();
    // It may have been opened under the recorded name, before a later plan retitled the ticket
    const open = prs.find((pr) => [branch, state[ticket.number]?.branch].includes(pr.headRefName));
    if (open) return { published: open.headRefName };
    if (existsSync(tree)) {
      if (!state[ticket.number]?.baseSha) throw new Error(`${tree} already exists and there is no record of it. Look at it, then move it away.`);
      return state[ticket.number];
    }
    // previous only carries on the group's stack, so a dependency comes before it
    const required = needed(prs);
    const carry = prs.some((pr) => pr.headRefName === previous) && required.every((r) => r === previous || isUnder(prs, r, previous, config.base));
    const base = await pick(prs, ticket.touches, [...required, ...(carry ? [previous] : [])]);
    await git(root, "fetch", "-q", remote);
    await git(root, "worktree", "add", "-q", "-b", branch, tree, `${remote}/${base}`);
    // Nothing an earlier worktree got done holds for this one
    const record = { status: "building", branch, base, baseSha: await git(tree, "rev-parse", "HEAD"), step: undefined, pushed: undefined };
    save(ticket.number, record);
    return record;
  });
  if (started.published) {
    await unready();
    return save(ticket.number, { status: "done", branch: started.published, ticket: state[ticket.number]?.ticket ?? ticket });
  }

  let { base, baseSha } = started;
  // What the agent builds from. Saved now, as this may stop with the pull request already open
  save(ticket.number, { ticket });
  const on = await git(tree, "branch", "--show-current");
  if (on !== branch) throw new Error(`The worktree is on ${on || "no branch"}, not ${branch}. Finish what is under way there, or switch back.`);
  const head = () => git(tree, "rev-parse", "HEAD");
  const status = () => git(tree, "status", "--porcelain");
  // How far an earlier run got. Looked at before setup, which may write files
  const record = state[ticket.number];
  const text = builtFrom(issue);
  const now = { head: await head(), pending: await status() };
  // An edited issue, or one the team has since commented on, is built again
  let reached = record.text === text ? DONE.indexOf(record.step) : -1;
  // A step counts only for the commit it ran on, with nothing pending on top
  if (reached > 0 && (record.head !== now.head || now.pending)) reached = 0;
  if (reached === 0 && now.head === baseSha && !now.pending) reached = -1;
  const did = (step) => reached >= DONE.indexOf(step);
  const mark = async (step, more) => save(ticket.number, { step, text, head: await head(), ...more });
  await each(config.setup, tree, env);
  // The copy that was compared with the plan's hash. Agents that can edit code get this one and no other
  // A review's note is in nobody's words that were checked, so only the planner sees it
  const vetted = JSON.stringify(unnoted(issue));
  const work = (prompt, schema, more) => run({ cwd: tree, env, prompt, schema, milestone: name, ...more });
  /** Keeps what an agent that can change the work reported, to be shown if the ticket stops. */
  const heard = (agent, summary) => {
    if (!summary) return;
    said[ticket.number] = { agent, summary };
    save(ticket.number, { said: said[ticket.number] });
  };

  let built = record.built;
  if (!did("built")) {
    built = await work(p.buildPrompt({ ticket, issue: vetted, lastFailure: started.reason, canvas, config }), p.BUILD_SCHEMA);
    heard("build", built.summary);
    if (built.questions.length) {
      const question = built.questions.join("\n");
      await ensureLabels();
      await ask(ticket.number, question);
      await gh(root, "issue", "edit", String(ticket.number), "--add-label", "needs-answer", "--remove-label", READY);
      throw Object.assign(new Error(`Needs your answer, asked on the issue: ${question}`), { question });
    }
    const uncommitted = await status();
    // A summary written with work still to be committed is out of date once it is
    built = { summary: built.summary, testSeenFailing: built.testSeenFailing, stale: uncommitted !== "" };
    // Kept even with nothing to show for it, as a repair may yet do the work. Then too the next run builds again
    save(ticket.number, { built });
    if ((await head()) !== baseSha || uncommitted) await mark("built");
  } else {
    if (record.head !== now.head || now.pending) {
      built = { ...built, stale: true };
      save(ticket.number, { built });
    }
    if (now.pending) {
      heard("commit", (await work(p.commitPrompt({ ticket, issue: vetted }), p.COMMIT_SCHEMA)).committed);
      // No other agent is given these: it would be told to commit them, and one may be a secret
      const left = await status();
      if (left) throw new Error(`The commit agent left these uncommitted:\n${left}\nCommit, ignore or move them.`);
    }
  }

  let repairs = 1;
  const check = async () => {
    let failure = await problem(tree, baseSha, env);
    if (failure && repairs--) {
      heard("repair", (await work(p.repairPrompt({ ticket, issue: vetted, failure, config }), p.REPAIR_SCHEMA)).summary);
      failure = await problem(tree, baseSha, env);
    }
    if (failure) throw new Error(failure);
  };
  if (!did("checked")) {
    await check();
    await mark("checked");
  }
  let { findings, summary } = record;
  if (!did("reviewed")) {
    const triageTitle = await triageMilestone();
    // Not the milestone being built, which its bugs would refill
    const triage = name && isTriage({ title: name }) ? "" : triageTitle;
    const others = JSON.stringify(await openIssues(ticket.number));
    ({ findings, summary } = await work(p.reviewPrompt({ ticket, issue: vetted, base: baseSha, triage, others, config }), p.REVIEW_SCHEMA));
    heard("review", findings);
    await check();
    await mark("reviewed", { findings, summary });
  }
  let description = record.body;
  if (!did("described")) {
    description = await describe(ticket, tree, built.stale ? { ...built, summary } : built, findings, work);
    await mark("described", { body: description });
  }

  /** Whether the ticket's branch already has a commit. */
  const holds = (commit) => git(tree, "merge-base", "--is-ancestor", commit, "HEAD").then(() => true, () => false);
  /** Has the next run give the work back to the build agent, which is told why. */
  const rework = () => save(ticket.number, { step: undefined });

  await locked(async () => {
    const prs = await withOldPaths(await openPrs());
    // --no-renames, so that both paths of a rename are listed
    const files = (await git(tree, "diff", "--name-only", "--no-renames", "-z", `${baseSha}...HEAD`)).split("\0").filter(Boolean);
    // A resumed worktree may be on a branch chosen before the ticket had a dependency
    const target = await pick(prs, files, [...(prs.some((pr) => pr.headRefName === base) ? [base] : []), ...needed(prs)]);
    if (target !== base) {
      await git(root, "fetch", "-q", remote);
      // The build agent may have rebased onto it already, to settle a conflict
      if (!(await holds(`${remote}/${target}`))) {
        try {
          await git(tree, "rebase", "--onto", `${remote}/${target}`, baseSha);
        } catch (error) {
          await git(tree, "rebase", "--abort");
          rework();
          throw new Error(`Conflict with ${target}: ${error.message}`);
        }
      }
      [base, baseSha] = [target, await git(tree, "rev-parse", `${remote}/${target}`)];
      save(ticket.number, { base, baseSha });
      const rebased = await head();
      await check();
      // The rebase is the factory's own, so what was done still counts. Not if a repair has changed the work
      if ((await head()) === rebased) save(ticket.number, { head: rebased });
    }
    // Over what an earlier run pushed, and nothing else: the branch may have been rebased or amended since
    const { pushed } = state[ticket.number];
    const [there] = (await git(tree, "ls-remote", remote, `refs/heads/${branch}`)).split("\t");
    // A plain push does when the branch has what is there, as after a push by hand
    const over = pushed && there && !(await holds(there));
    await git(tree, "push", "-q", ...(over ? [`--force-with-lease=${branch}:${pushed}`] : []), "-u", remote, branch).catch((error) => {
      // Refused for what is in it, by a hook say. Not a remote that moved or couldn't be reached
      if (/failed to push some refs/.test(error.message) && !/\((stale info|non-fast-forward|fetch first)\)/.test(error.message)) rework();
      throw error;
    });
    save(ticket.number, { step: "pushed", pushed: await head() });
    // Added by the script, so neither depends on an agent
    const body = ["Only automated checks ran. Manual verification may still be required.", `Closes #${ticket.number}`, description].join("\n\n");
    await gh(tree, "pr", "create", "--head", branch, "--base", base, "--title", ticket.title, "--body", body);
    const stack = chain(await openPrs(), branch).map(String);
    if (stack.length > 1) await gh(tree, "stack", "link", ...stack);
    await unready();
  });
  save(ticket.number, { status: "done" });
}

/** Tickets build found edited since they were planned. */
const editedSince = new Set();
/**
 * Your other open issues that a review may add a case to, by number and title. Not one with a pull request,
 * which merging would close, nor one edited since it was planned.
 */
const openIssues = async (number) => {
  const list = JSON.parse(await gh(root, "issue", "list", "--author", "@me", "--state", "open", "--limit", "500", "--json", "number,title"));
  const prs = await openPrs();
  return list.filter((i) => i.number !== number && !editedSince.has(i.number) && !hasPr(prs, i.number)).map(({ number, title }) => ({ number, title }));
};

/** The text of the project's pull request template, or "". GitHub ignores the case of its name; not every file system does. */
function projectTemplate(tree) {
  const folder = join(tree, ".github");
  const name = existsSync(folder) && readdirSync(folder).find((n) => n.toLowerCase() === "pull_request_template.md");
  return name ? readFileSync(join(folder, name), "utf8").trim() : "";
}

/** The pull request body below the notice: the project's template filled in by an agent, else the factory's. */
async function describe(ticket, tree, built, findings, work) {
  const theirs = projectTemplate(tree);
  if (theirs) {
    const prompt = p.describePrompt({ ticket, template: theirs, built, findings });
    return (await work(prompt, p.DESCRIBE_SCHEMA, { readOnly: true })).body;
  }
  const values = { summary: built.summary, testSeenFailing: built.testSeenFailing, findings };
  const ours = readFileSync(join(import.meta.dirname, "pull_request_template.md"), "utf8").trimEnd();
  // In one pass, so what is put in is never read as a placeholder
  return ours.replace(/\{\{(\w+)\}\}/g, (_, name) => values[name]);
}

/**
 * A plan's tickets as their issues stand now. They are fetched by number: a list stops at 100, and some
 * backlog tickets have a milestone by now.
 */
async function current(planned, finished) {
  const tickets = [];
  const all = [];
  for (const t of planned) {
    if (finished.has(t.number)) {
      // Nothing is rebuilt on its own, so say how the person can ask for it. Not once the issue is
      // closed or gone: most often it was merged, and it couldn't be built again
      if ((await find(t.number))?.state === "OPEN") {
        const tree = join(trees, String(t.number));
        console.log(
          `#${t.number} skipped: already built. To build it again, remove its entry from the state.json file or files under .factory/, its worktree ${tree}, and its branch ${state[t.number].branch}, both local and on ${remote}`,
        );
      }
      tickets.push(t);
      continue;
    }
    const issue = await find(t.number);
    if (shut(issue)) {
      console.log(`#${t.number} skipped: ${shut(issue)}`);
      continue;
    }
    // It is unfinished, so it stays in the list as not ready, and what depends on it waits
    const moved = milestone && !isIn(issue);
    const waiting = !milestone && issue.labels.find((n) => n === "needs-answer" || n === "needs-mockup");
    if (moved) tickets.push({ ...t, state: "moved", reason: LEFT });
    else if (waiting) tickets.push({ ...t, state: waiting, reason: `labelled ${waiting}` });
    else {
      const reason = unvetted(t, issue);
      tickets.push(reason ? { ...t, state: "edited", reason } : t);
    }
    all.push(issue);
  }
  return { tickets, all };
}

async function build() {
  const finished = done();
  const { tickets, all } = await current(plan(), finished);
  const { groups, skipped } = groupTickets(byPriority(tickets), finished, exclusive);
  for (const s of skipped) console.log(`#${s.number} skipped: ${s.reason}`);
  for (const t of tickets) if (t.state === "edited") editedSince.add(t.number);
  if (opts["dry-run"]) return groups.forEach((g, i) => console.log(`Group ${i + 1}: ${g.map((t) => `#${t.number}`).join(" -> ")}`));

  // A milestone that can't be used stops the build before it starts
  await readMilestone(milestone);
  if (groups.length) await canCommit();
  const failures = [];
  // What the last agent of each ticket said in this run
  const said = {};
  const waiting = [...groups];
  const lane = async (index) => {
    for (let group; (group = waiting.shift()); ) {
      // Carry the stack on from whatever this group's finished tickets left open
      const earlier = tickets.filter((t) => finished.has(t.number) && group.some((g) => g.dependsOn.includes(t.number) || overlaps(g.touches, t.touches, exclusive)));
      // The last built, as that is the top of their stack. Priority means plan order needn't be build order
      let previous = earlier.map((t) => state[t.number]).sort((a, b) => (a.at ?? 0) - (b.at ?? 0)).at(-1)?.branch;
      for (const ticket of group) {
        try {
          await buildTicket(ticket, previous, all.find((i) => i.number === ticket.number), laneEnv(index), said);
          previous = state[ticket.number].branch;
          console.log(`#${ticket.number} done`);
        } catch (error) {
          save(ticket.number, { status: "failed", reason: error.message });
          failures.push(stopped(ticket, error, said[ticket.number]));
          break;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Number(opts.parallel) }, (_, i) => lane(i)));
  if (failures.length) throw new Error(`These stopped their groups:\n${failures.join("\n")}`);
}

await { plan: makePlan, mock: makeMockups, build }[command]().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
