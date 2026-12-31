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

if (command === "issue list") {
  console.log(JSON.stringify(JSON.parse(readFileSync(process.env.FAKE_SCENARIO, "utf8")).tickets.map((t) => ({ number: t.number, title: t.title, body: "", comments: [] }))));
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
