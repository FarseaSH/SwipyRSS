const assert = require("node:assert/strict");
const { chromium } = require("playwright");

const testUrl = new URL(process.env.SWIPY_TEST_URL || "http://127.0.0.1:1420/swipy/");
const readTag = "user/-/state/com.google/read";
const readingList = "user/-/state/com.google/reading-list";
const categories = [{ id: "user/-/label/Paging", label: "Paging" }];
const pagingSelector = ".article-viewport.is-paging";

async function openList(browser, { mode = "both", toolbar = "right", alreadyRead = false, mobile = false, observeLayout = false, continuation = false } = {}) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 700 } : { width: 1280, height: 650 },
    isMobile: mobile,
    hasTouch: mobile,
    serviceWorkers: "block",
  });
  const edits = [];
  const errors = [];
  const readIds = new Set();
  let releaseContinuation;
  const continuationReady = new Promise((resolve) => { releaseContinuation = resolve; });
  const articles = Array.from({ length: 24 }, (_, index) => {
    const id = `article-${index}`;
    if (alreadyRead) readIds.add(id);
    return {
      id, title: `Article ${index}`, origin: { streamId: index % 2 ? "feed/1" : "feed/2", title: "Test Feed" },
      summary: { content: "This is the article summary." }, published: 1794520800 - index * 60,
    };
  });
  await context.addInitScript(({ mode, toolbar, alreadyRead, observeLayout }) => {
    localStorage.setItem("swipyrss.swipe-mark-read.v1", mode);
    localStorage.setItem("swipyrss.toolbar-position.v1", toolbar);
    if (alreadyRead) localStorage.setItem("swipyrss.startup-page.v1", "all");
    if (observeLayout) {
      window.cardObservations = 0;
      const observe = ResizeObserver.prototype.observe;
      ResizeObserver.prototype.observe = function (target, options) {
        if (target.matches(".article-card")) window.cardObservations += 1;
        return observe.call(this, target, options);
      };
    }
  }, { mode, toolbar, alreadyRead, observeLayout });
  await context.route("**/greader.php/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/ClientLogin")) return route.fulfill({ body: "Auth=test-token\n" });
    if (path.endsWith("/subscription/list")) return route.fulfill({ json: { subscriptions: [{ id: "feed/1", title: "Feed One", categories }, { id: "feed/2", title: "Feed Two", categories }] } });
    if (path.endsWith("/tag/list")) return route.fulfill({ json: { tags: [] } });
    if (path.endsWith("/unread-count")) return route.fulfill({ json: { unreadcounts: [{ id: readingList, count: articles.length - readIds.size }] } });
    if (path.endsWith("/token")) return route.fulfill({ body: "action-token" });
    if (path.endsWith("/edit-tag")) {
      const form = new URLSearchParams(request.postData());
      const ids = form.getAll("i");
      edits.push({ ids, tag: form.get("a") || form.get("r") });
      if (form.get("a") === readTag) ids.forEach((id) => readIds.add(id));
      if (form.get("r") === readTag) ids.forEach((id) => readIds.delete(id));
      return route.fulfill({ body: "OK" });
    }
    if (path.includes("/stream/contents/")) {
      const feed = path.match(/feed\/\d+$/)?.[0];
      const items = articles.filter((article) => !feed || article.origin.streamId === feed)
        .map((article) => ({ ...article, categories: readIds.has(article.id) ? [readTag] : [] }));
      if (continuation && !feed) {
        if (new URL(request.url()).searchParams.has("c")) {
          await continuationReady;
          return route.fulfill({ json: { items: items.slice(16) } });
        }
        return route.fulfill({ json: { items: items.slice(0, 16), continuation: "next" } });
      }
      return route.fulfill({ json: { items } });
    }
    return route.fulfill({ status: 404 });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(testUrl.href);
  await page.getByLabel("API 地址").fill(new URL("/api/greader.php", testUrl).href);
  await page.getByPlaceholder("FreshRSS 用户名").fill("paging-test");
  await page.getByPlaceholder("FreshRSS API 密码").fill("test-password");
  await page.getByRole("button", { name: "连接并进入" }).click();
  await page.locator(".article-card:not([inert])").first().waitFor();
  await page.waitForTimeout(300);
  return { context, page, edits, errors, releaseContinuation };
}

