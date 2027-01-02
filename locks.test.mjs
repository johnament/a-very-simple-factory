import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { tryLock } from "./locks.mjs";

const folder = () => mkdtempSync(join(tmpdir(), "factory-locks-"));

test("a lock is held until it is released", () => {
  const dir = folder();
  const first = tryLock(dir, "a");
  assert.equal(tryLock(dir, "a").owner, process.pid);
  assert.ok(tryLock(dir, "b").release);
  first.release();
  assert.ok(tryLock(dir, "a").release);
});

test("of many processes after a dead one's lock at once, only one gets it", async (t) => {
  const dir = folder();
  mkdirSync(dir, { recursive: true });
  // A process that has ended
  writeFileSync(join(dir, "a.1"), String(spawnSync("true").pid));
  const go = join(dir, "go");
  const taker = `
    import { existsSync } from "node:fs";
    import { tryLock } from ${JSON.stringify(join(import.meta.dirname, "locks.mjs"))};
    console.log("ready");
    while (!existsSync(${JSON.stringify(go)}));
    console.log(tryLock(${JSON.stringify(dir)}, "a").release ? "got" : "held");
    setInterval(() => {}, 1000);`;
  const takers = Array.from({ length: 12 }, () => spawn("node", ["--input-type=module", "-e", taker]));
  t.after(() => takers.forEach((child) => child.kill()));
  const line = (child) => new Promise((resolve) => child.stdout.once("data", (d) => resolve(String(d).trim())));
  await Promise.all(takers.map(line));
  const answers = Promise.all(takers.map(line));
  writeFileSync(go, "");
  assert.deepEqual((await answers).filter((a) => a === "got"), ["got"]);
});
