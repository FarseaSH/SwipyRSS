const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");

const browserName = process.env.SWIPY_TEST_BROWSER || "chromium";
const executablePath = browserName === "webkit"
  ? process.env.PLAYWRIGHT_WEBKIT_EXECUTABLE : process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
const url = new URL(process.env.SWIPY_TEST_URL || "http://127.0.0.1:1420/swipy/");
const readerTitle = ".reader-viewport h1";
const previewSelector = ".reader-turn-preview";
const turningSelector = ".reader-panel[data-turning]";
const notice = ".notification.visible .notification-surface";

function article(index, images = false) {
  return {
    id: "entry-" + index, title: "Article " + index, published: 1794520800 - index * 60,
    origin: { streamId: "feed/test", title: "Test Feed" },
    summary: { content: (images ? '<img id="test-picture" src="https://reader-images.example/test-' + index + '.svg" alt="Test image">' : "")
      + "<p>Paragraph for article " + index + ".</p>".repeat(55) },
  };
}

async function openReader(browser, { toolbar = "bottom", touch = false, nextPage, images = false, reducedMotion = "no-preference" } = {}) {
  const context = await browser.newContext({
    viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 780 },
    isMobile: touch, hasTouch: touch, reducedMotion, serviceWorkers: "block",
  });
  const requested = [];
  const edits = [];
  const errors = [];
  await context.addInitScript((position) => {
    localStorage.setItem("swipyrss.toolbar-position.v1", position);
    localStorage.setItem("swipyrss.startup-page.v1", "all");
  }, toolbar);
  if (images) await context.route("https://reader-images.example/**", route => route.fulfill({
    contentType: "image/svg+xml", headers: { "Cache-Control": "no-store" },
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="160"><rect width="200" height="160" fill="navy"/></svg>',
  }));
  await context.route("**/greader.php/**", async (route) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    if (pathname.endsWith("/ClientLogin")) return route.fulfill({ body: "Auth=test-token\n" });
    if (pathname.endsWith("/subscription/list")) return route.fulfill({ json: { subscriptions: [{ id: "feed/test", title: "Test Feed" }] } });
    if (pathname.endsWith("/tag/list")) return route.fulfill({ json: { tags: [] } });
    if (pathname.endsWith("/unread-count")) return route.fulfill({ json: { unreadcounts: [] } });
    if (pathname.endsWith("/token")) return route.fulfill({ body: "action-token" });
    if (pathname.endsWith("/edit-tag")) {
      edits.push(new URLSearchParams(request.postData()));
      return route.fulfill({ body: "OK" });
    }
    if (pathname.includes("/stream/contents/")) {
      const cursor = searchParams.get("c");
      if (!cursor) return route.fulfill({ json: nextPage
        ? { items: [article(0)], continuation: "next" }
        : { items: [article(0, images), article(1, images), article(2, images)] } });
      requested.push(cursor);
      return route.fulfill(await nextPage(cursor, requested.length));
    }
    return route.fulfill({ status: 404 });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url.href);
  await page.getByLabel("API 地址").fill(new URL("/api/greader.php", url).href);
  await page.getByPlaceholder("FreshRSS 用户名").fill("reader-test");
  await page.getByPlaceholder("FreshRSS API 密码").fill("test-password");
  await page.getByRole("button", { name: "连接并进入" }).click();
  await page.locator(".article-card:not([inert])").first().click();
  await page.locator(".reader-panel.open").waitFor();
  await page.waitForFunction(() => document.activeElement?.matches(".reader-viewport"));
  return { context, page, requested, edits, errors };
}

const expectTitle = (page, index) => page.locator(readerTitle).filter({ hasText: "Article " + index }).waitFor();
const expectNotice = (page, text) => page.locator(notice).filter({ hasText: text }).waitFor();

async function wheel(page, dx, dy) {
  await page.locator(".reader-toolbar .reader-star-tool").hover();
  await page.mouse.wheel(dx, dy);
}

async function expectFollowThrough(page, horizontal) {
  await page.waitForFunction((horizontal) => {
    const viewport = document.querySelector(".reader-viewport");
    const panel = viewport.closest(".reader-panel");
    if (viewport.style.transition !== "none") return false;
    const matrix = new DOMMatrixReadOnly(getComputedStyle(viewport).transform);
    const offset = horizontal ? matrix.m41 : matrix.m42;
    return -offset >= (horizontal ? panel.clientWidth : panel.clientHeight) * 0.9;
  }, horizontal);
}

