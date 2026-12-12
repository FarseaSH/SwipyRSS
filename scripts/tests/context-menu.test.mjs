import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import ts from "typescript";

function compile(source, globals = {}) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, { exports, ...globals });
  return exports;
}
const { unreadIdsThroughArticle, contextMenuPosition, touchContextMenuPosition } = compile(readFileSync(new URL("../../src/features/article-list/contextMenu.ts", import.meta.url), "utf8"));
const articles = [
  { id: "one", feedId: "feed/a", isRead: false, publishedAt: 1 },
  { id: "two", feedId: "feed/b", isRead: false, publishedAt: 2 },
  { id: "three", feedId: "feed/a", isRead: true, publishedAt: 3 },
  { id: "four", feedId: "feed/a", isRead: false, publishedAt: 4 },
];

test("Read Above includes the target and previous loaded screens, skips read entries and excludes later entries", () => {
  assert.deepEqual(Array.from(unreadIdsThroughArticle(articles, "two")), ["one", "two"]);
  assert.deepEqual(Array.from(unreadIdsThroughArticle(articles, "three")), ["one", "two"]);
  assert.deepEqual(Array.from(unreadIdsThroughArticle(articles, "four")), ["one", "two", "four"]);
  assert.equal(unreadIdsThroughArticle(articles, "missing").length, 0);
  assert.equal(unreadIdsThroughArticle(articles.map((a) => ({ ...a, isRead: true })), "four").length, 0);
});

test("Menu independently flips all four corners, clamps, and respects visual viewport offsets", () => {
  const viewport = { left: 0, top: 0, width: 800, height: 600 };
  for (const [x, y, left, top] of [[20, 20, 20, 20], [790, 20, 510, 20], [20, 590, 20, 350], [790, 590, 510, 350]]) {
    assert.deepEqual({ ...contextMenuPosition(x, y, 280, 240, viewport) }, { left, top, opensAbove: top < y });
  }
  assert.deepEqual({ ...contextMenuPosition(0, 0, 280, 240, viewport) }, { left: 8, top: 8, opensAbove: false });
  assert.deepEqual({ ...contextMenuPosition(200, 110, 200, 100, { left: 100, top: 50, width: 220, height: 120 }) }, { left: 108, top: 58, opensAbove: true });
});

test("Touch menu follows the press horizontally, prefers above, and falls below near the top", () => {
  const viewport = { left: 0, top: 0, width: 390, height: 844 };
  const card = { left: 12, top: 400, width: 366, height: 104 };
  const above = touchContextMenuPosition(card, 176, 230, viewport, 150);
  assert.equal(above.left, 62);
  assert.equal(above.top + 230, card.top - 12);
  assert.equal(above.opensAbove, true);
  const below = touchContextMenuPosition({ ...card, top: 80 }, 176, 230, viewport, 150);
  assert.equal(below.left, 62);
  assert.equal(below.top, 80 + card.height + 12);
  assert.equal(below.opensAbove, false);
  for (const [x, left] of [[40, 12], [195, 107], [350, 202]]) {
    const position = touchContextMenuPosition(card, 176, 230, viewport, x);
    assert.equal(position.left, left);
    assert.equal(position.top, above.top, "horizontal contact must not change vertical placement");
  }
});

test("Touch menu uses the larger side and scrolls without covering the card", () => {
  const viewport = { left: 0, top: 0, width: 390, height: 400 };
  const above = touchContextMenuPosition({ left: 12, top: 200, width: 366, height: 104 }, 176, 230, viewport);
  assert.equal(above.top, 12);
  assert.equal(above.maxHeight, 176);
  const below = touchContextMenuPosition({ left: 12, top: 100, width: 366, height: 104 }, 176, 230, viewport);
  assert.equal(below.top, 216);
  assert.equal(below.maxHeight, 172);
});

test("Touch menu respects safe viewport offsets and keeps an oversized-card fallback usable", () => {
  const viewport = { left: 20, top: 50, width: 350, height: 500 };
  const position = touchContextMenuPosition({ left: 0, top: 320, width: 200, height: 100 }, 176, 100, viewport);
  assert.equal(position.left, 32);
  assert.equal(position.top, 208);
  const fallback = touchContextMenuPosition({ left: 20, top: 50, width: 350, height: 500 }, 176, 600, viewport);
  assert.equal(fallback.top, 62);
  assert.equal(fallback.maxHeight, 476);
  assert.equal(fallback.opensAbove, false);
});

