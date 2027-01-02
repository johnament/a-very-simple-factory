import { spawn } from "node:child_process";
import { basename } from "node:path";

export function exec(cmd, args, { cwd, env, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env } });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    // A command may exit without reading its input; the write then fails, and the exit code says how it went
    child.stdin.on("error", (error) => error.code === "EPIPE" || reject(error));
    child.on("close", (code) => {
      if (code === 0) return resolve(out);
      const error = new Error(`${cmd} ${args.join(" ")} failed (${code}):\n${(out + err).slice(-4000)}`);
      // Without the arguments or output, for where others can read it
      error.brief = `${basename(cmd)}${/^[a-z][\w-]*$/.test(args[0] ?? "") ? ` ${args[0]}` : ""} failed (${code})`;
      reject(error);
    });
    child.stdin.end(input ?? "");
  });
}

export const git = (cwd, ...args) => exec("git", args, { cwd }).then((s) => s.trim());
const GH = () => process.env.FACTORY_GH ?? "gh";
export const gh = (cwd, ...args) => exec(GH(), args, { cwd });
/** For text too long to be an argument, as a comment may be: gh reads it from stdin. */
export const ghWith = (cwd, input, ...args) => exec(GH(), args, { cwd, input });

const canvas = (...names) => names.map((n) => `mcp__claude-artifacts__${n}`);
const DENIED = ["Bash(git push:*)", "Bash(gh pr:*)", "Bash(gh release:*)", "mcp__plugin_stripe_stripe", "mcp__claude_ai_Google_Drive", "mcp__claude_ai_Claude_Docs"];
// `--tools` would take the canvas tools away too, so reading only is enforced by name
const NEVER_WHEN_READING = ["Bash", "Write", "Edit", "NotebookEdit", "Agent"];
const NEVER_ON_CANVAS = canvas("delete_artifact", "delete_asset", "create_from_type", "declare_capabilities");
// For an agent that can edit code: its prompt has the vetted copy of the issue. A hook may rewrite the command,
// as Hivemind's does, and a rule for the one doesn't match the other
const LIVE_ISSUE = ["Bash(gh issue view:*)", "Bash(hivemind gh issue view:*)"];
const CANVAS_WRITES = [...NEVER_ON_CANVAS, ...canvas("publish_files", "publish_version", "edit_version", "upload_asset", "copy_file", "copy_asset", "reply_comment", "resolve_comment")];

/** Runs one headless agent and returns what it reported in the given shape. */
export async function agent({ cwd, env, prompt, schema, budget, model, readOnly = false, draws = false }) {
  const args = ["-p", "--output-format", "json", "--permission-mode", "auto", "--permission-prompts", "none"];
  args.push("--max-budget-usd", String(budget), "--json-schema", JSON.stringify(schema));
  if (model) args.push("--model", model);
  const denied = [...DENIED, ...(draws ? NEVER_ON_CANVAS : CANVAS_WRITES), ...(readOnly ? NEVER_WHEN_READING : []), ...(readOnly ? [] : LIVE_ISSUE)];
  args.push("--disallowedTools", denied.join(","));
  // The prompt goes in on stdin, so no option can swallow it
  const reply = JSON.parse(await exec(process.env.FACTORY_CLAUDE ?? "claude", args, { cwd, env: { ...env, CLAUDE_CODE_ARTIFACT: "1" }, input: prompt }));
  if (reply.is_error || !reply.structured_output) {
    // What it said may hold anything, so is kept out of what others can read
    throw Object.assign(new Error(`The agent did not finish: ${reply.subtype}: ${reply.result ?? ""}`), { brief: `The agent did not finish: ${reply.subtype}` });
  }
  return reply.structured_output;
}
