import { expect, test } from "bun:test";
import type { PrDetail, PrSummary } from "./api";
import { createKeymap } from "./keys";
import {
  botReviews,
  byNext,
  canApprove,
  canWait,
  ghImageSrc,
  inScope,
  inboxLayout,
  inboxStops,
  jiraClass,
  pickedByDefault,
  recent,
  relTime,
  shouldMarkRead,
  sidebarItems,
  stackLeads,
  stackRows,
  tailPatch,
  step,
  titleParts,
} from "./model";

const key = (
  k: string,
  mods: Partial<{ ctrlKey: boolean; shiftKey: boolean; metaKey: boolean }> = {},
) => ({
  key: k,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
});

test("keymap decodes vim keys and gg", () => {
  const km = createKeymap();
  expect(km(key("j"))).toBe("down");
  expect(km(key("g"))).toBeNull();
  expect(km(key("g"))).toBe("top");
  expect(km(key("g"))).toBeNull();
  expect(km(key("j"))).toBe("down"); // pending g dropped
  expect(km(key("g"))).toBeNull();
  expect(km(key("G"))).toBe("bottom");
  expect(km(key("d", { ctrlKey: true }))).toBe("pageDown");
  expect(km(key("Tab", { shiftKey: true }))).toBe("left");
  expect(km(key("r", { metaKey: true }))).toBe("refresh");
  expect(km(key("r"))).toBe("runPrompt");
  expect(km(key("}"))).toBe("nextFile");
  expect(km(key("a"))).toBe("approve");
  expect(km(key("z"))).toBe("snooze");
  expect(km(key("c", { metaKey: true }))).toBeNull();
});

test("titleParts cuts a title around its Jira keys", () => {
  const ti = { key: "TI-1", category: "done" };
  expect(titleParts("no ticket", [])).toEqual([{ text: "no ticket" }]);
  expect(titleParts("[ti-1][TI-12] fix", [ti])).toEqual([
    { text: "[", ticket: undefined },
    { text: "ti-1", ticket: ti },
    { text: "][TI-12] fix", ticket: undefined },
  ]);
  expect([jiraClass("new"), jiraClass("indeterminate"), jiraClass("done")]).toEqual([
    "dim",
    "accent",
    "ok",
  ]);
});

const pr = (repo: string, unread = false): PrSummary => ({
  id: `${repo}-${Math.random()}`,
  number: 1,
  title: "t",
  url: "",
  repo,
  author: "bob",
  isDraft: false,
  state: "OPEN",
  createdAt: "",
  updatedAt: "",
  reviewDecision: null,
  checks: null,
  lastOthersActivityAt: null,
  rules: [],
  unread,
  baseRef: "main",
  headRef: null,
  context: false,
  jira: [],
  next: null,
  snoozedUntil: null,
});

test("smart inbox ranks by state, stacks by their most urgent PR", () => {
  const at = (repo: string, next: PrSummary["next"], unread = false) => ({
    ...pr(repo, unread),
    next,
  });
  const inbox = [
    at("a/1", "waiting", true),
    at("a/2", "new", true),
    at("a/3", "back"),
    at("a/4", null),
    at("a/5", "new"),
    at("a/6", "done"),
  ];
  expect(byNext(inbox).map((p) => p.repo)).toEqual(["a/3", "a/2", "a/5", "a/1", "a/6", "a/4"]);
  expect(canWait(inbox[0]) && canWait(inbox[5]) && !canWait(inbox[3])).toBe(true);
  // A snoozed PR can wait, whatever its state, and comes after the ones that are done.
  const snoozed = { ...at("a/7", "back"), snoozedUntil: 1 };
  expect(canWait(snoozed)).toBe(true);
  expect(byNext([snoozed, ...inbox]).map((p) => p.repo)).toEqual([
    "a/3",
    "a/2",
    "a/5",
    "a/1",
    "a/6",
    "a/7",
    "a/4",
  ]);

  // A waiting root with a `back` child ranks as `back`; its greyed parent doesn't count.
  const stacked = (p: PrSummary, head: string, base: string, context = false) => ({
    ...p,
    headRef: head,
    baseRef: base,
    context,
  });
  const parent = stacked(at("o/r", "new"), "p", "main", true);
  const root = stacked(at("o/r", "waiting"), "a", "p");
  const child = stacked(at("o/r", "back"), "b", "a");
  const alone = stacked(at("o/r", "new"), "c", "main");
  const done = stacked(at("o/r", "done"), "d", "main");
  const rows = stackRows(byNext([done, root, alone, child, parent]), (p) => !p.context);
  expect(rows.map((r) => r.pr)).toEqual([parent, root, child, alone, done]);
  expect(stackLeads(rows)).toEqual([child, undefined, undefined, alone, done]);
});

