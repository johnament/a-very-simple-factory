#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
const state = JSON.parse(readFileSync(process.env.FAKE_PRS, "utf8"));
const fail = (message) => (console.error(message), process.exit(1));
const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
appendFileSync(process.env.FAKE_LOG, `gh ${args.slice(0, 2).join(" ")}\n`);
const command = args.slice(0, 2).join(" ");

const hub = JSON.parse(readFileSync(process.env.FAKE_ISSUES, "utf8"));
const issue = (n) => (hub.issues[n] ??= { labels: [], comments: [] });
const saveHub = () => writeFileSync(process.env.FAKE_ISSUES, JSON.stringify(hub));
const all = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));

if (args[0] === "api") {
  if (args[1] !== "repos/{owner}/{repo}/milestones?state=all&per_page=100") fail("HTTP 404: Not Found");
  const { description } = JSON.parse(readFileSync(process.env.FAKE_SCENARIO, "utf8"));
  console.log(JSON.stringify([{ title: "v1", description }]));
} else if (command === "issue list") {
  const { tickets } = JSON.parse(readFileSync(process.env.FAKE_SCENARIO, "utf8"));
  console.log(JSON.stringify(tickets.map((t) => ({ number: t.number, title: t.title, body: "", comments: issue(t.number).comments, labels: issue(t.number).labels.map((name) => ({ name })) }))));
} else if (command === "label create") {
  if (!args[2]) fail("name is required");
  if (hub.labels.includes(args[2]) && !args.includes("--force")) fail("label already exists");
  if (!hub.labels.includes(args[2])) hub.labels.push(args[2]);
  saveHub();
} else if (command === "issue comment") {
  if (!flag("--body")) fail("body is required");
  issue(args[2]).comments.push({ body: flag("--body"), authorAssociation: "MEMBER", createdAt: new Date().toISOString() });
  saveHub();
} else if (command === "issue edit") {
  const add = all("--add-label");
  const remove = all("--remove-label");
  const unknown = [...add, ...remove].find((name) => !hub.labels.includes(name));
  if (unknown) fail(`'${unknown}' not found`);
  const it = issue(args[2]);
  it.labels = [...new Set([...it.labels, ...add])].filter((name) => !remove.includes(name));
  saveHub();
} else if (command === "pr list") {
  console.log(JSON.stringify(state));
} else if (command === "pr create") {
  const [head, base, title, body] = ["--head", "--base", "--title", "--body"].map(flag);
  if (!title || body === undefined) fail("title and body are required");
  if (state.some((p) => p.headRefName === head)) fail("a pull request already exists");
  if (!git("ls-remote", "origin", `refs/heads/${head}`)) fail("head branch is not pushed");
  if (!git("ls-remote", "origin", `refs/heads/${base}`)) fail("base branch does not exist");
  const files = git("diff", "--name-only", `origin/${base}...origin/${head}`).split("\n").map((path) => ({ path }));
  if (!files[0].path) fail("no commits between base and head");
  state.push({ number: 100 + state.length, headRefName: head, baseRefName: base, files, body });
  writeFileSync(process.env.FAKE_PRS, JSON.stringify(state));
  console.log(`https://github.com/x/y/pull/${99 + state.length}`);
} else if (command === "stack link") {
  if (args.length < 4) fail("requires at least 2 arguments");
} else fail(`unknown command ${command}`);
