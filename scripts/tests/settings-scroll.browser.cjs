const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");

const browserName = process.env.SWIPY_TEST_BROWSER || "chromium";
const testUrl = process.env.SWIPY_TEST_URL || "http://127.0.0.1:1420/swipy/";
const executablePath = browserName === "webkit"
  ? process.env.PLAYWRIGHT_WEBKIT_EXECUTABLE
  : process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;

async function metrics(page) {
  return page.locator(".settings-scroll-area").evaluate((area) => ({
    width: area.clientWidth,
    contentWidth: area.scrollWidth,
    x: area.scrollLeft,
    y: area.scrollTop,
    documentX: window.scrollX,
    overflowX: getComputedStyle(area).overflowX,
    overflowY: getComputedStyle(area).overflowY,
  }));
}

async function swipe(page, distance) {
  // Chromium's input protocol sends trusted touch events through native gesture handling.
  // WebKit's desktop automation does not expose an equivalent touch-drag API.
  const session = await page.context().newCDPSession(page);
  try {
    const rect = await page.locator(".settings-title-block").boundingBox();
    const x = rect.x + (distance < 0 ? 150 : 15);
    const y = rect.y + rect.height / 2;
    await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (let step = 1; step <= 8; step += 1) {
      await page.waitForTimeout(25);
      await session.send("Input.dispatchTouchEvent", {
        type: "touchMove", touchPoints: [{ x: x + distance * step / 8, y: y + step / 4 }],
      });
    }
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await session.detach();
  }
}

async function checkSettings(browser, width) {
  const context = await browser.newContext({
    // Mobile WebKit automation has no wheel/drag API, so exercise native wheel scrolling
    // in desktop WebKit at phone widths. This does not replace an iOS device check.
    viewport: { width, height: 844 }, isMobile: browserName === "chromium", hasTouch: true,
    timezoneId: "Asia/Shanghai", serviceWorkers: "block",
  });
  try {
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(testUrl);
    await page.getByRole("button", { name: "进入预览", exact: true }).click();
    await page.getByRole("button", { name: "打开侧边栏", exact: true }).click();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.locator(".settings-page").waitFor();
    await page.waitForTimeout(450);

    const initial = await metrics(page);
    assert.equal(initial.contentWidth, initial.width, "ordinary settings fit the viewport");
    assert.equal(initial.overflowX, "hidden");
    assert.equal(initial.overflowY, "auto");

    // Model a future long field or host message without relying on today's sample strings.
    await page.locator(".settings-container").evaluate((container) => {
      const wide = document.createElement("div");
      wide.style.cssText = "width: 900px; height: 1px;";
      container.append(wide);
    });
    const overflowing = await metrics(page);
    assert.ok(overflowing.contentWidth > overflowing.width);

    const area = page.locator(".settings-scroll-area");
    await area.hover();
    await page.mouse.wheel(180, 0);
    await page.waitForTimeout(200);
    assert.equal((await metrics(page)).x, 0, "wide content cannot enable native horizontal wheel scrolling");
    assert.equal((await metrics(page)).documentX, 0);

    await page.mouse.wheel(0, 320);
    await page.waitForFunction(() => document.querySelector(".settings-scroll-area").scrollTop > 0);
    await area.evaluate((element) => { element.scrollTop = 0; });
    await page.waitForTimeout(200);

    if (browserName === "chromium") {
      await swipe(page, 25);
      assert.equal(await page.locator("aside.translate-x-0").count(), 0, "a short swipe does not open the drawer");
      await swipe(page, -120);
      assert.equal(await page.locator("aside.translate-x-0").count(), 0, "a leftward swipe does not open the drawer");
      assert.equal((await metrics(page)).x, 0, "a leftward touch cannot pan the settings content");
      await swipe(page, 120);
      await page.locator("aside.translate-x-0").waitFor();
      assert.equal((await metrics(page)).x, 0);
      assert.equal((await metrics(page)).documentX, 0);
    }
    assert.deepEqual(errors, []);
    console.log(`${browserName} ${width}px: horizontal overflow blocked, vertical scrolling preserved${browserName === "chromium" ? ", touch sidebar navigation passed" : ""}`);
  } finally {
    await context.close();
  }
}

(async () => {
  assert.ok(["chromium", "webkit"].includes(browserName));
  const browser = await (browserName === "webkit" ? webkit : chromium).launch({
    headless: true, ...(executablePath ? { executablePath } : {}),
  });
  try {
    for (const width of [320, 390, 430]) await checkSettings(browser, width);
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