const activeIds = (page) => page.locator(".article-card:not([inert])").evaluateAll((cards) => cards.map((card) => card.dataset.articleId));
const readCardIds = (page) => page.locator(".article-card.read").evaluateAll((cards) => cards.map((card) => card.dataset.articleId));
const previewReadIds = (page) => page.locator(".article-card[data-preview-read]").evaluateAll((cards) => cards.map((card) => card.dataset.articleId));
const waitForSettle = (page) => page.locator(pagingSelector).waitFor({ state: "detached" });
const waitForRead = (page, id) => page.locator(`[data-article-id="${id}"].read`).waitFor();
const dragStyles = (page) => page.evaluate(() => ({
  transform: document.querySelector(".article-track").style.transform,
  top: Number.parseFloat(document.querySelector(".article-edge-control.previous").style.height),
  bottom: Number.parseFloat(document.querySelector(".article-edge-control.next").style.top),
}));

async function recordReadTransitions(page) {
  await page.evaluate(() => {
    window.readTransitions = [];
    const selectors = ".read-state-dot, .article-heading, .article-summary, .article-source-icon, .article-source-title, .article-meta-time";
    document.querySelector(".article-track").addEventListener("transitionrun", (event) => {
      if (!event.target.matches(selectors)) return;
      if (event.propertyName !== "opacity" && event.propertyName !== "color") return;
      window.readTransitions.push({
        id: event.target.closest(".article-card").dataset.articleId,
        property: event.propertyName,
      });
    });
  });
}

