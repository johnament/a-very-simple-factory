import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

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
};

export function loadConfig(root) {
  const path = join(root, "factory.config.json");
  if (!existsSync(path)) throw new Error(`Add ${path}: it needs at least "tests" and "checks". See scripts/factory/config.mjs.`);
  const given = JSON.parse(readFileSync(path, "utf8"));
  for (const key of Object.keys(given)) if (!(key in DEFAULTS)) throw new Error(`${path}: unknown setting ${key}`);
  const config = { ...DEFAULTS, ...given };
  // Without these, work would be published unchecked
  if (!config.tests) throw new Error(`${path}: "tests" is required`);
  if (!config.checks.length) throw new Error(`${path}: "checks" is required`);
  return config;
}
