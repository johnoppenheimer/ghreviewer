import { useSyncExternalStore } from "react";
import type { Config, Epic, Finding, Next, PrDetail, PrSummary, Run, TicketRef } from "./api";

// Inbox ranking, stacks, filtering, sidebarItems, inScope, canApprove, pickedByDefault and botReviews have a Rust twin
// for the TUI (src-tauri/core/src/inbox.rs): change both, with their tests.

export type SideItem =
  | { key: string; kind: "run"; run: Run }
  | { key: "all"; kind: "all"; total: number; unread: number }
  | { key: string; kind: "org"; org: string; total: number; unread: number; collapsed: boolean }
  | {
      key: string;
      kind: "repo";
      repo: string;
      name: string;
      total: number;
      unread: number;
      pinned: boolean;
      hidden: boolean;
    };

type Counts = { total: number; unread: number };

function count(map: Map<string, Counts>, key: string, pr: PrSummary) {
  const c = map.get(key) ?? { total: 0, unread: 0 };
  c.total++;
  if (pr.unread) c.unread++;
  map.set(key, c);
}

const orgOf = (repo: string) => repo.split("/")[0];

/** Smart inbox ranks, most urgent first. */
const NEXT_ORDER: Next[] = [
  "back",
  "feedback",
  "updated",
  "failing",
  "new",
  "ready",
  "waiting",
  "done",
];

/** Color class of each smart inbox state. */
export const NEXT_CLASS: Record<Next, string> = {
  back: "accent",
  feedback: "warn",
  updated: "accent",
  failing: "fail",
  new: "",
  ready: "ok",
  waiting: "dim",
  done: "dim",
};

/** Nothing to do on it for now: below the smart inbox's "can wait" line, dimmed. */
export const canWait = (pr: PrSummary) =>
  pr.next === "waiting" || pr.next === "done" || !!pr.snoozedUntil;

/** Snooze lengths offered: days and label. */
export const SNOOZES: [number, string][] = [
  [1, "1 day"],
  [3, "3 days"],
  [7, "1 week"],
];

// Snoozed PRs come last among those that can wait.
const rank = (p: PrSummary) =>
  p.snoozedUntil ? NEXT_ORDER.length : p.next ? NEXT_ORDER.indexOf(p.next) : NEXT_ORDER.length + 1;

/** Most urgent first, newest first within a rank (the sort is stable). */
export const byNext = (prs: PrSummary[]): PrSummary[] => [...prs].sort((a, b) => rank(a) - rank(b));

/** Flat sidebar: All, then orgs (with PRs first) and their repos (pinned, then with PRs, then the rest). */
export function sidebarItems(opts: {
  repos: string[];
  inbox: PrSummary[];
  pinned: string[];
  hidden: string[];
  collapsed: Set<string>;
  showHidden: boolean;
  /** Hide repos with no PRs in the inbox (pinned repos stay). */
  onlyWithPrs?: boolean;
  filter: string;
}): SideItem[] {
  const { inbox, collapsed, showHidden, onlyWithPrs } = opts;
  const filter = opts.filter.toLowerCase();
  const pinned = new Set(opts.pinned);
  const hidden = new Set(opts.hidden);
  const byRepo = new Map<string, Counts>();
  const byOrg = new Map<string, Counts>();
  for (const pr of inbox) {
    count(byRepo, pr.repo, pr);
    count(byOrg, orgOf(pr.repo), pr);
  }

  const orgs = new Map<string, string[]>();
  for (const repo of new Set([...opts.repos, ...byRepo.keys()])) {
    if (hidden.has(repo) && !showHidden) continue;
    if (onlyWithPrs && !byRepo.has(repo) && !pinned.has(repo)) continue;
    if (filter && !repo.toLowerCase().includes(filter)) continue;
    const org = orgOf(repo);
    orgs.set(org, [...(orgs.get(org) ?? []), repo]);
  }

  const rank = (has: boolean, a: string, hasB: boolean, b: string) =>
    Number(hasB) - Number(has) || a.localeCompare(b, undefined, { sensitivity: "base" });
  const orgNames = [...orgs.keys()].sort((a, b) => rank(byOrg.has(a), a, byOrg.has(b), b));

  const items: SideItem[] = [
    { key: "all", kind: "all", total: inbox.length, unread: inbox.filter((p) => p.unread).length },
  ];
  for (const org of orgNames) {
    const isCollapsed = collapsed.has(org) && !filter;
    items.push({
      key: `org:${org}`,
      kind: "org",
      org,
      collapsed: isCollapsed,
      ...(byOrg.get(org) ?? { total: 0, unread: 0 }),
    });
    if (isCollapsed) continue;
    const repos = orgs
      .get(org)!
      .sort(
        (a, b) =>
          Number(pinned.has(b)) - Number(pinned.has(a)) || rank(byRepo.has(a), a, byRepo.has(b), b),
      );
    for (const repo of repos) {
      items.push({
        key: `repo:${repo}`,
        kind: "repo",
        repo,
        name: repo.slice(org.length + 1),
        pinned: pinned.has(repo),
        hidden: hidden.has(repo),
        ...(byRepo.get(repo) ?? { total: 0, unread: 0 }),
      });
    }
  }
  return items;
}

