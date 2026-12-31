import assert from "node:assert/strict";
import { test } from "node:test";
import { exec } from "./run.mjs";

// More input than a pipe holds, so the write fails on every system, not only when the timing is unlucky
const unread = "x".repeat(4 * 1024 * 1024);

test("a command that exits without reading its input is judged by its exit code", async () => {
  assert.equal(await exec("true", [], { input: unread }), "");
  await assert.rejects(exec("false", [], { input: unread }), /false {1,2}failed \(1\)/);
});
