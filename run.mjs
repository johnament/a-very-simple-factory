import { spawn } from "node:child_process";
import { basename, dirname, resolve } from "node:path";
import { trimmed } from "./setup.mjs";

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
      // A failed run may still have reported, as claude does with what it cost
      error.stdout = out;
      error.stderr = err;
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

const unfinished = (budget, subtype, said = "") => {
  const capped = subtype === "error_max_budget_usd";
  const why = `${capped ? `The agent was stopped by the --budget cap of $${budget}` : "The agent did not finish"}: ${subtype}`;
  // What it said may hold anything, so is kept out of what others can read
  return Object.assign(new Error(`${why}: ${said}`), { brief: why, capped });
};

/** The arguments that leave an agent without the plugins and servers it was not asked to have. */
async function trim(claude, cwd, env, keep) {
  const listed = await exec(claude, ["plugin", "list", "--json"], { cwd, env });
  let plugins;
  try {
    plugins = JSON.parse(listed);
  } catch (error) {
    throw new Error(`claude plugin list did not answer in JSON: ${error.message}`);
  }
  const common = await git(cwd, "rev-parse", "--git-common-dir");
  const settings = trimmed({ plugins, cwd, checkout: dirname(resolve(cwd, common)), env: { ...process.env, ...env }, keep });
  return ["--settings", JSON.stringify(settings)];
}

/**
 * Runs one headless agent and returns what it reported in the given shape. What Claude says it cost
 * is printed under `label`, whether or not it finished.
 * With `report`, the agent works with no shape asked of it, and its session is then resumed with `report` to get one.
 * A skill it forks is otherwise given the tool that reports in that shape, uses it, and returns nothing to the agent.
 * It has the canvas tools only if it `draws` or has a `canvas` to read, and of the person's plugins and
 * servers only Hivemind and those named in `keep`.
 */
export async function agent({ label, cwd, env, prompt, schema, report, budget, model, keep, readOnly = false, draws = false, canvas: reads = false }) {
  const args = ["-p", "--output-format", "json", "--permission-mode", "auto", "--permission-prompts", "none"];
  if (model) args.push("--model", model);
  const denied = [...DENIED, ...(draws ? NEVER_ON_CANVAS : CANVAS_WRITES), ...(readOnly ? NEVER_WHEN_READING : []), ...(readOnly ? [] : LIVE_ISSUE)];
  args.push("--disallowedTools", denied.join(","));
  const claude = process.env.FACTORY_CLAUDE ?? "claude";
  args.push(...(await trim(claude, cwd, env, keep)));
  const shaped = ["--json-schema", JSON.stringify(schema)];
  // A resumed session's total includes what it had cost before, so the calls are never added up
  let cost;
  /** The prompt goes in on stdin, so no option can swallow it. */
  const call = async (input, cap, more) => {
    let failure;
    // Set either way, as the factory may itself be run from a session that has them
    const out = await exec(claude, [...args, "--max-budget-usd", String(cap), ...more], { cwd, env: { ...env, CLAUDE_CODE_ARTIFACT: draws || reads ? "1" : "0" }, input }).catch((error) => {
      failure = error;
      return error.stdout;
    });
    let reply;
    try {
      reply = JSON.parse(out);
    } catch (error) {
      throw failure ?? error;
    }
    if (typeof reply.total_cost_usd === "number") cost = reply.total_cost_usd;
    if (reply.is_error) {
      // An API error, such as a bad model, is reported with the subtype "success": its cause is said elsewhere
      const cause = reply.subtype === "success" ? [reply.terminal_reason ?? "error", reply.api_error_status].filter(Boolean).join(" ") : reply.subtype;
      const error = unfinished(budget, cause, reply.result ?? reply.errors?.join("; "));
      // Below the first line, as what it said is
      if (failure?.stderr.trim()) error.message += `\n${failure.stderr.trim().slice(-4000)}`;
      throw error;
    }
    if (failure) throw failure;
    return reply;
  };
  const result = (reply) => {
    if (!reply.structured_output) throw unfinished(budget, reply.subtype, reply.result);
    return reply.structured_output;
  };
  try {
    const first = await call(prompt, budget, report ? [] : shaped);
    if (!report) return result(first);
    try {
      // The CLI holds a resumed session's cap against what that call spends, not what the session has
      const left = budget - first.total_cost_usd;
      if (!(left > 0)) throw unfinished(budget, "error_max_budget_usd", "nothing is left of the budget to report with");
      return result(await call(report, left, ["--resume", first.session_id, ...shaped]));
    } catch (error) {
      // This may be the only account of what the agent fixed and filed. It goes below the first line, which others can read
      error.message += `\nBefore that the agent said: ${first.result ?? ""}`;
      throw error;
    }
  } finally {
    if (cost !== undefined) console.log(`${label} agent cost $${cost.toFixed(2)}`);
  }
}