test("inboxLayout groups stacks by epic, the can wait line between blocks (as inbox.rs)", () => {
  const withEpics = (n: number, next: PrSummary["next"], epics: string[]): PrSummary => ({
    ...pr("o/r"),
    number: n,
    next,
    jira: epics.map((key) => ({
      key: `T-${n}`,
      category: "new",
      epic: { key, url: "", summary: "", category: "", done: 0, total: 0 },
    })),
  });
  // Ranked as the smart inbox does; #1 names tickets in two epics.
  const prs = [
    withEpics(1, "back", ["E1", "E2"]),
    withEpics(2, "new", []),
    withEpics(3, "ready", ["E2"]),
    withEpics(4, "waiting", ["E3"]),
    withEpics(5, "waiting", []),
  ];
  const show = (all: PrSummary[], smart: boolean) =>
    inboxLayout(
      stackRows(all, () => true),
      smart,
    ).items.map((it) =>
      it.kind === "row"
        ? `#${it.row.pr.number}${it.later ? "~" : ""}`
        : it.kind === "wait"
          ? `wait ${it.count} ${it.nothing}`
          : `${it.epic?.key ?? "-"} ${it.count}`,
    );
  expect(show(prs, true)).toEqual([
    "E1 1",
    "#1",
    "E2 2",
    "#1",
    "#3",
    "wait 1 false",
    "E3 1",
    "#4~",
    "- 2",
    "#2",
    "wait 1 false",
    "#5~",
  ]);
  // No epics: the plain smart inbox, and nothing needs you when all can wait.
  const plain = prs.map((p) => ({ ...p, jira: [] }));
  expect(show(plain, true)).toEqual(["#1", "#2", "#3", "wait 2 false", "#4~", "#5~"]);
  expect(show([withEpics(4, "waiting", [])], true)).toEqual(["wait 1 true", "#4~"]);
  expect(show(prs, false).some((s) => s.startsWith("wait"))).toBe(false);
  // j/k stop on each epic and each PR once; "no epic" isn't a stop.
  const stops = inboxStops(
    inboxLayout(
      stackRows(prs, () => true),
      true,
    ).items,
  );
  const [p1, p2, p3, p4, p5] = prs.map((p) => p.id);
  expect(stops.map((s) => s.id)).toEqual(["epic:E1", p1, "epic:E2", p3, "epic:E3", p4, p2, p5]);
  expect(stops[0].epic?.key).toBe("E1");
});

test("sidebar orders orgs and repos, counts, hides, filters", () => {
  const base = {
    repos: ["zeta/a", "acme/web", "acme/api", "acme/old", "acme/tools"],
    inbox: [pr("acme/web", true), pr("acme/web"), pr("ext/lib")],
    pinned: ["acme/tools"],
    hidden: ["acme/old"],
    collapsed: new Set<string>(),
    showHidden: false,
    onlyWithPrs: false,
    filter: "",
  };
  const keys = (opts = base) => sidebarItems(opts).map((i) => i.key);
  expect(keys()).toEqual([
    "all",
    "org:acme",
    "repo:acme/tools",
    "repo:acme/web",
    "repo:acme/api",
    "org:ext",
    "repo:ext/lib",
    "org:zeta",
    "repo:zeta/a",
  ]);
  const items = sidebarItems(base);
  expect(items[0]).toMatchObject({ total: 3, unread: 1 });
  expect(items[1]).toMatchObject({ total: 2, unread: 1 });
  expect(keys({ ...base, showHidden: true })).toContain("repo:acme/old");
  expect(keys({ ...base, onlyWithPrs: true })).toEqual([
    "all",
    "org:acme",
    "repo:acme/tools",
    "repo:acme/web",
    "org:ext",
    "repo:ext/lib",
  ]);
  expect(keys({ ...base, collapsed: new Set(["acme"]) }).slice(0, 3)).toEqual([
    "all",
    "org:acme",
    "org:ext",
  ]);
  expect(keys({ ...base, filter: "WEB", collapsed: new Set(["acme"]) })).toEqual([
    "all",
    "org:acme",
    "repo:acme/web",
  ]);
});

