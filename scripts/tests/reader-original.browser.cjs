const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");

const browserName = process.env.SWIPY_TEST_BROWSER || "chromium";
const testUrl = process.env.SWIPY_TEST_URL || "http://127.0.0.1:1420/swipy/";
const executablePath = browserName === "webkit"
  ? process.env.PLAYWRIGHT_WEBKIT_EXECUTABLE : process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
const dialogSelector = ".original-open-confirm[open]";

async function openReader(browser, touch = true) {
  const context = await browser.newContext({
    viewport: { width: touch ? 390 : 1600, height: touch ? 844 : 900 }, isMobile: touch, hasTouch: touch, serviceWorkers: "block",
  });
  const requests = [];
  await context.route("https://example.com/**", (route) => {
    requests.push(route.request().headers());
    return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Original article</title><h1>Original article</h1>" });
  });
  await context.addInitScript(() => {
    const open = window.open.bind(window);
    window.originalAttempts = [];
    window.originalBlocksRemaining = 0;
    window.open = (...args) => {
      window.originalAttempts.push({ args, active: navigator.userActivation?.isActive });
      if (window.originalBlocksRemaining > 0) {
        window.originalBlocksRemaining -= 1;
        return null;
      }
      return open(...args);
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(8000);
  await page.goto(testUrl);
  await page.getByRole("button", { name: "进入预览", exact: true }).click();
  await page.locator(".article-card:not([inert])").first().click();
  await page.locator(".reader-panel.open").waitFor();
  await page.waitForTimeout(450);
  await page.locator(".reader-viewport").evaluate((viewport) => { viewport.scrollTop = 220; });
  return { context, page, errors, requests };
}

async function swipeLeft(page) {
  if (browserName === "chromium") {
    const session = await page.context().newCDPSession(page);
    try {
      await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 310, y: 350 }] });
      for (let step = 1; step <= 8; step += 1) {
        await page.waitForTimeout(25);
        await session.send("Input.dispatchTouchEvent", {
          type: "touchMove", touchPoints: [{ x: 310 - step * 18, y: 350 }],
        });
      }
      await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } finally { await session.detach(); }
  } else {
    // WebKit automation has no touch-drag API. Exercise the gesture handlers with
    // synthetic touch events; the confirmation button below uses a real browser click.
    await page.locator(".reader-html").evaluate((content) => {
      const send = (type, x) => {
        const touch = { identifier: 1, clientX: x, clientY: 350 };
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperties(event, {
          touches: { value: type === "touchend" ? [] : [touch] }, changedTouches: { value: [touch] },
        });
        content.dispatchEvent(event);
      };
      send("touchstart", 310); send("touchmove", 166); send("touchend", 166);
    });
  }
}

const attempts = (page) => page.evaluate(() => window.originalAttempts.length);
const scrollTop = (page) => page.locator(".reader-viewport").evaluate((viewport) => viewport.scrollTop);

async function directOpening(browser) {
  const { context, page, errors, requests } = await openReader(browser);
  try {
    const position = await scrollTop(page);
    const opened = page.waitForEvent("popup");
    void opened.catch(() => {});
    await swipeLeft(page);
    const popup = await opened;
    await popup.waitForURL("https://example.com/swipyrss-preview/**");
    assert.equal(await popup.evaluate(() => window.opener), null);
    assert.equal(await attempts(page), 1, "pointerup and touchend cannot each open a tab");
    assert.equal(await page.locator(dialogSelector).count(), 0);
    assert.equal(await scrollTop(page), position);
    assert.equal(requests[0].referer, undefined);
    assert.deepEqual(errors, []);
    console.log(`${browserName}: successful opening is isolated, sends no referrer and needs no confirmation`);
  } finally { await context.close(); }
}