async function continuousPaging(browser) {
  const { context, page, edits, errors } = await openList(browser);
  try {
    const firstIds = await activeIds(page);
    await recordReadTransitions(page);
    await page.locator(".article-viewport").hover();
    await page.mouse.wheel(0, 100);
    await page.locator(pagingSelector).waitFor();
    const secondStart = (await activeIds(page))[0];
    assert.deepEqual(await previewReadIds(page), firstIds.slice(-1));
    await page.waitForTimeout(150);
    await page.mouse.wheel(0, 100);
    await page.waitForFunction((id) => document.querySelector(".article-card:not([inert])")?.dataset.articleId !== id, secondStart);
    assert.equal(await page.locator(pagingSelector).count(), 1);
    assert.deepEqual(await readCardIds(page), []);
    assert.deepEqual(edits, []);
    const response = page.waitForResponse((entry) => entry.url().endsWith("/edit-tag"));
    await waitForSettle(page);
    await waitForRead(page, firstIds[0]);
    const thirdStart = (await activeIds(page))[0];
    const expected = await page.locator(".article-card").evaluateAll((cards, id) => cards
      .slice(0, cards.findIndex((card) => card.dataset.articleId === id)).map((card) => card.dataset.articleId), thirdStart);
    await response;
    assert.deepEqual(edits, [{ ids: expected, tag: readTag }]);
    assert.deepEqual(await readCardIds(page), expected);
    assert.deepEqual(await previewReadIds(page), []);
    // Transition events are delivered after style calculation, potentially after the API responds.
    await page.waitForTimeout(200);
    assert.deepEqual(await page.evaluate(() => window.readTransitions), []);

    await page.keyboard.press("PageUp");
    await waitForSettle(page);
    assert.equal((await activeIds(page))[0], secondStart);
    assert.equal(edits.length, 1);
    const article = page.locator(`[data-article-id="${secondStart}"]`);
    await article.getByRole("button", { name: "取消已读", exact: true }).focus();
    await page.keyboard.press("Space");
    await page.waitForFunction((id) => window.readTransitions.some((transition) => transition.id === id && transition.property === "opacity"), secondStart);
    await article.getByRole("button", { name: "标记已读", exact: true }).waitFor();
    await page.waitForTimeout(180);
    await page.evaluate(() => { window.readTransitions = []; });
    await page.keyboard.press("Space");
    await page.waitForFunction((id) => window.readTransitions.some((transition) => transition.id === id && transition.property === "opacity"), secondStart);
    await waitForRead(page, secondStart);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

async function repeatedArticle(browser) {
  const { context, page, edits, errors } = await openList(browser, { toolbar: "bottom" });
  try {
    const firstIds = await activeIds(page);
    const lastId = firstIds.at(-1);
    assert.ok(firstIds.length > 1);
    await page.evaluate((id) => {
      const toolbar = document.querySelector(".floating-switch");
      const heading = document.querySelector(`[data-article-id="${id}"] .article-heading`);
      toolbar.style.top = `${heading.getBoundingClientRect().top}px`;
      toolbar.style.bottom = "auto";
      toolbar.style.width = "75vw";
      toolbar.style.height = "100px";
    }, lastId);
    await page.mouse.move(15, 120);
    await page.waitForTimeout(500);
    const response = page.waitForResponse((entry) => entry.url().endsWith("/edit-tag"));
    await page.keyboard.press("PageDown");
    await page.locator(pagingSelector).waitFor();
    assert.deepEqual(await readCardIds(page), []);
    assert.deepEqual(await previewReadIds(page), firstIds.slice(-2, -1));
    await response;
    assert.equal((await activeIds(page))[0], lastId);
    assert.deepEqual(edits, [{ ids: firstIds.slice(0, -1), tag: readTag }]);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

async function canceledTurns(browser) {
  const { context, page, edits, errors } = await openList(browser);
  try {
    const firstIds = await activeIds(page);
    const start = await page.locator(".article-card:not([inert])").nth(2).boundingBox();
    await page.mouse.move(start.x + 80, start.y + 40);
    await page.mouse.down();
    await page.mouse.move(start.x + 80, start.y + 25);
    await page.waitForTimeout(120);
    await page.mouse.move(start.x + 80, start.y + 24);
    await page.mouse.up();
    await waitForSettle(page);
    assert.deepEqual(await activeIds(page), firstIds);

    await page.keyboard.press("PageDown");
    await page.locator(pagingSelector).waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await waitForSettle(page);
    await page.waitForTimeout(650);
    assert.deepEqual(await readCardIds(page), []);

    await page.keyboard.press("PageDown");
    await page.locator(pagingSelector).waitFor();
    await page.getByRole("button", { name: /Feed One/ }).click();
    await page.getByRole("heading", { name: "Feed One", exact: true }).waitFor();
    await page.waitForTimeout(650);
    assert.deepEqual(edits, []);
    assert.deepEqual(await readCardIds(page), []);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

async function readStateKeepsLayout(browser) {
  const { context, page, edits, errors } = await openList(browser, { observeLayout: true });
  try {
    const before = await activeIds(page);
    const track = page.locator(".article-track");
    const transform = await track.evaluate((element) => element.style.transform);
    const observations = await page.evaluate(() => window.cardObservations);
    const article = page.locator(`[data-article-id="${before[0]}"]`);
    const response = page.waitForResponse((entry) => entry.url().endsWith("/edit-tag"));
    await article.getByRole("button", { name: "标记已读", exact: true }).click();
    await response;
    await waitForRead(page, before[0]);
    assert.deepEqual(await activeIds(page), before);
    assert.equal(await track.evaluate((element) => element.style.transform), transform);
    assert.equal(await page.evaluate(() => window.cardObservations), observations);
    assert.deepEqual(edits, [{ ids: [before[0]], tag: readTag }]);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

async function touchPaging(browser) {
  const { context, page, edits, errors } = await openList(browser, { mobile: true });
  try {
    const firstIds = await activeIds(page);
    const cdp = await context.newCDPSession(page);
    const touch = (type, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: y ? [{ x: 180, y }] : [] });
    const lastHeading = page.locator(`[data-article-id="${firstIds.at(-1)}"] .article-heading`);
    const firstHeading = page.locator(`[data-article-id="${firstIds[0]}"] .article-heading`);
    const fontWeight = () => lastHeading.evaluate((heading) => getComputedStyle(heading).fontWeight);
    const unreadWeight = await fontWeight();
    assert.ok(firstIds.length > 1);
    await page.evaluate(() => {
      window.lineMeasurements = 0;
      window.cardPositionReads = 0;
      const measure = Range.prototype.getClientRects;
      Range.prototype.getClientRects = function () {
        window.lineMeasurements += 1;
        return measure.call(this);
      };
      const offsetTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetTop");
      Object.defineProperty(HTMLElement.prototype, "offsetTop", {
        ...offsetTop,
        get() {
          if (this.matches(".article-card")) window.cardPositionReads += 1;
          return offsetTop.get.call(this);
        },
      });
    });
    await touch("touchStart", 400);
    await touch("touchMove", 320);
    await page.locator(pagingSelector).waitFor();
    assert.equal(await page.evaluate(() => window.lineMeasurements), 0, "initial screen is measured before the gesture");
    assert.equal(await page.evaluate(() => window.cardPositionReads), 0, "the first move uses cached card positions");
    assert.deepEqual(await previewReadIds(page), []);
    assert.equal(await fontWeight(), unreadWeight);
    assert.deepEqual(edits, []);
    await touch("touchCancel");
    await waitForSettle(page);
    assert.deepEqual(await activeIds(page), firstIds);
    assert.deepEqual(await readCardIds(page), []);
    assert.deepEqual(await previewReadIds(page), []);
    assert.equal(await fontWeight(), unreadWeight);

    await touch("touchStart", 460);
    await touch("touchMove", 440);
    await page.waitForTimeout(120);
    await touch("touchMove", 435);
    await touch("touchEnd");
    assert.deepEqual(await previewReadIds(page), []);
    assert.equal(await fontWeight(), unreadWeight);
    await waitForSettle(page);
    assert.deepEqual(await activeIds(page), firstIds);
    assert.deepEqual(edits, []);

    await page.evaluate(() => { window.cardPositionReads = 0; });
    const response = page.waitForResponse((entry) => entry.url().endsWith("/edit-tag"));
    await touch("touchStart", 460);
    await touch("touchMove", 400);
    await touch("touchMove", 310);
    assert.equal(await fontWeight(), unreadWeight);
    assert.equal(await page.evaluate(() => window.cardPositionReads), 0, "follow-up moves use cached card positions");
    await touch("touchEnd");
    await page.locator(`[data-article-id="${firstIds.at(-1)}"][data-preview-read]`).waitFor();
    assert.deepEqual(await previewReadIds(page), firstIds.slice(-1));
    assert.deepEqual(await readCardIds(page), []);
    assert.equal(await fontWeight(), "500");
    assert.equal(await firstHeading.evaluate((heading) => getComputedStyle(heading).fontWeight), unreadWeight);
    await response;
    assert.deepEqual(edits, [{ ids: firstIds, tag: readTag }]);
    assert.equal(await fontWeight(), "500");
    assert.equal(await firstHeading.evaluate((heading) => getComputedStyle(heading).fontWeight), "500");

    const secondIds = await activeIds(page);
    const settled = await dragStyles(page);
    await page.evaluate(() => { window.lineMeasurements = 0; window.cardPositionReads = 0; });
    await touch("touchStart", 460);
    await touch("touchMove", 370);
    await page.locator(pagingSelector).waitFor();
    assert.equal(await page.evaluate(() => window.lineMeasurements), 0, "destination screen is measured when it settles");
    const forward = await dragStyles(page);
    await touch("touchMove", 530);
    const backward = await dragStyles(page);
    assert.equal(forward.top, settled.top);
    assert.ok(backward.top < settled.top, "reversing toward the first screen lowers the top mask");
    assert.equal(await page.evaluate(() => window.cardPositionReads), 0, "reversing direction reuses both adjacent screens");
    await touch("touchCancel");
    await waitForSettle(page);
    assert.deepEqual(await activeIds(page), secondIds);
    assert.deepEqual(await dragStyles(page), settled);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

async function appendDuringDrag(browser) {
  const { context, page, edits, errors, releaseContinuation } = await openList(browser, { mobile: true, continuation: true, mode: "off" });
  try {
    const requested = page.waitForRequest((request) => new URL(request.url()).searchParams.get("c") === "next");
    await page.keyboard.press("PageDown");
    await requested;
    await waitForSettle(page);
    const settled = await dragStyles(page);
    const cdp = await context.newCDPSession(page);
    const touch = (type, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: y ? [{ x: 180, y }] : [] });
    await touch("touchStart", 360);
    await touch("touchMove", 440);
    await page.locator(pagingSelector).waitFor();
    const dragging = await dragStyles(page);
    assert.ok(dragging.top < settled.top);

    releaseContinuation();
    await page.locator('[data-article-id="article-23"]').waitFor({ state: "attached" });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.locator(pagingSelector).count(), 1);
    assert.deepEqual(await dragStyles(page), dragging);

    await touch("touchMove", 470);
    assert.ok((await dragStyles(page)).top < dragging.top);
    await touch("touchCancel");
    await waitForSettle(page);
    assert.deepEqual(await dragStyles(page), settled);
    assert.deepEqual(edits, []);
    assert.deepEqual(errors, []);
  } finally {
    releaseContinuation();
    await context.close();
  }
}

async function noWrite(browser, options) {
  const { context, page, edits, errors } = await openList(browser, options);
  try {
    const before = (await activeIds(page))[0];
    await page.locator(".article-edge-control.next").click();
    await waitForSettle(page);
    assert.notEqual((await activeIds(page))[0], before);
    await page.waitForTimeout(100);
    assert.deepEqual(edits, []);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    await continuousPaging(browser);
    console.log("Buffered wheel turns update both departed screens in one request after settling");
    await repeatedArticle(browser);
    console.log("A toolbar-obscured article repeated on the next screen remains unread");
    await canceledTurns(browser);
    console.log("Snap-back, focus loss and list switches do not submit unfinished turns");
    await touchPaging(browser);
    console.log("Touch cancel leaves the page unread and a completed swipe marks it after settling");
    await appendDuringDrag(browser);
    console.log("Appending articles preserves the track and both mask positions during a drag");
    await noWrite(browser, { mode: "off" });
    await noWrite(browser, { alreadyRead: true });
    console.log("Disabled auto-read and fully read pages send no request");
    await readStateKeepsLayout(browser);
    console.log("A read-only state change preserves the track position, page contents and layout observers");
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