test("scope, step, relTime", () => {
  expect(inScope(pr("acme/web"), "org:acme")).toBe(true);
  expect(inScope(pr("acme/web"), "org:acm")).toBe(false);
  expect(inScope(pr("acme/web"), "repo:acme/web")).toBe(true);
  expect(inScope(pr("acme/web"), "all")).toBe(true);
  expect(step(5, 0, -1)).toBe(0);
  expect(step(5, 2, Infinity)).toBe(4);
  expect(step(0, 0, 1)).toBe(-1);
  const now = Date.parse("2026-01-10T00:00:00Z");
  expect(relTime("2026-01-09T23:59:30Z", now)).toBe("now");
  expect(relTime("2026-01-09T21:00:00Z", now)).toBe("3h");
  expect(relTime("2026-01-07T00:00:00Z", now)).toBe("3d");
});

test("ghImageSrc: repo files through ghimg://, other images as they are", () => {
  expect(ghImageSrc("https://github.com/acme/web/blob/afa42c65/docs/a%20b.png?raw=true")).toBe(
    "ghimg://localhost/acme/web/afa42c65/docs/a%20b.png",
  );
  expect(ghImageSrc("https://github.com/acme/web/raw/main/x.png")).toBe(
    "ghimg://localhost/acme/web/main/x.png",
  );
  expect(ghImageSrc("https://camo.githubusercontent.com/abc")).toBeUndefined();
  expect(ghImageSrc("https://github.com/user-attachments/assets/123")).toBeUndefined();
});

test("canApprove: open, not mine, head not approved by me yet", () => {
  const pr = (extra: Partial<PrDetail> = {}) =>
    ({ state: "OPEN", headRefOid: "h2", author: { login: "bob" }, ...extra }) as PrDetail;
  const mine = (state: string, oid: string) => ({
    latestOpinionatedReviews: { nodes: [{ author: { login: "me" }, state, commit: { oid } }] },
  });
  expect(canApprove(pr(), "me")).toBe(true);
  expect(canApprove(pr(), null)).toBe(false);
  expect(canApprove(pr({ author: { login: "me" } }), "me")).toBe(false);
  expect(canApprove(pr({ state: "MERGED" }), "me")).toBe(false);
  expect(canApprove(pr(mine("APPROVED", "h2")), "me")).toBe(false);
  // New commits since, or changes requested: approve again.
  expect(canApprove(pr(mine("APPROVED", "h1")), "me")).toBe(true);
  expect(canApprove(pr(mine("CHANGES_REQUESTED", "h2")), "me")).toBe(true);
});

test("stackRows nests stacks as a tree and dims ancestors that aren't shown", () => {
  const mk = (n: number, base: string, head: string | null, extra: Partial<PrSummary> = {}) =>
    ({ id: `${n}`, number: n, repo: "o/r", baseRef: base, headRef: head, ...extra }) as PrSummary;
  // Newest first: 4 is on 3, which is on 2 (not mine); 5 is alone; 6/7 form a cycle.
  const all = [
    mk(4, "b3", "b4"),
    mk(5, "main", "b5"),
    mk(3, "b2", "b3", { context: true }),
    mk(9, "b4", null, { context: true }),
    mk(2, "main", "b2", { context: true }),
    mk(6, "b7", "b6"),
    mk(7, "b6", "b7"),
    mk(8, "b4", "b8", { repo: "o/other" }),
    // A branching stack keeps its full nesting.
    mk(20, "main", "c20", { repo: "o/b" }),
    mk(21, "c20", "c21", { repo: "o/b" }),
    mk(22, "c20", "c22", { repo: "o/b" }),
    mk(23, "c21", "c23", { repo: "o/b" }),
  ];
  const rows = stackRows(all, (p) => !p.context);
  expect(rows.map((r) => [r.pr.number, r.graph?.depth ?? null, r.dim])).toEqual([
    [2, 0, true],
    [3, 1, true],
    [4, 2, false],
    [5, null, false],
    [7, 0, false],
    [6, 1, false],
    [8, null, false],
    [20, 0, false],
    [21, 1, false],
    [23, 2, false],
    [22, 1, false],
  ]);
  const g = (n: number) => rows.find((r) => r.pr.number === n)!.graph;
  expect(g(2)).toEqual({ depth: 0, last: true, down: true, through: [] });
  expect(g(4)).toEqual({ depth: 2, last: true, down: false, through: [] });
  expect(g(20)).toEqual({ depth: 0, last: true, down: true, through: [] });
  expect(g(21)).toEqual({ depth: 1, last: false, down: true, through: [] });
  // 21 has a sibling below (22), so level 0's line runs past 21's child.
  expect(g(23)).toEqual({ depth: 2, last: true, down: false, through: [0] });
  expect(g(22)).toEqual({ depth: 1, last: true, down: false, through: [] });
  expect(stackRows(all, (p) => p.number === 5).map((r) => r.pr.number)).toEqual([5]);
});

