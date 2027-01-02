import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { STEPS } from "./prompts.mjs";

/** Everything about a project that the factory needs to be told. */
const DEFAULTS = {
  app: ".", // where setup and checks run
  rules: "CLAUDE.md",
  base: "main",
  remote: "origin",
  testName: "test",
  tests: "", // pattern a change must touch; required
  setup: [],
  checks: [], // required
  env: {},
  ports: {}, // variable name: port of the first lane; each further lane adds 100
  exclusive: [], // folders where any two changes count as overlapping
  followUpMilestone: "Follow-up",
  triageMilestone: "Triage", // where bugs found in review wait for a person
  prompts: {}, // step: file whose wording replaces the factory's
  keep: [], // plugins and MCP servers that agents are not to be without
};

export function loadConfig(root) {
  const path = join(root, "factory.config.json");
  if (!existsSync(path)) throw new Error(`Add ${path}: it needs at least "tests" and "checks". See the factory's README.md.`);
  const given = JSON.parse(readFileSync(path, "utf8"));
  for (const key of Object.keys(given)) if (!(key in DEFAULTS)) throw new Error(`${path}: unknown setting ${key}`);
  const config = { ...DEFAULTS, ...given };
  // Without these, work would be published unchecked
  if (!config.tests) throw new Error(`${path}: "tests" is required`);
  if (!config.checks.length) throw new Error(`${path}: "checks" is required`);
  // Otherwise it fails only once paths are compared, without naming the setting
  if (!Array.isArray(config.exclusive) || !config.exclusive.every((dir) => typeof dir === "string")) {
    throw new Error(`${path}: "exclusive" must be an array of strings`);
  }
  if (!Array.isArray(config.keep) || !config.keep.every((name) => typeof name === "string" && name.trim())) {
    throw new Error(`${path}: "keep" must be an array of plugin and MCP server names`);
  }
  config.keep = config.keep.map((name) => name.trim());
  if (typeof config.triageMilestone !== "string" || !config.triageMilestone.trim()) throw new Error(`${path}: "triageMilestone" must be a milestone title`);
  config.triageMilestone = config.triageMilestone.trim();
  config.prompts = readPrompts(path, root, config.prompts);
  return config;
}

/** The wording in each file a project names, read now so a bad one stops the run before any agent starts. */
function readPrompts(path, root, files) {
  if (typeof files !== "object" || files === null || Array.isArray(files)) throw new Error(`${path}: "prompts" must be an object of step names and files`);
  return Object.fromEntries(
    Object.entries(files).map(([step, name]) => {
      if (!STEPS.includes(step)) throw new Error(`${path}: unknown prompt step ${step}; the steps are ${STEPS.join(", ")}`);
      const file = typeof name === "string" ? resolve(root, name) : "";
      if (!file || !statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error(`${path}: no prompt file ${name} for ${step}`);
      const wording = readFileSync(file, "utf8").trim();
      if (!wording) throw new Error(`${path}: prompt file ${name} for ${step} is empty`);
      return [step, wording];
    }),
  );
}