async function expectRoundedCards(page, axis, direction, width, radius) {
  const cards = await page.waitForFunction(({ horizontal, forward, turningSelector, previewSelector }) => {
    const stage = document.querySelector(turningSelector);
    const current = stage?.querySelector(".reader-viewport");
    const preview = stage?.querySelector(previewSelector);
    if (!current || !preview) return false;
    const currentStyle = getComputedStyle(current);
    const previewStyle = getComputedStyle(preview);
    if (parseFloat(currentStyle.borderTopLeftRadius) < 1 || parseFloat(previewStyle.borderBottomRightRadius) < 1) return false;
    const outgoing = current.getBoundingClientRect();
    const incoming = preview.getBoundingClientRect();
    const [before, after] = forward ? [outgoing, incoming] : [incoming, outgoing];
    const start = horizontal ? before.right : before.bottom;
    const end = horizontal ? after.left : after.top;
    return {
      color: getComputedStyle(stage).backgroundColor,
      gap: end - start,
      maxRadius: parseFloat(currentStyle.getPropertyValue("--reader-turn-radius")),
      opaqueCards: currentStyle.backgroundColor === previewStyle.backgroundColor && currentStyle.backgroundColor !== "rgba(0, 0, 0, 0)",
      fullHeight: Math.abs(outgoing.height - stage.clientHeight) < 1 && Math.abs(incoming.height - stage.clientHeight) < 1,
      edgeOverlays: ["::before", "::after"].some(pseudo => !["none", "normal"].includes(getComputedStyle(stage, pseudo).content)),
    };
  }, {
    horizontal: axis === "horizontal", forward: direction === "next", turningSelector, previewSelector,
  });
  const { color, gap, maxRadius, opaqueCards, fullHeight, edgeOverlays } = await cards.jsonValue();
  assert.equal(color, "rgb(16, 17, 20)");
  assert.equal(maxRadius, radius);
  assert.ok(opaqueCards, "rounded articles reveal the black stage through their clipped corners");
  assert.ok(Math.abs(gap - width) < 1, "the gap stays the same width between the moving article rectangles");
  assert.equal(fullHeight, true, "moving articles keep their height");
  assert.equal(edgeOverlays, false, "the stage has no top or bottom edge overlays");
}

async function horizontalWheel(browser) {
  const { context, page, edits, errors } = await openReader(browser, { images: true });
  try {
    const body = page.locator(".reader-viewport");
    await page.waitForFunction(() => document.querySelector(".reader-viewport img")?.naturalWidth === 200);
    const currentImage = await body.locator("img").elementHandle();
    await body.evaluate((element) => { element.scrollTop = 260; });
    await page.locator(".reader-toolbar.dimmed").waitFor();
    await page.locator(".reader-star-tool").click();
    await page.locator(".reader-toolbar:not(.dimmed)").waitFor();
    assert.equal(await currentImage.evaluate(element => element.isConnected), true, "toolbar changes keep the same body image");
    const historyLength = await page.evaluate(() => history.length);
    await wheel(page, 22, 0);
    await page.locator(previewSelector).waitFor();
    await page.locator(previewSelector).waitFor({ state: "detached" });
    await expectTitle(page, 0);
    const previewImage = await page.locator(".reader-toolbar .reader-star-tool").evaluateHandle(async (button, previewSelector) => {
      const send = deltaX => button.dispatchEvent(new WheelEvent("wheel", { deltaX, bubbles: true, cancelable: true }));
      send(12);
      // Schedule the rest of the same burst as soon as the preview mounts, within the gesture's idle window.
      const image = await new Promise((resolve, reject) => {
        const find = () => {
          const image = document.querySelector(previewSelector + " img");
          if (!image) return;
          observer.disconnect();
          clearTimeout(timeout);
          resolve(image);
        };
        const observer = new MutationObserver(find);
        const timeout = setTimeout(() => {
          observer.disconnect();
          reject(new Error("Wheel preview did not mount"));
        }, 1000);
        observer.observe(button.closest(".reader-panel"), { childList: true, subtree: true });
        find();
      });
      send(20);
      send(105);
      return image;
    }, previewSelector);
    assert.equal(await previewImage.evaluate(element => element.hasAttribute("id")), false, "the inactive preview reserves its IDs until activation");
    await expectFollowThrough(page, true);
    assert.equal(await previewImage.evaluate(element => element.isConnected), true, "animation frames keep the same preview image");
    assert.equal(await currentImage.evaluate(element => element.isConnected), true, "animation frames keep the same outgoing image");
    assert.equal(await page.locator(readerTitle).innerText(), "Article 0");
    assert.ok(!edits.some((edit) => edit.get("i") === "entry-1"), "preview has no read side effect");
    await page.mouse.wheel(3, 0);
    await expectRoundedCards(page, "horizontal", "next", 12, 22);
    await expectTitle(page, 1);
    await page.locator(previewSelector).waitFor({ state: "detached" });
    assert.equal(await previewImage.evaluate(element => element === document.querySelector(".reader-viewport img")), true,
      "the preview image becomes the active image without replacement");
    assert.equal(await previewImage.evaluate(element => element.id), "test-picture");
    assert.equal(await currentImage.evaluate(element => element.isConnected), false, "the outgoing layer is removed");
    assert.equal(await page.locator(turningSelector).count(), 0);
    assert.equal(await body.evaluate(element => getComputedStyle(element).borderRadius), "0px");
    assert.equal(await page.evaluate(() => history.length), historyLength);
    assert.equal(await page.locator(".reader-toolbar.dimmed").count(), 0);
    assert.equal(await body.evaluate((element) => element.scrollTop), 0);
    await wheel(page, -32, 0);
    await expectRoundedCards(page, "horizontal", "previous", 12, 22);
    await expectTitle(page, 0);
    assert.equal(await body.evaluate((element) => element.scrollTop), 260);
    await wheel(page, -32, 0);
    await expectNotice(page, "已是第一篇");
    assert.equal(await page.locator(turningSelector).count(), 0);
    await page.waitForFunction(() => document.activeElement?.matches(".reader-viewport"));
    await page.keyboard.press("Escape");
    await page.locator(".reader-panel.open").waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
    console.log(browserName + ": horizontal wheel previews once, restores position, and reports the first article");
  } finally { await context.close(); }
}