async function blockedThenRetry(browser, input = "touch") {
  const touch = input === "touch";
  const { context, page, errors } = await openReader(browser, touch);
  const swipe = touch ? () => swipeLeft(page) : () => page.mouse.wheel(96, 0);
  try {
    const position = await scrollTop(page);
    await page.evaluate(() => { window.originalBlocksRemaining = 1; });
    if (!touch) await page.locator(".reader-viewport").hover();
    await swipe();
    const dialog = page.locator(dialogSelector);
    await dialog.waitFor();
    assert.equal(await dialog.evaluate((element) => element.matches(":modal")), true);
    const { x, y, width, height } = await dialog.boundingBox();
    const viewport = page.viewportSize();
    assert.ok(Math.abs(x + width / 2 - viewport.width / 2) <= 1, "confirmation is centered horizontally");
    assert.ok(Math.abs(y + height / 2 - viewport.height / 2) <= 1, "confirmation is centered vertically");
    assert.ok(x >= 15 && y >= 15, "confirmation stays within the viewport margins");
    assert.equal(await attempts(page), 1);
    assert.equal(await scrollTop(page), position);
    assert.equal(context.pages().length, 1, "blocking never replaces the application automatically");
    if (process.env.SWIPY_TEST_SCREENSHOT) await page.screenshot({ path: process.env.SWIPY_TEST_SCREENSHOT });
    if (!touch || browserName === "chromium") {
      await swipe();
      assert.equal(await attempts(page), 1, "the modal blocks underlying reader swipes");
    }
    await page.keyboard.press("Tab");
    assert.equal(await dialog.evaluate((element) => element.contains(document.activeElement)), true);
    const opened = page.waitForEvent("popup");
    void opened.catch(() => {});
    await dialog.getByRole("button", { name: "打开原文", exact: true }).click();
    const popup = await opened;
    await popup.waitForURL("https://example.com/swipyrss-preview/**");
    await dialog.waitFor({ state: "detached" });
    assert.equal(await attempts(page), 2);
    assert.equal(await page.evaluate(() => window.originalAttempts[1].active), true, "confirmation opens during user activation");
    assert.equal(await scrollTop(page), position);
    assert.deepEqual(errors, []);
    console.log(`${browserName}: blocked ${input} swipe shows one modal, retry opens on a fresh click`);
  } finally { await context.close(); }
}

async function repeatedBlockAndCancel(browser) {
  const { context, page, errors } = await openReader(browser);
  try {
    const position = await scrollTop(page);
    await page.evaluate(() => { window.originalBlocksRemaining = 3; });
    await swipeLeft(page);
    const dialog = page.locator(dialogSelector);
    await dialog.waitFor();
    await dialog.getByRole("button", { name: "打开原文", exact: true }).click();
    await dialog.getByRole("link", { name: "在当前标签页打开", exact: true }).waitFor();
    assert.equal(context.pages().length, 1);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    assert.equal(await page.locator(".reader-panel.open").count(), 1);
    assert.equal(await scrollTop(page), position);
    await swipeLeft(page);
    await dialog.waitFor();
    assert.equal(await dialog.getByRole("link").count(), 0, "a new attempt clears the previous fallback state");
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    assert.equal(await attempts(page), 3);
    assert.deepEqual(errors, []);
    console.log(`${browserName}: repeated blocking offers a same-tab link, Escape and Cancel preserve reading position`);
  } finally { await context.close(); }
}

async function sameTabFallback(browser) {
  const { context, page, requests, errors } = await openReader(browser);
  try {
    await page.evaluate(() => { window.originalBlocksRemaining = 2; });
    await swipeLeft(page);
    const dialog = page.locator(dialogSelector);
    await dialog.waitFor();
    await dialog.getByRole("button", { name: "打开原文", exact: true }).click();
    await dialog.getByRole("link", { name: "在当前标签页打开", exact: true }).click();
    await page.waitForURL("https://example.com/swipyrss-preview/**");
    assert.equal(context.pages().length, 1);
    assert.equal(requests[0].referer, undefined);
    assert.deepEqual(errors, []);
    console.log(`${browserName}: same-tab fallback navigates only after explicit selection`);
  } finally { await context.close(); }
}

(async () => {
  assert.ok(["chromium", "webkit"].includes(browserName));
  const browser = await (browserName === "webkit" ? webkit : chromium).launch({
    headless: true, ...(executablePath ? { executablePath } : {}),
  });
  try {
    await blockedThenRetry(browser, "trackpad");
    if (browserName === "chromium") await directOpening(browser);
    await blockedThenRetry(browser);
    await repeatedBlockAndCancel(browser);
    await sameTabFallback(browser);
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
