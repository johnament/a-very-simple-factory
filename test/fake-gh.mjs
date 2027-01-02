#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
// A test can keep one run waiting here, before the call is made, until it makes the file. Before the
// fake's own lock, so that other runs' calls go on as they would against GitHub
const held = (args[0] === "pr" && args[1] === "create" && process.env.FAKE_HOLD_PR) || (args[1] === "-X" && process.env.FAKE_HOLD_EDIT);
if (held) {
  writeFileSync(`${held}.holding`, "");
  while (!existsSync(held)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}
// Parallel builds call this at the same time, and every call rewrites the whole of a file. One at a
// time, so none reads half a write or loses another's, as none would on GitHub
const lock = `${process.env.FAKE_ISSUES}.lock`;
for (const deadline = Date.now() + 30_000; ; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)) {
  try {
    mkdirSync(lock);
    break;
  } catch (e) {
    if (e.code !== "EEXIST" || Date.now() > deadline) throw e;
  }
}
process.on("exit", () => rmdirSync(lock));
const state = JSON.parse(readFileSync(process.env.FAKE_PRS, "utf8"));
const fail = (message) => (console.error(message), process.exit(1));
const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
appendFileSync(process.env.FAKE_LOG, `gh ${args.slice(0, 2).join(" ")}\n`);
const command = args.slice(0, 2).join(" ");

const hub = JSON.parse(readFileSync(process.env.FAKE_ISSUES, "utf8"));
const issue = (n) => (hub.issues[n] ??= { labels: [], comments: [] });
// GitHub refuses a comment with no body, or one past this
const checkBody = (body) => {
  if (!body) fail("HTTP 422: Validation Failed (body can't be blank)");
  if ([...body].length > 65536) fail("HTTP 422: Validation Failed (body is too long (maximum is 65536 characters))");
};
const saveHub = () => writeFileSync(process.env.FAKE_ISSUES, JSON.stringify(hub));
const all = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const scenario = () => JSON.parse(readFileSync(process.env.FAKE_SCENARIO, "utf8"));
const milestones = () => {
  const { description, milestones = [] } = scenario();
  return [{ title: "v1", description, state: "open" }, ...milestones, ...(hub.milestones ?? [])].map((m, i) => ({ number: i + 1, ...m }));
};
// Unless a test says otherwise, every ticket is an open issue of yours in v1
const issues = () => {
  const { issues, tickets } = scenario();
  return (issues ?? tickets.map(({ number, title }) => ({ number, title }))).map((i) => {
    const it = { title: `Ticket ${i.number}`, author: "me", milestone: "v1", state: "OPEN", updatedAt: "2026-01-01", labels: [], ...i };
    const saved = hub.issues[i.number] ?? {};
    return { ...it, milestone: saved.milestone ?? it.milestone, labels: [...new Set([...it.labels, ...(saved.labels ?? [])])], comments: saved.comments ?? [] };
  });
};
const FIELDS = ["number", "title", "body", "comments", "labels", "milestone", "state", "url"];
const shown = (i) => {
  const whole = {
    ...i,
    body: i.body ?? "",
    labels: i.labels.map((name) => ({ name })),
    milestone: i.milestone ? { number: milestones().find((m) => m.title === i.milestone)?.number, title: i.milestone } : null,
    url: `https://github.com/x/y/${i.pull ? "pull" : "issues"}/${i.number}`,
  };
  const fields = (flag("--json") ?? "").split(",");
  const unknown = fields.find((f) => !FIELDS.includes(f));
  if (unknown !== undefined) fail(`Unknown JSON field: "${unknown}"`);
  return Object.fromEntries(fields.map((f) => [f, whole[f]]));
};
const onlyFlags = (from, known) => {
  for (let i = from; i < args.length; i += 2) {
    if (!known.includes(args[i])) fail(`unknown flag: ${args[i]}`);
    if (args[i + 1] === undefined) fail(`flag needs an argument: ${args[i]}`);
  }
};