test("Menu component routes touch to the card, mouse to the click, and repositions on viewport changes", () => {
  for (const input of ["touch", "mouse"]) {
    let position;
    let cardTop = 250;
    const callbacks = new Map();
    const observed = [];
    const card = { dataset: { articleId: "target" }, getBoundingClientRect: () => ({ left: 12, top: cardTop, width: 366, height: 104 }) };
    const menu = { style: {}, getBoundingClientRect: () => ({ width: 176, height: 240 }), focus() {} };
    const dependencies = {
      react: { useState: () => [null, (next) => { position = next; }], useLayoutEffect: (effect) => effect() },
      "react-dom": { createPortal: (node) => node },
      "react/jsx-runtime": { jsx: () => null, jsxs: () => null },
      "../contextMenu": { contextMenuPosition, touchContextMenuPosition },
    };
    const viewport = { offsetLeft: 20, offsetTop: 50, width: 350, height: 400, addEventListener: (name, fn) => callbacks.set(name, fn) };
    const { ArticleContextMenu } = compile(readFileSync(new URL("../../src/features/article-list/components/ArticleContextMenu.tsx", import.meta.url), "utf8"), {
      require: (name) => dependencies[name] ?? {},
      document: { querySelectorAll: () => [card], body: {} },
      window: { visualViewport: viewport, addEventListener() {} },
      getComputedStyle: () => ({ getPropertyValue: () => "0" }),
      ResizeObserver: class { observe(element) { observed.push(element); } },
    });
    ArticleContextMenu({ anchor: { articleId: "target", x: 50, y: 300, input }, menuRef: { current: menu }, article: {} });
    if (input === "touch") {
      assert.equal(position.top, 62);
      assert.equal(position.left, 32);
      assert.equal(position.opensAbove, true);
      assert.equal(menu.style.maxHeight, "176px");
      assert.ok(observed.includes(card));
      cardTop = 80;
      callbacks.get("resize")();
      assert.equal(position.top, 196);
      assert.equal(position.opensAbove, false);
      assert.equal(menu.style.maxHeight, "242px");
    } else {
      assert.deepEqual({ ...position }, { left: 50, top: 60, opensAbove: true });
      assert.equal(menu.style.maxHeight, "384px");
      assert.ok(!observed.includes(card));
    }
  }
});

