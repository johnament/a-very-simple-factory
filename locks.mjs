// Locks shared by every run on this machine: a file holding the process id of its holder. One whose process
// has gone, or that was released, is free
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // It is there, but someone else's
    return error.code === "EPERM";
  }
};

const mine = new Set();
const release = (path) => {
  if (mine.delete(path)) writeFileSync(path, "");
};
// A run that ends gives up what it holds. One that is killed leaves it to be taken over
process.on("exit", () => {
  for (const path of mine) release(path);
});

/**
 * Takes a lock if it is free: `release` gives it up, or else `owner` is the process that holds it, and `path`
 * the file that says so.
 *
 * Each taking is a new file, `name.1`, then `name.2`, and the highest is the lock. Only one process can make
 * the next, so two that find a dead holder can't both take over, as they could if either removed its file.
 * The highest is never removed.
 */
export function tryLock(dir, name) {
  mkdirSync(dir, { recursive: true });
  const taken = () =>
    readdirSync(dir).flatMap((file) => {
      const n = file.startsWith(`${name}.`) ? file.slice(name.length + 1) : "";
      return /^\d+$/.test(n) ? [Number(n)] : [];
    });
  const file = (n) => join(dir, `${name}.${n}`);
  // Written in full and then linked into place, so a lock is never read before it names its holder
  const temp = join(dir, `${randomUUID()}.tmp`);
  writeFileSync(temp, String(process.pid));
  try {
    for (;;) {
      const top = Math.max(0, ...taken());
      let owner = 0;
      try {
        if (top) owner = Number(readFileSync(file(top), "utf8"));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        continue;
      }
      // One with this process's own id, that it didn't take, was left by a run that had the id before, as
      // happens in a container
      const live = owner === process.pid ? mine.has(file(top)) : owner && alive(owner);
      if (live) return { owner, path: file(top) };
      const next = file(top + 1);
      try {
        linkSync(temp, next);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        continue;
      }
      // Others have been and gone since `top` was read, and this number is one they tidied away
      if (Math.max(...taken()) > top + 1) {
        unlinkSync(next);
        continue;
      }
      for (const n of taken()) if (n <= top) rmSync(file(n), { force: true });
      mine.add(next);
      return { release: () => release(next) };
    }
  } finally {
    unlinkSync(temp);
  }
}

/** Does the work while holding a lock, waiting for whoever has it. */
export async function withLock(dir, name, work) {
  const since = Date.now();
  let lock;
  let told = false;
  while (!(lock = tryLock(dir, name)).release) {
    // Said once, so that a wait on a lock that only looks held is not a silent one
    if (!told && lock.owner !== process.pid && Date.now() - since > 5000) {
      console.log(`Waiting for another run (process ${lock.owner}; ${lock.path})`);
      told = true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 100));
  }
  try {
    return await work();
  } finally {
    lock.release();
  }
}