async function verticalWheel(browser) {
  const { context, page, errors } = await openReader(browser, { toolbar: "right" });
  try {
    await page.locator(".reader-star-tool").click();
    await page.locator(".reader-toolbar:not(.dimmed)").waitFor();
    await wheel(page, 0, 32);
    await page.mouse.wheel(0, 105);
    await expectFollowThrough(page, false);
    await expectRoundedCards(page, "vertical", "next", 12, 18);
    await expectTitle(page, 1);
    await wheel(page, 0, -32);
    await expectTitle(page, 0);
    assert.deepEqual(errors, []);
    console.log(browserName + ": vertical wheel turns along the side capsule");
  } finally { await context.close(); }
}

async function saturatedWheelSettlesBeforeTail(browser) {
  const { context, page, errors } = await openReader(browser);
  try {
    const timing = await page.locator(".reader-toolbar .reader-star-tool").evaluate(async (button) => {
      const panel = button.closest(".reader-panel");
      let sendingTail = true;
      let startedDuringTail = false;
      let durationMs = Infinity;
      const isPreviewTransform = event =>
        event.propertyName === "transform" && event.target.matches(".reader-turn-preview");
      panel.addEventListener("transitionstart", event => {
        if (!isPreviewTransform(event)) return;
        startedDuringTail = sendingTail;
        const duration = getComputedStyle(event.target).transitionDuration.split(",")[0];
        durationMs = parseFloat(duration) * (duration.endsWith("ms") ? 1 : 1000);
      });
      const finished = new Promise(resolve => {
        const timeout = setTimeout(() => resolve(false), 1000);
        panel.addEventListener("transitionend", event => {
          if (!isPreviewTransform(event)) return;
          clearTimeout(timeout);
          resolve(panel.querySelector(".reader-viewport h1").textContent === "Article 0");
        }, true);
      });
      const send = deltaX => button.dispatchEvent(new WheelEvent("wheel", { deltaX, bubbles: true, cancelable: true }));
      send(140);
      for (let index = 0; index < 15; index += 1) {
        await new Promise(resolve => setTimeout(resolve, 16));
        send(5);
      }
      sendingTail = false;
      return { startedDuringTail, durationMs, endedBeforeHandoff: await finished };
    });
    await expectTitle(page, 1);
    assert.equal(timing.startedDuringTail, true, "tail events do not delay a fully advanced preview");
    assert.ok(timing.durationMs <= 90, "the final five percent settles quickly");
    assert.equal(timing.endedBeforeHandoff, true, "the target transition ends before the preview takes over");
    assert.deepEqual(errors, []);
    console.log(browserName + ": saturated wheel settles during the tail, then promotes the completed preview");
  } finally { await context.close(); }
}

