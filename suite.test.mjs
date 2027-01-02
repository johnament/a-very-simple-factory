import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// node --test runs files side by side, but the tests within one run one after another,
// and most of these block while git and the factory run. So a file that holds much of the
// suite sets how long the whole of it takes.
test("no test file holds more than a quarter of the suite", () => {
  const here = import.meta.dirname;
  const counts = readdirSync(here)
    .filter((name) => name.endsWith(".test.mjs"))
    .map((name) => [name, readFileSync(join(here, name), "utf8").match(/^\s*test\(/gm)?.length ?? 0]);
  const total = counts.reduce((sum, [, count]) => sum + count, 0);
  assert.deepEqual(counts.filter(([, count]) => count > total / 4), []);
});