/** Sidebar rows for agent runs that are going or not looked at yet; above All. */
export const runItems = (runs: Run[]): SideItem[] =>
  runs.map((run) => ({ key: `run:${run.prId}:${run.prompt}`, kind: "run", run }));

/** Whether a PR belongs to the sidebar selection (`all`, `org:<org>`, `repo:<owner/name>`). */
export function inScope(pr: PrSummary, key: string): boolean {
  if (key.startsWith("org:")) return orgOf(pr.repo) === key.slice(4);
  if (key.startsWith("repo:")) return pr.repo === key.slice(5);
  return true;
}

/**
 * Tree lines of a stacked row at `depth`. `last`: no sibling below it, so its `L` doesn't carry on.
 * `down`: a line drops from it to its children. `through`: shallower levels whose line passes by.
 */
export type Graph = { depth: number; last: boolean; down: boolean; through: number[] };
export type PrRow = { pr: PrSummary; dim: boolean; graph: Graph | null };

/**
 * `all` (newest first) grouped into stacks, a PR sitting under the one whose head branch it merges
 * into. Stacks come in order of their newest shown PR. Ancestors of a shown PR come along dimmed.
 */
export function stackRows(all: PrSummary[], shown: (pr: PrSummary) => boolean): PrRow[] {
  const byHead = new Map(all.flatMap((p) => (p.headRef ? [[`${p.repo}:${p.headRef}`, p]] : [])));
  const parentOf = (p: PrSummary) => {
    const q = byHead.get(`${p.repo}:${p.baseRef}`);
    return q === p ? undefined : q;
  };
  const visible = all.filter(shown);
  const inTree = new Set(visible);
  const dim = new Set<PrSummary>();
  for (const p of visible)
    for (let q = parentOf(p); q && !inTree.has(q); q = parentOf(q)) {
      inTree.add(q);
      dim.add(q);
    }
  const kids = new Map<PrSummary, PrSummary[]>();
  for (const p of all) {
    const q = inTree.has(p) ? parentOf(p) : undefined;
    if (q && inTree.has(q)) kids.set(q, [...(kids.get(q) ?? []), p]);
  }
  const rows: PrRow[] = [];
  const done = new Set<PrSummary>();
  // `open[c]`: the line at level `c` continues below this subtree, to a later sibling.
  const place = (p: PrSummary, depth: number, last: boolean, open: number[]) => {
    done.add(p);
    const ks = (kids.get(p) ?? []).filter((k) => !done.has(k));
    const graph = { depth, last, down: ks.length > 0, through: open };
    rows.push({ pr: p, dim: dim.has(p), graph });
    const below = depth > 0 && !last ? [...open, depth - 1] : open;
    ks.forEach((k, i) => !done.has(k) && place(k, depth + 1, i === ks.length - 1, below));
  };
  for (const p of visible) {
    let root = p;
    const climbed = new Set([p]);
    // `climbed` stops at a branch cycle (a → b → a) instead of looping.
    for (let q = parentOf(p); q && inTree.has(q) && !climbed.has(q); q = parentOf(q)) {
      climbed.add(q);
      root = q;
    }
    if (done.has(root)) continue;
    const start = rows.length;
    place(root, 0, true, []);
    if (rows.length - start === 1) rows[start].graph = null;
  }
  return rows;
}