// Run the real App callback against controlled asynchronous service boundaries, as in platform.test.
const app = ts.createSourceFile("App.tsx", readFileSync(new URL("../../src/app/App.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let callback;
function find(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(app) === "markFeedRead") callback = node.initializer.arguments[0].getText(app);
  ts.forEachChild(node, find);
}
find(app);
assert.ok(callback);
function scenario({ mode = "all", preview = false, page, counts, write } = {}) {
  const state = { articles: structuredClone(articles), continuation: "next-page", global: 8, counts: { "feed/a": 6, "feed/b": 2 }, refresh: 0, notifications: [], requests: [], selected: "two", loading: false, loadingChanges: [], continuationChanges: [], sessions: 0, reconciliations: 0 };
  const set = (key) => (value) => { state[key] = typeof value === "function" ? value(state[key]) : value; };
  const ref = (current = 0) => ({ current });
  const globals = {
    scope: { kind: "folder", id: "folder/mixed" }, mode, previewMode: preview,
    continuation: state.continuation, articles: state.articles, feedUnreadCounts: state.counts,
    Date: { now: () => 1000 },
    requestSequenceRef: ref(), loadMoreRequestRef: ref(), loadMorePromiseRef: ref(Promise.resolve()),
    unreadMutationVersionRef: ref(), mutationSequenceRef: ref(), latestMutationRef: ref(new Map()),
    unreadRefreshSequenceRef: ref(), unreadRefreshRequestedAtRef: ref(),
    setArticles: set("articles"),
    setContinuation: value => { state.continuationChanges.push(value); state.continuation = value; },
    setLoadingList: value => { state.loadingChanges.push(value); state.loading = value; },
    setLoadingMore: set("loadingMore"), setReadingListUnreadCount: set("global"), setFeedUnreadCounts: set("counts"),
    setSelectedId: set("selected"), setListRefreshKey: set("refresh"),
    recordFeedsMarkedRead: () => {}, beginReadingSession: () => state.sessions++,
    reconcileUnreadCounts: () => state.reconciliations++,
    trackWrite: (write) => write,
    bulkReadAutoAdvance: "both",
    advanceAfterRead: () => assert.fail("Feed-specific Mark All must never advance, even with both actions enabled"),
    getStreamId: (scope) => scope.id,
    normalizeRssError: (error) => ({ message: error.message }), notify: (text) => state.notifications.push(text),
    rssClient: {
      markStreamRead: async (request) => { state.requests.push(["write", { ...request }]); if (write) await write(globals); },
      getStream: async (request) => { state.requests.push(["page", { ...request }]); if (page) return await page(); return { items: [articles[1]], continuation: "fresh" }; },
      refreshUnreadCounts: async () => { if (counts) return await counts(); return { readingListUnreadCount: 2, feedUnreadCounts: { "feed/a": 0, "feed/b": 2 } }; },
    },
    previewArticlesRef: ref(new Map([...articles, { id: "unloaded", feedId: "feed/a", publishedAt: 5, isRead: false }].map((a) => [a.id, { ...a }]))),
    previewFeeds: [{ id: "feed/a" }, { id: "feed/b" }],
    createPreviewFeedUnreadCounts: (feeds, all) => Object.fromEntries(feeds.map((feed) => [feed.id, all.filter((a) => a.feedId === feed.id && !a.isRead).length])),
  };
  globals.applyPreviewScope = () => {
    const visible = Array.from(globals.previewArticlesRef.current.values()).filter((a) => mode === "all" || !a.isRead);
    state.articles = visible;
    return visible;
  };
  const { action } = compile(`export const action = ${callback}`, globals);
  return { action, state, globals };
}

test("Feed bulk read sends exactly the target Feed and confirmation timestamp, preserving all-mode list position", async () => {
  const { action, state, globals } = scenario();
  await action("feed/a");
  assert.deepEqual(state.requests, [["write", { streamId: "feed/a", beforeTimestampUsec: "1000000" }]]);
  assert.deepEqual(state.articles.map((a) => [a.id, a.isRead]), [["one", true], ["two", false], ["three", true], ["four", true]]);
  assert.equal(state.continuation, "next-page");
  assert.equal(state.refresh, 0);
  assert.equal(state.selected, "two");
  assert.equal(state.global, 2);
  assert.deepEqual(state.loadingChanges, []);
  assert.deepEqual(state.continuationChanges, []);
  assert.equal(state.sessions, 0);
  assert.ok(globals.loadMoreRequestRef.current >= 2);
  assert.ok(globals.latestMutationRef.current.has("read:one"));
});

test("Unread bulk read reloads the current mixed scope and discards old continuation", async () => {
  const { action, state } = scenario({ mode: "unread" });
  await action("feed/a");
  assert.deepEqual(state.requests[1], ["page", { streamId: "folder/mixed", unreadOnly: true }]);
  assert.deepEqual(state.articles.map((a) => a.id), ["two"]);
  assert.equal(state.continuation, "fresh");
  assert.ok(state.refresh > 0);
  assert.deepEqual(state.loadingChanges, [true, false]);
});

test("Successful write survives failed or cached refresh without resurrecting target Feed entries", async () => {
  for (const page of [async () => { throw Error("offline"); }, async () => ({ items: articles, continuation: "stale", fromCache: true })]) {
    const { action, state } = scenario({ mode: "unread", page, counts: async () => { throw Error("offline"); } });
    await action("feed/a");
    assert.deepEqual(state.articles.map((a) => a.feedId), ["feed/b"]);
    assert.equal(state.continuation, undefined);
    assert.equal(state.counts["feed/a"], 0);
    assert.match(state.notifications.at(-1), /已标记为已读.*刷新失败/);
  }
});

test("Failed write leaves articles and counts intact and permits retry", async () => {
  const { action, state } = scenario({ write: async () => { throw Error("write failed"); } });
  await assert.rejects(action("feed/a"), /write failed/);
  assert.deepEqual(state.articles, articles);
  assert.equal(state.counts["feed/a"], 6);
  assert.equal(state.continuation, "next-page");
  assert.equal(state.loading, false);
  assert.deepEqual(state.loadingChanges, []);
  assert.deepEqual(state.continuationChanges, []);
});

test("All-mode Feed marking retains pages and avoids the loading overlay throughout slow writes and counts refresh", async () => {
  let finishWrite, finishCounts;
  const writeGate = new Promise(resolve => { finishWrite = resolve; });
  const countsGate = new Promise(resolve => { finishCounts = resolve; });
  let countsStarted;
  const countsReady = new Promise(resolve => { countsStarted = resolve; });
  const { action, state } = scenario({
    write: () => writeGate,
    counts: () => { countsStarted(); return countsGate; },
  });
  const pending = action("feed/a");
  assert.deepEqual(state.articles, articles, "do not change article states before the server accepts the write");
  assert.deepEqual(state.loadingChanges, []);
  assert.deepEqual(state.continuationChanges, []);
  finishWrite();
  await countsReady;
  assert.equal(state.articles.find(article => article.id === "one").isRead, true);
  assert.equal(state.articles.find(article => article.id === "two").isRead, false);
  assert.deepEqual(state.loadingChanges, []);
  assert.deepEqual(state.continuationChanges, []);
  finishCounts({ readingListUnreadCount: 2, feedUnreadCounts: { "feed/a": 0, "feed/b": 2 } });
  await pending;
  assert.equal(state.continuation, "next-page");
  assert.equal(state.selected, "two");
  assert.equal(state.refresh, 0);
  assert.equal(state.sessions, 0);
  assert.deepEqual(state.loadingChanges, []);
  assert.deepEqual(state.continuationChanges, []);
  assert.equal(state.requests.some(([kind]) => kind === "page"), false);
});

test("A scope change during the write prevents stale list replacement", async () => {
  const { action, state } = scenario({ mode: "unread", write: async (globals) => { globals.requestSequenceRef.current++; } });
  await action("feed/a");
  assert.deepEqual(state.articles, articles);
  assert.equal(state.requests.length, 1);
  assert.equal(state.reconciliations, 1);
});

test("Preview bulk read covers unloaded mock entries and never calls FreshRSS", async () => {
  for (const mode of ["all", "unread"]) {
    const { action, state, globals } = scenario({ mode, preview: true });
    await action("feed/a");
    assert.equal(globals.previewArticlesRef.current.get("unloaded").isRead, true);
    assert.equal(globals.previewArticlesRef.current.get("two").isRead, false);
    assert.equal(state.requests.length, 0);
    assert.equal(state.counts["feed/a"], 0);
  }
});
