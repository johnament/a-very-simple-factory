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

export function renderPlanMd(tickets, exclusive) {
  const { groups } = groupTickets(byPriority(tickets), new Set(), exclusive);
  const sections = tickets
    .map((t) => {
      const group = groups.findIndex((g) => g.some((o) => o.number === t.number));
      const shares = (groups[group] ?? [])
        .filter((o) => o.number !== t.number)
        .map((o) => ({ number: o.number, paths: shared(t.touches, o.touches, exclusive) }))
        .filter((o) => o.paths.length)
        .map((o) => `#${o.number} (${o.paths.join(", ")})`);
      return [
        `## #${t.number} ${t.title}`,
        `State: ${t.state}${t.reason ? ` (${t.reason})` : ""}`,
        `Group: ${group < 0 ? "-" : group + 1}`,
        ...(t.priority ? [`Priority: ${t.priority}${t.priorityReason ? ` (${t.priorityReason})` : ""}`] : []),
        ...(t.worthClosing ? [`Worth closing: ${t.worthClosing}`] : []),
        ...(t.together?.length ? [`Best done with: ${t.together.map((n) => `#${n}`).join(", ")}`] : []),
        `Depends on: ${t.dependsOn.map((d) => `#${d}`).join(", ") || "-"}`,
        ...(shares.length ? [`Shares files with: ${shares.join(", ")}`] : []),
        `Approach: ${t.approach}`,
        `Question: ${t.question || "-"}`,
        `Mockup approval: ${t.approval || "-"}`,
      ].join("\n");
    })
    .join("\n\n");
  return `Answer open questions on the issues. Each plan run rewrites this file.\n\n${sections}\n`;
}