/**
 * The most urgent shown PR of each stack, at the stack's first row (`undefined` on the others).
 * Stacks made from `byNext` order come in the order of their leads.
 */
export function stackLeads(rows: PrRow[]): (PrSummary | undefined)[] {
  const leads: (PrSummary | undefined)[] = rows.map(() => undefined);
  let start = 0;
  rows.forEach((r, i) => {
    if (!r.graph || r.graph.depth === 0) start = i;
    const lead = leads[start];
    if (!r.dim && (!lead || rank(r.pr) < rank(lead))) leads[start] = r.pr;
  });
  return leads;
}

/** What the inbox lists: rows (`i` indexes the layout's rows), and the lines between them. */
export type InboxItem =
  | { kind: "row"; i: number; row: PrRow; lead?: PrSummary; later: boolean }
  | { kind: "wait"; count: number; nothing: boolean }
  | { kind: "epic"; epic: Epic | null; count: number };

/**
 * The stacked `stacked` rows as the inbox lists them. With epics, a block per epic in the order of
 * its first stack (its most urgent, in the smart inbox), then the PRs with no epic. A stack goes in
 * every epic of its lead. The smart inbox's "can wait" line goes between epic blocks, and again
 * within the no-epic PRs. Rows can repeat, so the layout has its own. Like `layout` in inbox.rs.
 */
export function inboxLayout(
  stacked: PrRow[],
  smart: boolean,
): { rows: PrRow[]; items: InboxItem[] } {
  const leads = stackLeads(stacked);
  const stacks: { lead: PrSummary; rows: PrRow[] }[] = [];
  stacked.forEach((r, i) => {
    if (!r.graph || r.graph.depth === 0) stacks.push({ lead: leads[i] ?? r.pr, rows: [] });
    stacks[stacks.length - 1].rows.push(r);
  });
  type Stack = (typeof stacks)[number];
  const groups = new Map<string, { epic: Epic; stacks: Stack[] }>();
  const loose: Stack[] = [];
  for (const s of stacks) {
    const epics = s.lead.jira.flatMap((t) => (t.epic ? [t.epic] : []));
    if (!epics.length) loose.push(s);
    for (const e of new Map(epics.map((e) => [e.key, e])).values()) {
      if (!groups.has(e.key)) groups.set(e.key, { epic: e, stacks: [] });
      groups.get(e.key)!.stacks.push(s);
    }
  }
  const blocks: { epic: Epic | null; stacks: Stack[] }[] = [...groups.values()];
  const heads = blocks.length > 0;
  blocks.push({ epic: null, stacks: loose });

  const later = (s: Stack) => smart && canWait(s.lead);
  const shown = (ss: Stack[]) => ss.reduce((n, s) => n + s.rows.filter((r) => !r.dim).length, 0);
  let nothing = stacks.every(later);
  const rows: PrRow[] = [];
  const items: InboxItem[] = [];
  const wait = (count: number) => {
    items.push({ kind: "wait", count, nothing });
    nothing = false;
  };
  let epicWaited = false;
  blocks.forEach(({ epic, stacks: ss }, b) => {
    if (!ss.length) return;
    // Blocks come ranked by their first stack: once one can wait, all the next ones can.
    if (epic && !epicWaited && later(ss[0])) {
      wait(shown(blocks.slice(b).flatMap((g) => (g.epic ? g.stacks : []))));
      epicWaited = true;
    }
    if (heads) items.push({ kind: "epic", epic, count: shown(ss) });
    let waited = !!epic;
    ss.forEach((s, k) => {
      if (!waited && later(s)) {
        wait(shown(ss.slice(k)));
        waited = true;
      }
      s.rows.forEach((row, j) => {
        const lead = smart && j === 0 && s.lead !== row.pr ? s.lead : undefined;
        items.push({ kind: "row", i: rows.length, row, lead, later: later(s) });
        rows.push(row);
      });
    });
  });
  return { rows, items };
}

/** Where j/k stop in the inbox: epic headers and each PR once. `id` is the PR's, or `epic:<key>`. */
export type Stop = { id: string; pr?: PrSummary; epic?: Epic };
export function inboxStops(items: InboxItem[]): Stop[] {
  const stops = new Map<string, Stop>();
  for (const it of items) {
    if (it.kind === "row")
      stops.set(it.row.pr.id, stops.get(it.row.pr.id) ?? { id: it.row.pr.id, pr: it.row.pr });
    else if (it.kind === "epic" && it.epic)
      stops.set(`epic:${it.epic.key}`, { id: `epic:${it.epic.key}`, epic: it.epic });
  }
  return [...stops.values()];
}

