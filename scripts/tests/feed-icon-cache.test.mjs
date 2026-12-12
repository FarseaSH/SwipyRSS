import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../../src/services/web/FeedIconCache.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const feed = { id: "feed/test", feedUrl: "https://rss.example/feed", iconUrl: "https://rss.example/icon.png" };
const iconBytes = Buffer.from("test icon bytes");

function setup({ legacy = false, pauseFirstRead = false, failRead = false } = {}) {
  const blob = new Blob([iconBytes], { type: "image/png" });
  if (legacy) Object.defineProperty(blob, "arrayBuffer", { value: undefined });
  const readers = [];
  const writes = [];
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
    async clearFeedIcons() { return 1; }

    async putFeedIcon(record) {
      writes.push(record);
      return true;
    }
  }

  class IconURL extends URL {
    static createObjectURL() { return "blob:feed-icon"; }
    static revokeObjectURL() {}
  }

  const exports = {};
  vm.runInNewContext(outputText, {
    exports, require: () => ({ IndexedDbStore }), FileReader, ArrayBuffer, AbortController,
    URL: IconURL, crypto: webcrypto, Image: class { async decode() {} },
    window: { location: { href: "https://app.example/" }, setTimeout, clearTimeout },
    fetch: async () => ({ ok: true, headers: new Headers(), blob: async () => blob }),
  });
  return { cache: new exports.FeedIconCache("account", [feed]), readers, writes, firstReadStarted };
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
