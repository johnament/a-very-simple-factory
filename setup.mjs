// What of the person's Claude setup an agent is not given. A plugin or server it has no use for still
// takes up context, which is read again on every call.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

// Kept where installed, as a plugin or a server: a server's name, or a plugin's before the "@"
const ALWAYS = ["hivemind"];
// How the CLI names the servers of claude.ai
const CONNECTOR = "claude.ai ";

// The CLI reads a file that starts with a byte order mark, which JSON.parse alone refuses
const readJson = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) : {});
const ancestors = (dir) => (dirname(dir) === dir ? [dir] : [dir, ...ancestors(dirname(dir))]);

/**
 * The names of the servers a person or project has set up, and apart from them of the claude.ai connectors used before.
 * `checkout` is the main one of the repository, which is where the CLI keeps a worktree's servers.
 */
function servers(cwd, checkout, env) {
  // Where an older install has a .config.json, the CLI reads that in place of .claude.json
  const legacy = join(env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), ".config.json");
  const state = readJson(existsSync(legacy) ? legacy : join(env.CLAUDE_CONFIG_DIR ?? homedir(), ".claude.json"));
  const dirs = ancestors(resolve(cwd));
  const own = [state, ...[...dirs, checkout].map((dir) => state.projects?.[dir])];
  const project = dirs.map((dir) => {
    try {
      return readJson(join(dir, ".mcp.json"));
    } catch {
      return {}; // The CLI can't load it either
    }
  });
  return { added: [...own, ...project].flatMap((from) => Object.keys(from?.mcpServers ?? {})), connectors: state.claudeAiMcpEverConnected ?? [] };
}

/**
 * The settings that switch off every plugin and server but those named in `keep`. The canvas tools and
 * the skills Claude Code comes with are neither, so stay. `--strict-mcp-config` is not used: it takes two
 * of the canvas tools away, and a kept server would lose its name and its sign-in with it.
 */
export function trimmed({ plugins, cwd, checkout, env, keep = [] }) {
  const kept = new Set([...ALWAYS, ...keep]);
  const drop = plugins.map((p) => p.id).filter((id) => !id.endsWith("@builtin") && !kept.has(id) && !kept.has(id.split("@")[0]));
  const { added, connectors } = servers(cwd, checkout, env);
  // The connectors are all on or all off, so keeping one means denying the others by name
  const some = keep.some((name) => name.startsWith(CONNECTOR));
  const denied = new Set([...added, ...(some ? connectors : [])].filter((name) => !kept.has(name)));
  return {
    enabledPlugins: Object.fromEntries(drop.map((id) => [id, false])),
    deniedMcpServers: [...denied].map((serverName) => ({ serverName })),
    // Left unsaid to keep one: a false here would outrank a person's own true
    ...(some ? {} : { disableClaudeAiConnectors: true }),
  };
}