/** An 8-cell progress bar, as its filled and empty parts. */
export function progressCells(done: number, total: number): [string, string] {
  const n = Math.min(8, Math.round((done / total) * 8));
  return ["▰".repeat(n), "▱".repeat(8 - n)];
}

export function matchesFilter(pr: PrSummary, filter: string): boolean {
  const f = filter.toLowerCase();
  return !f || `${pr.repo}#${pr.number} ${pr.title} ${pr.author}`.toLowerCase().includes(f);
}

/**
 * Whether `viewer` can approve the PR: open, someone else's, and its head not approved by them yet.
 * Uses their latest opinionated review, because replying to a thread after approving makes a
 * newer "commented" review that doesn't undo the approval.
 */
export function canApprove(pr: PrDetail, viewer: string | null | undefined): boolean {
  if (!viewer || pr.state !== "OPEN" || pr.author?.login === viewer) return false;
  const mine = pr.latestOpinionatedReviews?.nodes.find((r) => r?.author?.login === viewer);
  return !(mine?.state === "APPROVED" && mine.commit?.oid === pr.headRefOid);
}

/**
 * Whether showing `selected` should mark it read: only a PR you picked (`prId`). The first row
 * also shows when nothing is picked or the picked PR left the inbox, and each sync can change it.
 * Not while moving through repos (`focus` 0) either: that only previews each repo's first PR.
 */
export function shouldMarkRead(
  selected: PrSummary | null,
  prId: string | null,
  focus: number,
): boolean {
  return !!selected?.unread && selected.id === prId && focus !== 0;
}

/** Index after moving `delta` from `current` (clamped), or jumping to an end with ±Infinity. */
export function step(len: number, current: number, delta: number): number {
  if (len === 0) return -1;
  return Math.max(0, Math.min(len - 1, current + delta));
}

