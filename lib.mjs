import { createHash } from "node:crypto";

// Anything inside an exclusive folder (database migrations, say) counts as that folder
const trim = (path) => path.replace(/\/+$/, "");
const norm = (path, exclusive) => {
  const p = trim(path);
  return exclusive.map(trim).find((dir) => p === dir || p.startsWith(`${dir}/`)) ?? p;
};
const same = (a, b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/** The paths two touches lists share. Where a folder meets a file in it, that is the file. */
const shared = (a, b, exclusive = []) => [
  ...new Set(
    a.flatMap((x) =>
      b.flatMap((y) => {
        const [p, q] = [norm(x, exclusive), norm(y, exclusive)];
        return same(p, q) ? [p.length > q.length ? p : q] : [];
      }),
    ),
  ),
];

export const overlaps = (a, b, exclusive = []) => shared(a, b, exclusive).length > 0;

/** @returns {{groups: object[][], skipped: {number:number, reason:string}[]}} */
export function groupTickets(tickets, done, exclusive = []) {
  const open = tickets.filter((t) => !done.has(t.number));
  const blocked = new Map(open.filter((t) => t.state !== "ready").map((t) => [t.number, t.reason || t.state]));
  for (let changed = true; changed; ) {
    changed = false;
    for (const t of open) {
      const dep = t.dependsOn.find((d) => blocked.has(d));
      if (!blocked.has(t.number) && dep !== undefined) {
        blocked.set(t.number, `waits for #${dep}`);
        changed = true;
      }
    }
  }

  let groups = [];
  for (const t of open.filter((t) => !blocked.has(t.number))) {
    const linked = (g) =>
      g.some((o) => overlaps(o.touches, t.touches, exclusive) || o.dependsOn.includes(t.number) || t.dependsOn.includes(o.number));
    const joined = groups.filter(linked);
    groups = [...groups.filter((g) => !joined.includes(g)), [...joined.flat(), t]];
  }

  const position = new Map(tickets.map((t, i) => [t.number, i]));
  const ordered = groups.map((group) => {
    const left = [...group].sort((a, b) => position.get(a.number) - position.get(b.number));
    const result = [];
    while (left.length) {
      const i = left.findIndex((t) => t.dependsOn.every((d) => !left.some((o) => o.number === d)));
      if (i < 0) throw new Error(`Tickets depend on each other in a circle: ${left.map((t) => `#${t.number}`).join(", ")}`);
      result.push(...left.splice(i, 1));
    }
    return result;
  });
  const first = (g) => Math.min(...g.map((t) => position.get(t.number)));
  ordered.sort((a, b) => first(a) - first(b));

  return { groups: ordered, skipped: open.filter((t) => blocked.has(t.number)).map((t) => ({ number: t.number, reason: blocked.get(t.number) })) };
}

const RANK = { high: 0, medium: 1, low: 2 };
/**
 * Higher priority first, and otherwise as they were. A plan made before priorities has none, which is medium.
 * One worth closing goes last. A dependency is as urgent as what waits on it.
 */
export function byPriority(tickets) {
  const rank = new Map(tickets.map((t) => [t.number, t.worthClosing ? 3 : (RANK[t.priority] ?? RANK.medium)]));
  for (let changed = true; changed; ) {
    changed = false;
    for (const t of tickets) {
      for (const d of t.dependsOn) {
        if (rank.get(d) <= rank.get(t.number) || !rank.has(d)) continue;
        rank.set(d, rank.get(t.number));
        changed = true;
      }
    }
  }
  return [...tickets].sort((a, b) => rank.get(a.number) - rank.get(b.number));
}

/** Whether a branch is further down the stack of another. Anyone can open a pull request from the base or in a circle. */
export function isUnder(prs, low, high, base = "main", seen = new Set()) {
  if (high === base || seen.has(high)) return false;
  seen.add(high);
  return prs.some((p) => p.headRefName === high && (p.baseRefName === low || isUnder(prs, low, p.baseRefName, base, seen)));
}

/** The top of the stack that starts at a branch, or null if it forks. */
function top(prs, head) {
  const above = prs.filter((p) => p.baseRefName === head);
  if (above.length > 1) return null;
  return above.length ? top(prs, above[0].headRefName) : head;
}

export function pickBase(prs, files, forced, { base = "main", exclusive = [] } = {}) {
  const hits = prs.filter((p) => overlaps(p.files.map((f) => f.path), files, exclusive)).map((p) => p.headRefName);
  const required = [forced].flat().filter((f) => f && f !== base);
  // One that is under another, or under an overlapping one, is already in it, whatever else is stacked on it
  const others = [...hits, ...required];
  hits.push(...required.filter((f) => !others.some((other) => isUnder(prs, f, other, base))));
  const tops = new Set(hits.map((h) => top(prs, h)));
  if (tops.size === 0) return base;
  return tops.size === 1 ? [...tops][0] : null;
}

/** Pull request numbers from the bottom of a stack up to the branch. */
export function chain(prs, head) {
  const pr = prs.find((p) => p.headRefName === head);
  return pr ? [...chain(prs, pr.baseRefName), pr.number] : [];
}

// A ticket's plan and progress are one comment on its issue: a part a person can read and edit, which ends at
// the progress marker, then the progress, and a hidden block with what else has to be kept
const PLAN_MARK = "<!-- ticket-factory:plan -->";
const PROGRESS = "<!-- ticket-factory:progress -->";
const DATA = "<!-- ticket-factory:data";
/** The most characters GitHub takes in a comment. */
export const LIMIT = 65536;
const STATES = ["ready", "needs-mockup", "needs-answer"];
const CUT = "\n(cut short)";

/** Whether a comment is laid out as a plan. A quotation of one, as in a reply, is not. Who posted it is not checked here. */
export const isPlanComment = (body) => /^<!-- ticket-factory:(?:plan -->|data\b)/m.test(body);

export const hashOf = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

const line = (text) => String(text).replace(/\s+/g, " ").trim();
// So that nothing written can open or close a marker
const plain = (text) => String(text).replaceAll("<!--", "&lt;!--").trim();

/** The part a person may edit. */
const readable = ({ state, reason, dependsOn, touches, approach }) =>
  [
    PLAN_MARK,
    "**Ticket factory plan.** `build` uses what this says, so it can be edited.",
    "",
    `State: ${state}${reason ? ` (${plain(line(reason))})` : ""}`,
    `Depends on: ${dependsOn.map((d) => `#${d}`).join(", ") || "-"}`,
    ...(touches.length ? ["Expected files:", ...touches.map((t) => `- \`${plain(line(t)).replaceAll("`", "")}\``)] : ["Expected files: -"]),
    "",
    "Approach:",
    plain(approach),
    "",
    "",
  ].join("\n");

/** What the readable part says, or throws with why it can't be read. */
function parseReadable(text) {
  const split = text.match(/^Approach:[ \t]*$/m);
  if (!split) throw new Error("it has no Approach: line");
  const head = text.slice(0, split.index).split("\n").map((l) => l.trim()).filter(Boolean);
  const from = head.findIndex((l) => l.startsWith("State:"));
  const [stated, depends, files, ...paths] = head.slice(Math.max(from, 0));
  const state = from >= 0 && stated.match(/^State:\s*([a-z-]+)\s*(?:\((.*)\))?$/);
  if (!state || !STATES.includes(state[1])) throw new Error(`its State: line is not one of ${STATES.join(", ")}`);
  const on = depends?.match(/^Depends on:\s*(-|#\d+(?:\s*,\s*#\d+)*)$/);
  if (!on) throw new Error("its Depends on: line is not - or a list such as #1, #2");
  const none = files === "Expected files: -";
  if (!none && files !== "Expected files:") throw new Error("it has no Expected files: line after Depends on:");
  const touches = paths.map((l) => l.match(/^[-*]\s+`?([^`]+?)`?$/)?.[1]);
  if (touches.includes(undefined) || none === touches.length > 0) throw new Error("its Expected files are not a list of paths, or -");
  return {
    state: state[1],
    reason: state[2] ?? "",
    dependsOn: [...on[1].matchAll(/\d+/g)].map(Number),
    touches,
    approach: text.slice(split.index + split[0].length).trim(),
  };
}

// JSON lets < and > be written as escapes, so that no text in it ends the hidden block or looks like a marker
const dataBlock = (data) => `${DATA}\n${JSON.stringify(data).replaceAll("<!--", "\\u003c!--").replace(/--(!?)>/g, "--$1\\u003e")}\n-->`;

const shownProgress = ({ status, reason, branch, base, baseSha }) =>
  status
    ? [
        `**Progress:** ${status}`,
        ...(branch ? [`Branch: \`${branch}\``] : []),
        ...(base ? [`Base: \`${base}\`${baseSha ? ` at \`${baseSha}\`` : ""}`] : []),
        // Fenced, so that it is shown as it is and notifies nobody
        ...(status === "failed" && reason ? ["```", plain(line(reason)).replaceAll("```", "` ` `"), "```"] : []),
      ].join("\n")
    : "**Progress:** not started";

const footer = (data) => `${PROGRESS}\n${shownProgress(data.progress ?? {})}\n\n${dataBlock(data)}`;

/** The longest text that may be cut to make a comment fit, as the object and key that hold it. */
function longest({ progress = {} }, plan) {
  const holders = [
    ...(plan ? [[plan, "approach"]] : []),
    ...["body", "findings", "summary", "reason"].map((key) => [progress, key]),
    ...[progress.built, progress.said].filter(Boolean).flatMap((o) => [[o, "summary"], [o, "testSeenFailing"]]),
  ];
  return holders.filter(([o, key]) => typeof o[key] === "string").sort(([a, i], [b, j]) => b[j].length - a[i].length)[0];
}

/** What `make` gives of copies of the data and plan, with their longest texts cut until it fits in a comment. */
function fit(data, plan, make) {
  const [d, p] = [structuredClone(data), plan && structuredClone(plan)];
  for (;;) {
    const body = make(d, p);
    if (body.length <= LIMIT) return body;
    const [holder, key] = longest(d, p) ?? [];
    if (!holder || holder[key].length < 200) throw new Error("The plan is too long for a GitHub comment.");
    holder[key] = holder[key].slice(0, Math.floor(holder[key].length / 2)) + CUT;
  }
}

/** A plan comment as the factory writes it. */
export const renderComment = (plan, data) =>
  fit(data, plan, (d, p) => {
    const text = readable(p);
    // Of the approach as it will be read back, to tell whether a person has changed it since
    return text + footer({ ...d, written: hashOf(parseReadable(text).approach) });
  });

/** Where the data block of a comment is. */
function locate(body) {
  const at = body.lastIndexOf(DATA);
  const close = at < 0 ? -1 : body.indexOf("-->", at);
  return close < 0 ? null : { at, end: close + 3 };
}

/** The same comment with other data, leaving the part a person may have edited as it is. */
export function withData(comment, data) {
  const body = comment.replaceAll("\r\n", "\n");
  const found = locate(body);
  const marker = body.lastIndexOf(PROGRESS, found.at);
  const rest = body.slice(found.end);
  return fit(data, null, (d) => (marker < 0 ? body.slice(0, found.at) + dataBlock(d) : body.slice(0, marker) + footer(d)) + rest);
}

/**
 * What a plan comment holds: `data`, and the `plan` a person reads, with whether its approach has been edited.
 * `error` says why one that can't be read can't, and `data` is missing if it was the data.
 */
export function parseComment(comment) {
  const body = comment.replaceAll("\r\n", "\n");
  const found = locate(body);
  let data;
  try {
    data = JSON.parse(body.slice(found.at + DATA.length, found.end - 3));
  } catch {
    return { error: "its data block is missing or broken" };
  }
  const marker = body.lastIndexOf(PROGRESS, found.at);
  if (marker < 0) return { data, error: `its ${PROGRESS} line is gone`, text: body.slice(0, found.at) };
  const text = body.slice(0, marker);
  try {
    const plan = parseReadable(text);
    return { data, plan, edited: hashOf(plan.approach) !== data.written };
  } catch (error) {
    return { data, error: error.message, text };
  }
}