if (args[0] === "api" && args[1] === "-X") {
  // Only a comment is edited this way
  const id = args[3]?.match(/^repos\/\{owner\}\/\{repo\}\/issues\/comments\/(\d+)$/)?.[1];
  if (args[2] !== "PATCH" || !id) fail("HTTP 404: Not Found");
  if (args.length !== 6 || args[4] !== "-F" || args[5] !== "body=@-") fail("HTTP 422: Validation Failed");
  const comment = Object.values(hub.issues).flatMap((i) => i.comments).find((c) => c.url?.endsWith(`#issuecomment-${id}`));
  if (!comment) fail("HTTP 404: Not Found");
  const body = readFileSync(0, "utf8");
  checkBody(body);
  comment.body = body;
  appendFileSync(process.env.FAKE_LOG, `edited comment ${id}\n`);
  saveHub();
  console.log("{}");
} else if (args[0] === "api" && args[1] === "repos/{owner}/{repo}/milestones") {
  if (process.env.FAKE_NO_MILESTONES) fail("HTTP 403: Forbidden");
  const fields = Object.fromEntries(all("-f").map((f) => [f.slice(0, f.indexOf("=")), f.slice(f.indexOf("=") + 1)]));
  if (milestones().some((m) => m.title.toLowerCase() === fields.title.toLowerCase())) fail("HTTP 422: Validation Failed");
  (hub.milestones ??= []).push({ ...fields, state: "open" });
  saveHub();
  console.log("{}");
} else if (args[0] === "api") {
  const path = args.at(-1);
  const pull = path.match(/^repos\/\{owner\}\/\{repo\}\/pulls\/(\d+)\/files(?:\?per_page=(\d+))?$/);
  const pr = pull && state.find((p) => p.number === Number(pull[1]));
  if (!pr && path !== "repos/{owner}/{repo}/milestones?state=all&per_page=100") fail("HTTP 404: Not Found");
  if (pr) appendFileSync(process.env.FAKE_LOG, `files of #${pr.number}\n`);
  if (args.includes("--slurp") && !args.includes("--paginate")) fail("`--paginate` required when passing `--slurp`");
  const list = pr
    ? pr.files.map(({ path }) => {
        const previous = pr.renamed?.[path];
        return previous ? { filename: path, status: "renamed", previous_filename: previous } : { filename: path, status: "modified" };
      })
    : milestones();
  // A page holds 30 unless asked for up to 100. Without --paginate only the first comes; --slurp wraps the pages in an array
  const size = Math.min(Number((pr ? pull[2] : 100) ?? 30), 100);
  const pages = Array.from({ length: Math.max(Math.ceil(list.length / size), 1) }, (_, i) => list.slice(i * size, (i + 1) * size));
  console.log(JSON.stringify(args.includes("--paginate") && args.includes("--slurp") ? pages : pages[0]));
} else if (command === "issue list") {
  onlyFlags(2, ["--milestone", "--author", "--label", "--search", "--state", "--limit", "--json"]);
  if (!(Number.isInteger(Number(flag("--limit"))) && Number(flag("--limit")) > 0)) fail(`invalid limit: ${flag("--limit")}`);
  if (!["open", "all"].includes(flag("--state"))) fail("this fake only lists open issues, or all");
  let list = issues().filter((i) => (flag("--state") === "all" || i.state === "OPEN") && !i.pull);
  const [milestone] = all("--milestone");
  if (milestone !== undefined) {
    // gh reads an all-digit value as a number, and rejects one no milestone has. Anything else is searched
    // for as a title in any case, where an unknown one just matches nothing
    let title = milestone;
    if (/^\d+$/.test(milestone)) {
      title = milestones().find((m) => m.number === Number(milestone))?.title;
      if (title === undefined) fail(`no milestone found with number '${milestone}'`);
    }
    const same = (a) => a?.toLowerCase() === title.toLowerCase();
    list = list.filter((i) => same(i.milestone));
  }
  if (args.includes("--author")) list = list.filter((i) => i.author === (flag("--author") === "@me" ? "me" : flag("--author")));
  for (const label of all("--label")) list = list.filter((i) => i.labels.includes(label));
  for (const term of args.includes("--search") ? flag("--search").split(" ") : []) {
    if (term === "no:milestone") list = list.filter((i) => !i.milestone);
    else if (term === "sort:updated-desc") list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    else if (term.startsWith("-label:")) list = list.filter((i) => !i.labels.includes(term.slice(7)));
    else fail(`this fake doesn't search for ${term}`);
  }
  // As gh does, a list carries only the first 100 comments of each issue; `issue view` has them all
  console.log(JSON.stringify(list.slice(0, Number(flag("--limit"))).map((i) => shown({ ...i, comments: i.comments.slice(0, 100) }))));
} else if (command === "issue view") {
  onlyFlags(3, ["--json"]);
  const found = issues().find((i) => String(i.number) === args[2]);
  if (!found) fail(`GraphQL: Could not resolve to an issue or pull request with the number of ${args[2]}.`);
  appendFileSync(process.env.FAKE_LOG, `view #${args[2]}\n`);
  console.log(JSON.stringify(shown(found)));
} else if (command === "label create") {
  if (!args[2]) fail("name is required");
  if (hub.labels.includes(args[2]) && !args.includes("--force")) fail("label already exists");
  if (!hub.labels.includes(args[2])) hub.labels.push(args[2]);
  saveHub();
} else if (command === "issue comment") {
  onlyFlags(3, ["--body", "--body-file"]);
  const fromStdin = args.includes("--body-file");
  if (fromStdin && (flag("--body-file") !== "-" || args.includes("--body"))) fail("this fake reads a body file only from stdin, and not with --body");
  const body = fromStdin ? readFileSync(0, "utf8") : flag("--body");
  if (!issues().some((i) => String(i.number) === args[2])) fail(`GraphQL: Could not resolve to an issue or pull request with the number of ${args[2]}.`);
  checkBody(body);
  const url = `https://github.com/x/y/issues/${args[2]}#issuecomment-${(hub.lastComment = (hub.lastComment ?? 1000) + 1)}`;
  issue(args[2]).comments.push({ body, authorAssociation: "MEMBER", createdAt: new Date().toISOString(), viewerDidAuthor: true, url });
  saveHub();
  console.log(url);
} else if (command === "issue edit") {
  onlyFlags(3, ["--add-label", "--remove-label", "--milestone"]);
  const [milestone] = all("--milestone");
  if (milestone !== undefined && !milestones().some((m) => m.title === milestone)) fail(`'${milestone}' not found`);
  const add = all("--add-label");
  const remove = all("--remove-label");
  const unknown = [...add, ...remove].find((name) => !hub.labels.includes(name));
  if (unknown) fail(`'${unknown}' not found`);
  const it = issue(args[2]);
  if (milestone !== undefined) it.milestone = milestone;
  it.labels = [...new Set([...it.labels, ...add])].filter((name) => !remove.includes(name));
  saveHub();
} else if (command === "pr list" && flag("--state") === "merged") {
  console.log(JSON.stringify((hub.merged ?? []).filter((p) => p.headRefName === flag("--head"))));
} else if (command === "pr list") {
  const fields = flag("--json").split(",");
  console.log(JSON.stringify(state.map((p) => Object.fromEntries(fields.map((f) => [f, p[f]])))));
} else if (command === "pr create") {
  if (process.env.FAKE_NO_PR) fail("HTTP 502: Bad Gateway");
  const [head, base, title, body] = ["--head", "--base", "--title", "--body"].map(flag);
  if (!title || body === undefined) fail("title and body are required");
  if (state.some((p) => p.headRefName === head)) fail("a pull request already exists");
  if (!git("ls-remote", "origin", `refs/heads/${head}`)) fail("head branch is not pushed");
  if (!git("ls-remote", "origin", `refs/heads/${base}`)) fail("base branch does not exist");
  // -z, as real gh reports paths unquoted. As on GitHub, a rename is listed under its new path only; the
  // old one is in the REST file list
  const fields = git("diff", "--name-status", "-M", "-z", `origin/${base}...origin/${head}`).split("\0").filter(Boolean);
  const files = [];
  const renamed = {};
  while (fields.length) {
    const status = fields.shift();
    const from = status.startsWith("R") ? fields.shift() : null;
    const path = fields.shift();
    files.push({ path });
    if (from) renamed[path] = from;
  }
  if (!files.length) fail("no commits between base and head");
  state.push({ number: 100 + state.length, headRefName: head, baseRefName: base, files, renamed, body });
  writeFileSync(process.env.FAKE_PRS, JSON.stringify(state));
  console.log(`https://github.com/x/y/pull/${99 + state.length}`);
} else if (command === "stack link") {
  if (args.length < 4) fail("requires at least 2 arguments");
} else fail(`unknown command ${command}`);