test("shouldMarkRead: only an unread PR you picked, and not while browsing repos", () => {
  const unread = { id: "a", unread: true } as PrSummary;
  expect(shouldMarkRead(unread, "a", 1)).toBe(true);
  expect(shouldMarkRead(unread, "a", 2)).toBe(true);
  expect(shouldMarkRead(unread, "a", 0)).toBe(false);
  // The first row shown because nothing is picked, or the picked PR left the inbox.
  expect(shouldMarkRead(unread, null, 1)).toBe(false);
  expect(shouldMarkRead(unread, "gone", 1)).toBe(false);
  expect(shouldMarkRead({ ...unread, unread: false }, "a", 1)).toBe(false);
  expect(shouldMarkRead(null, null, 1)).toBe(false);
});

test("botReviews turns open bot threads into findings", () => {
  const body =
    '<a href="#"><img alt="P1" src="x"></a> **Leaks a handle**\n\nClose it.\n\n<a href="y">Fix in Cursor</a>';
  const thread = (id: string, login: string, extra: object = {}) => ({
    id,
    path: "a.rs",
    line: 3,
    originalLine: 2,
    isResolved: false,
    isOutdated: false,
    comments: { nodes: [{ body, bodyHTML: "", author: { login } }] },
    ...extra,
  });
  const pr = {
    reviewThreads: {
      nodes: [
        thread("1", "greptile-apps"),
        thread("2", "greptile-apps", { isResolved: true }),
        thread("3", "bob"),
        thread("4", "greptile-apps", { isOutdated: true, line: null }),
      ],
    },
  } as unknown as PrDetail;
  const [r, ...rest] = botReviews(pr);
  expect(rest).toEqual([]);
  expect(r.bot).toBe("greptile");
  expect(r.key).toBe("14");
  expect(r.findings[0]).toEqual({
    severity: "P1",
    title: "Leaks a handle",
    body: "Close it.",
    path: "a.rs",
    line: 3,
  });
  expect(r.findings[1]).toMatchObject({ severity: "P1 outdated", line: 2 });
  expect(pickedByDefault(r.findings[1])).toBe(true);
  expect(pickedByDefault({ ...r.findings[0], severity: "P2 outdated" })).toBe(false);
});

test("tailPatch keeps the end of a hunk with its line numbers", () => {
  const hunk = "@@ -10,4 +10,5 @@ fn main() {\n a\n-b\n+c\n+d\n e";
  expect(tailPatch("x.rs", hunk, 3)).toBe(
    "--- a/x.rs\n+++ b/x.rs\n@@ -12,1 +11,3 @@ fn main() {\n+c\n+d\n e\n",
  );
  expect(tailPatch("x.rs", hunk, 8)).toBe(
    "--- a/x.rs\n+++ b/x.rs\n@@ -10,3 +10,4 @@ fn main() {\n a\n-b\n+c\n+d\n e\n",
  );
});

test("recent keeps the most recently used keys", () => {
  const cache = new Map<string, number>();
  for (const k of ["a", "b", "c"]) recent(cache, k, 2, () => k.length);
  expect([...cache.keys()]).toEqual(["b", "c"]);
  expect(recent(cache, "b", 2, () => 9)).toBe(1); // a hit isn't remade, and becomes the newest
  recent(cache, "d", 2, () => 1);
  expect([...cache.keys()]).toEqual(["b", "d"]);
});