export function relTime(iso: string | number, now = Date.now()): string {
  const s = Math.max(0, (now - new Date(iso).getTime()) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d`;
  if (s < 86400 * 365) return `${Math.floor(s / (86400 * 30))}mo`;
  return `${Math.floor(s / (86400 * 365))}y`;
}

/** Glyph + color class for a check rollup, CheckRun conclusion or status state. */
export function checkGlyph(state: string | null | undefined): [string, string] {
  switch (state) {
    case "SUCCESS":
      return ["✓", "ok"];
    case "FAILURE":
    case "ERROR":
    case "TIMED_OUT":
    case "CANCELLED":
    case "ACTION_REQUIRED":
    case "STARTUP_FAILURE":
      return ["✗", "fail"];
    case "NEUTRAL":
    case "SKIPPED":
    case "STALE":
      return ["○", "dim"];
    case null:
    case undefined:
      return ["", "dim"];
    default:
      return ["●", "warn"];
  }
}

export const REVIEW_LABEL: Record<string, [string, string]> = {
  APPROVED: ["approved", "ok"],
  CHANGES_REQUESTED: ["changes", "fail"],
  REVIEW_REQUIRED: ["review", "dim"],
  COMMENTED: ["commented", "dim"],
  DISMISSED: ["dismissed", "dim"],
  PENDING: ["pending", "dim"],
};

/** Color class of a Jira status category: to do, in progress, done. */
export const jiraClass = (category: string) =>
  ({ indeterminate: "accent", done: "ok" })[category] ?? "dim";

/** A PR title cut around its Jira ticket keys, each key with its ticket. */
export function titleParts(
  title: string,
  tickets: TicketRef[],
): { text: string; ticket?: TicketRef }[] {
  if (!tickets.length) return [{ text: title }];
  // Keys are letters, digits, `-` and `_` (jira.rs `keys`), so they're safe in a pattern.
  const keys = new RegExp(`\\b(${tickets.map((t) => t.key).join("|")})\\b`, "i");
  return title.split(keys).map((text) => ({
    text,
    ticket: tickets.find((t) => t.key === text.toUpperCase()),
  }));
}

/** `ghimg://` for an image file in a GitHub repo, which Rust fetches with the token. */
export function ghImageSrc(src: string): string | undefined {
  const m = src.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:blob|raw)\/([^?#]+)/);
  return m ? `ghimg://localhost/${m[1]}/${m[2]}` : undefined;
}

/** `cache[key]`, made if missing; the cache keeps the `max` most recently used keys. */
export function recent<K, V>(cache: Map<K, V>, key: K, max: number, make: () => V): V {
  const v = cache.get(key) ?? make();
  cache.delete(key);
  cache.set(key, v);
  for (const k of cache.keys()) {
    if (cache.size <= max) break;
    cache.delete(k);
  }
  return v;
}

/** Review bots by GitHub login, and the name of their tab. */
const BOTS: Record<string, string> = { "greptile-apps": "greptile", coderabbitai: "coderabbit" };

/** A bot's open review threads on a PR, as findings to pick; `key` changes with the threads. */
export type BotReview = { bot: string; key: string; findings: Finding[] };

export function botReviews(pr: PrDetail): BotReview[] {
  const out: BotReview[] = [];
  for (const t of pr.reviewThreads?.nodes ?? []) {
    const c = t?.comments?.nodes?.[0];
    const bot = BOTS[c?.author?.login ?? ""];
    if (!t || !c || !bot || t.isResolved) continue;
    const text = c.body ?? c.bodyHTML;
    const title = text.match(/\*\*(.+?)\*\*|<strong>(.+?)<\/strong>/);
    // Greptile's badge: <img alt="P1" ...>.
    const severity = text.match(/alt="(P\d)"/)?.[1] ?? "";
    // Without the title and the bot's HTML badges and links.
    const body =
      c.body === undefined
        ? c.bodyHTML
        : c.body
            .split(/\n\s*\n/)
            .filter((p) => !(title && p.includes(title[0])) && !p.trimStart().startsWith("<"))
            .join("\n\n");
    let review = out.find((r) => r.bot === bot);
    if (!review) out.push((review = { bot, key: "", findings: [] }));
    review.key += t.id;
    review.findings.push({
      severity: [severity, t.isOutdated && "outdated"].filter(Boolean).join(" "),
      title: title?.[1] ?? title?.[2] ?? "comment",
      body,
      path: t.path,
      line: t.line ?? t.originalLine,
    });
  }
  return out;
}

/** Findings ticked until you change it: all but nits and Greptile's lowest priority. */
export const pickedByDefault = (f: Finding) => !["nit", "P2"].includes(f.severity.split(" ")[0]);

/**
 * A unified-diff patch of the last `n` lines of a review comment's hunk, for `PatchDiff`.
 * GitHub's diffHunk ends at the commented line, so the tail is the useful context; the `@@`
 * header is recomputed so line numbers stay right.
 */
export function tailPatch(path: string, hunk: string, n: number): string {
  const [head, ...body] = hunk.replace(/\n$/, "").split("\n");
  const m = head.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
  const files = `--- a/${path}\n+++ b/${path}\n`;
  if (!m) return files + hunk;
  const skip = body.slice(0, Math.max(0, body.length - n));
  const keep = body.slice(skip.length);
  const old = (l: string) => l[0] === " " || l[0] === "-" || l === "";
  const neu = (l: string) => l[0] === " " || l[0] === "+" || l === "";
  const count = (ls: string[], f: (l: string) => boolean) => ls.filter(f).length;
  const oldStart = +m[1] + count(skip, old);
  const newStart = +m[2] + count(skip, neu);
  return `${files}@@ -${oldStart},${count(keep, old)} +${newStart},${count(keep, neu)} @@${m[3]}\n${keep.join("\n")}\n`;
}

// Called lazily: the tests import this module in Node, which has no matchMedia.
const darkQuery = () => matchMedia("(prefers-color-scheme: dark)");
export const isDark = () => darkQuery().matches;
// Module-level, so React doesn't resubscribe on every render.
const onScheme = (f: () => void) => {
  const q = darkQuery();
  q.addEventListener("change", f);
  return () => q.removeEventListener("change", f);
};
/** The name under `themes` in use: `theme`, or its dark or light one as the system switches. */
export function useThemeName(theme: Config["theme"] | undefined): string | undefined {
  const dark = useSyncExternalStore(onScheme, isDark);
  return typeof theme === "object" ? (dark ? theme.dark : theme.light) : theme;
}