async function capsuleTouch(browser, toolbar) {
  const { context, page, edits, errors } = await openReader(browser, { toolbar, touch: true });
  try {
    const star = page.locator(".reader-star-tool");
    if (toolbar !== "bottom") await star.tap();
    await page.locator(".reader-toolbar:not(.dimmed)").waitFor();
    await star.tap({ trial: true });
    const box = await star.boundingBox();
    const x = Math.round(box.x + box.width / 2);
    const y = Math.round(box.y + box.height / 2);
    const cdp = await context.newCDPSession(page);
    const touch = (type, offset) => cdp.send("Input.dispatchTouchEvent", {
      type, touchPoints: offset === undefined ? [] : [toolbar === "bottom" ? { x: x + offset, y } : { x, y: y + offset }],
    });
    const horizontal = toolbar === "bottom";
    const nearEdge = 18 - (horizontal ? x : y);
    await touch("touchStart", 0);
    await touch("touchMove", -52);
    await page.locator(previewSelector).waitFor();
    await page.waitForTimeout(130);
    await touch("touchEnd");
    await page.locator(previewSelector).waitFor({ state: "detached" });
    await expectTitle(page, 0);
    await touch("touchStart", 0);
    await touch("touchMove", nearEdge);
    await expectFollowThrough(page, horizontal);
    await touch("touchMove", 0);
    await touch("touchEnd");
    await page.locator(previewSelector).waitFor({ state: "detached" });
    assert.equal(await page.locator(turningSelector).count(), 0);
    await expectTitle(page, 0);
    await touch("touchStart", 0);
    await touch("touchMove", nearEdge);
    await expectFollowThrough(page, horizontal);
    await expectTitle(page, 0);
    await touch("touchEnd");
    await expectTitle(page, 1);
    await page.locator(".reader-toolbar:not(.dimmed)").waitFor();
    assert.ok(!edits.some((edit) => edit.get("a")?.endsWith("/starred")), "dragging the star cannot activate it");
    await star.tap();
    await star.getByText("取消收藏").waitFor();
    assert.deepEqual(errors, []);
    console.log(browserName + ": " + toolbar + " capsule rebounds or turns on touch, preserving taps");
  } finally { await context.close(); }
}

async function delayedPagination(browser, outcome) {
  let release;
  const ready = new Promise((resolve) => { release = resolve; });
  const { context, page, requested, errors } = await openReader(browser, {
    reducedMotion: "reduce",
    nextPage: async (cursor, attempt) => {
      if (attempt === 1) await ready;
      if (outcome === "failure" && attempt === 1) return { status: 503, body: "Unavailable" };
      if (outcome === "stalled" && attempt === 1) return { json: { items: [article(0)], continuation: "next" } };
      if (outcome === "next" && cursor === "next") return { json: { items: [article(0)], continuation: "after-duplicate" } };
      return { json: { items: [article(1)] } };
    },
  });
  try {
    await wheel(page, 32, 0);
    await expectNotice(page, "正在加载下一篇…");
    assert.deepEqual(requested, ["next"], "explicit navigation joins the prefetch");
    assert.equal(await page.locator(previewSelector).count(), 0);
    assert.equal(await page.locator(turningSelector).count(), 0);
    await expectTitle(page, 0);
    if (outcome === "return") {
      await page.getByRole("button", { name: "返回文章列表" }).click();
      await page.locator(".reader-panel.open").waitFor({ state: "detached" });
    } else if (outcome === "scroll") {
      await page.locator(".reader-viewport").evaluate((element) => { element.scrollTop = 200; });
      await page.locator(notice).filter({ hasText: "正在加载下一篇…" }).waitFor({ state: "detached" });
    }
    release();
    if (outcome === "next") {
      await expectTitle(page, 1);
      assert.deepEqual(requested, ["next", "after-duplicate"]);
      await wheel(page, 32, 0);
      await expectNotice(page, "已是最后一篇");
    } else if (outcome === "failure" || outcome === "stalled") {
      await expectNotice(page, "加载失败，再滑一次重试");
      await expectTitle(page, 0);
      await wheel(page, 32, 0);
      await expectTitle(page, 1);
      assert.deepEqual(requested, ["next", "next"]);
    } else if (outcome === "scroll") {
      await page.locator('[data-article-id="entry-1"]').waitFor({ state: "attached" });
      await expectTitle(page, 0);
      assert.equal(await page.locator(".reader-viewport").evaluate((element) => element.scrollTop), 200);
      await page.getByRole("button", { name: "下一篇文章" }).click();
      await expectTitle(page, 1);
    } else {
      await page.locator('[data-article-id="entry-1"]').waitFor({ state: "attached" });
      assert.equal(await page.locator(".reader-panel.open").count(), 0, "a late response cannot reopen the reader");
    }
    assert.deepEqual(errors, []);
    console.log(browserName + ": delayed pagination handles " + outcome);
  } finally {
    release();
    await context.close();
  }
}

(async () => {
  const browser = await (browserName === "webkit" ? webkit : chromium).launch({
    headless: true, ...(executablePath ? { executablePath } : {}),
  });
  try {
    await horizontalWheel(browser);
    await verticalWheel(browser);
    await saturatedWheelSettlesBeforeTail(browser);
    if (browserName === "chromium") {
      for (const toolbar of ["left", "right", "bottom"]) await capsuleTouch(browser, toolbar);
    }
    for (const outcome of ["next", "failure", "stalled", "scroll", "return"]) await delayedPagination(browser, outcome);
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
