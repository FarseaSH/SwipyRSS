import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { sha256 } from "js-sha256";

const source = readFileSync(new URL("../../src/services/web/FeedIconCache.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const feed = { id: "feed/test", feedUrl: "https://rss.example/feed", iconUrl: "https://rss.example/icon.png" };
const iconBytes = Buffer.from("test icon bytes");

const cachedMetadata = {
  accountKey: "account",
  key: JSON.stringify([feed.id, feed.feedUrl]),
  checkedAt: Date.now(),
  hash: createHash("sha256").update(iconBytes).digest("hex"),
};

function setup({ legacy = false, pauseFirstRead = false, failRead = false, hasWebCrypto = true, cachedIcon } = {}) {
  const blob = new Blob([iconBytes], { type: "image/png" });
  if (legacy) Object.defineProperty(blob, "arrayBuffer", { value: undefined });
  const readers = [];
  const writes = [];
  const fetches = [];
  let startRead;
  const firstReadStarted = new Promise(resolve => { startRead = resolve; });

  class FileReader {
    result = null;
    error = null;
    aborted = false;

    readAsArrayBuffer(input) {
      readers.push(this);
      startRead();
      if (pauseFirstRead && readers.length === 1) return;
      void Blob.prototype.arrayBuffer.call(input).then(bytes => {
        if (this.aborted) return;
        if (failRead) this.error = new Error("Read failed");
        else this.result = bytes;
        this.onloadend();
      });
    }

    abort() {
      this.aborted = true;
      this.onloadend();
    }
  }

  class IndexedDbStore {
    async loadFeedIcons() { return { icons: cachedIcon ? [cachedIcon] : [], revision: 1 }; }
    async clearFeedIcons() { return 1; }

    async putFeedIcon(record) {
      writes.push(record);
      return true;
    }
  }

  class IconURL extends URL {
    static createObjectURL(input) {
      assert.notEqual(input, cachedIcon?.blob, "a stored Blob cannot be used as an object URL");
      assert.equal(input.type, "image/png");
      assert.equal(input.size, iconBytes.length);
      return "blob:feed-icon";
    }
    static revokeObjectURL() {}
  }

  const exports = {};
  vm.runInNewContext(outputText, {
    exports, require: name => name === "js-sha256" ? { sha256 } : { IndexedDbStore }, FileReader, ArrayBuffer, Blob, AbortController,
    URL: IconURL, crypto: hasWebCrypto ? webcrypto : {}, Image: class { async decode() {} },
    window: { location: { href: "https://app.example/" }, setTimeout, clearTimeout },
    fetch: async url => {
      fetches.push(url);
      return { ok: true, headers: new Headers(), blob: async () => blob };
    },
  });
  const cache = new exports.FeedIconCache("account", [feed]);
  return { cache, readers, writes, fetches, firstReadStarted };
}

test("older Safari's FileReader path stores the same verified icon hash as the native path", async () => {
  const modern = setup();
  const legacy = setup({ legacy: true });

  assert.equal(await modern.cache.clearAndRefresh(), 1);
  assert.equal(await legacy.cache.clearAndRefresh(), 1);
  assert.equal(modern.readers.length, 0);
  assert.equal(legacy.readers.length, 1);
  assert.equal(legacy.writes[0].hash, modern.writes[0].hash);
  assert.equal(legacy.writes[0].hash, createHash("sha256").update(iconBytes).digest("hex"));
  assert.equal(legacy.cache.source(feed.id), "blob:feed-icon");
});

test("clearing icons again aborts a previous FileReader and prevents its write", { timeout: 2000 }, async () => {
  const { cache, readers, writes, firstReadStarted } = setup({ legacy: true, pauseFirstRead: true });
  const previous = cache.clearAndRefresh();
  await firstReadStarted;

  assert.equal(await cache.clearAndRefresh(), 1);
  assert.equal(await previous, undefined);
  assert.equal(readers[0].aborted, true);
  assert.equal(writes.length, 1);
});

test("an unsuccessful FileReader read does not display or cache an unverified icon", async () => {
  const { cache, writes } = setup({ legacy: true, failRead: true });

  assert.equal(await cache.clearAndRefresh(), 0);
  assert.equal(writes.length, 0);
  assert.equal(cache.source(feed.id), undefined);
});

test("without Web Crypto, both byte readers preserve the native icon hash and cache the icon", async () => {
  const expected = createHash("sha256").update(iconBytes).digest("hex");
  for (const legacy of [false, true]) {
    const { cache, readers, writes } = setup({ hasWebCrypto: false, legacy });
    assert.equal(await cache.clearAndRefresh(), 1);
    assert.equal(readers.length, legacy ? 1 : 0);
    assert.equal(writes[0].hash, expected);
    assert.equal(cache.source(feed.id), "blob:feed-icon");
  }
});

test("fresh cached bytes become a displayable Blob without downloading the icon again", { timeout: 2000 }, async () => {
  const bytes = await new Blob([iconBytes]).arrayBuffer();
  const { cache, writes, fetches } = setup({
    cachedIcon: { ...cachedMetadata, bytes, contentType: "image/png" },
  });
  const shown = new Promise(resolve => cache.subscribe(() => resolve(cache.source(feed.id))));
  const stop = cache.start();
  try {
    assert.equal(await shown, "blob:feed-icon");
    assert.equal(fetches.length, 0);
    assert.equal(writes.length, 0);
  } finally {
    stop();
  }
});

test("an unreadable legacy Blob is downloaded once and replaced with bytes", { timeout: 2000 }, async () => {
  const blob = new Blob([iconBytes], { type: "image/png" });
  blob.arrayBuffer = async () => { throw new Error("Stored Blob is unreadable"); };
  const { cache, writes, fetches } = setup({ cachedIcon: { ...cachedMetadata, blob } });
  const shown = new Promise(resolve => {
    cache.subscribe(() => {
      const source = cache.source(feed.id);
      if (source) resolve(source);
    });
  });
  const stop = cache.start();
  try {
    assert.equal(await shown, "blob:feed-icon");
    assert.equal(fetches.length, 1);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].contentType, "image/png");
    assert.deepEqual(Buffer.from(writes[0].bytes), iconBytes);
    assert.ok(!("blob" in writes[0]));
  } finally {
    stop();
  }
});
