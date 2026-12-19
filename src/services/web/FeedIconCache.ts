import { sha256 } from "js-sha256";
import type { Feed } from "@/types";
import { IndexedDbStore, type FeedIconRecord, type StoredFeedIconRecord } from "./IndexedDbStore";

const RECHECK_AFTER_MS = 24 * 60 * 60 * 1_000;
const REQUEST_TIMEOUT_MS = 15_000;
const CONCURRENCY = 3;
const store = new IndexedDbStore();

// FreshRSS p/themes/icons/default_favicon.ico
const DEFAULT_FAVICON_SHA256 = "b4102b529df88d9333930f861788eb03a32a67352542b527a98c3bf3b3ed37fe";

function cacheKey(feed: Feed): string {
  return JSON.stringify([feed.id, feed.feedUrl ?? ""]);
}

function readIconBytes(blob: Blob, signal: AbortSignal): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === "function") return blob.arrayBuffer();

  // Older Safari can read the same Blob through FileReader.
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const abort = () => reader.abort();
    const cleanup = () => signal.removeEventListener("abort", abort);
    reader.onloadend = () => {
      cleanup();
      if (reader.result instanceof ArrayBuffer) resolve(reader.result);
      else reject(reader.error ?? new Error("Unable to read feed icon bytes"));
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      reader.readAsArrayBuffer(blob);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

type IconContent = Pick<FeedIconRecord, "bytes" | "contentType" | "hash">;

async function decodeIcon(blob: Blob): Promise<void> {
  const image = new Image();
  const url = URL.createObjectURL(blob);
  try {
    image.src = url;
    await image.decode();
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function fetchIcon(rawUrl: string, signal: AbortSignal): Promise<IconContent | null> {
  const url = new URL(rawUrl, window.location.href);
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;

  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal.aborted) return null;
  signal.addEventListener("abort", abort, { once: true });
  const timeout = window.setTimeout(abort, REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      cache: "no-store",
      credentials: "same-origin",
      referrerPolicy: "no-referrer",
      signal: controller.signal,
    });
    if (!response.ok) return null;
    // FreshRSS identifies its default response in this header when it is readable.
    if (/\bfilename="?default_favicon\.ico"?(?:\s*;|\s*$)/i.test(response.headers.get("Content-Disposition") ?? "")) {
      return null;
    }

    const blob = await response.blob();
    if (controller.signal.aborted || !blob.size || !blob.type.startsWith("image/")) return null;

    const bytes = await readIconBytes(blob, controller.signal);
    if (controller.signal.aborted) return null;
    const subtle = globalThis.crypto?.subtle;
    let hash: string;
    if (typeof subtle?.digest === "function") {
      const digest = await subtle.digest("SHA-256", bytes);
      hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    } else {
      // Feed icons use the digest to recognize placeholder images and identify cached content.
      hash = sha256.create().update(new Uint8Array(bytes)).hex();
    }
    if (hash === DEFAULT_FAVICON_SHA256 || controller.signal.aborted) return null;

    await decodeIcon(blob);
    return controller.signal.aborted ? null : { bytes, contentType: blob.type, hash };
  } finally {
    window.clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
  }
}

/** One scheduler and one object URL per feed for the active account. */
export class FeedIconCache {
  private readonly sources = new Map<string, { url: string; hash: string }>();
  private readonly listeners = new Set<() => void>();
  private controller?: AbortController;

  constructor(private readonly accountKey: string, private readonly feeds: Feed[]) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  source(feedId: string | undefined): string | undefined {
    return feedId === undefined ? undefined : this.sources.get(feedId)?.url;
  }

  start() {
    const controller = new AbortController();
    this.controller = controller;
    void this.load(controller.signal);

    return () => {
      this.controller?.abort();
      this.controller = undefined;
      this.releaseSources();
    };
  }

  async clearAndRefresh(): Promise<number | undefined> {
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    const revision = await store.clearFeedIcons(this.accountKey);
    if (controller.signal.aborted) return;
    this.releaseSources();
    const count = await this.refresh(new Map(), revision, controller.signal);
    if (!controller.signal.aborted) return count;
  }

  private async load(signal: AbortSignal) {
    const cached = await store.loadFeedIcons(this.accountKey).catch(() => null);
    if (signal.aborted) return;
    const records = new Map(cached?.icons.map((record) => [record.key, record]));
    await Promise.all(this.feeds.map(async feed => {
      const key = cacheKey(feed);
      const record = records.get(key);
      if (!record) return;

      try {
        let icon: IconContent;
        if ("blob" in record) {
          // Revalidate legacy entries so the next successful download stores bytes instead of a Blob.
          records.delete(key);
          const bytes = await readIconBytes(record.blob, signal);
          if (signal.aborted) return;
          if (!bytes.byteLength || bytes.byteLength !== record.blob.size) {
            throw new Error("Unreadable cached feed icon");
          }
          icon = { bytes, contentType: record.blob.type, hash: record.hash };
          await decodeIcon(new Blob([icon.bytes], { type: icon.contentType }));
        } else {
          icon = record;
        }
        if (!signal.aborted) this.show(feed.id, icon);
      } catch {
        records.delete(key);
      }
    }));
    if (signal.aborted) return;
    this.publish();
    await this.refresh(records, cached?.revision, signal);
  }

  private async refresh(records: ReadonlyMap<string, StoredFeedIconRecord>, revision: number | undefined, signal: AbortSignal): Promise<number> {
    const now = Date.now();
    const queue = Array.from(new Map(this.feeds.map((feed) => [feed.id, feed])).values()).flatMap((feed) => {
      const key = cacheKey(feed);
      const record = records.get(key);
      const url = feed.iconUrl?.trim();
      return url && (!record || now - record.checkedAt >= RECHECK_AFTER_MS) ? [{ id: feed.id, key, url }] : [];
    });
    let index = 0;
    let updated = 0;

    const worker = async () => {
      while (!signal.aborted && index < queue.length) {
        const { id, key, url } = queue[index++];
        try {
          const icon = await fetchIcon(url, signal);
          if (!icon || signal.aborted) continue;
          const record = { ...icon, accountKey: this.accountKey, key, checkedAt: Date.now() };
          if (revision !== undefined) {
            // Storage may be unavailable. Keep showing verified images in memory in that case.
            const accepted = await store.putFeedIcon(record, revision, signal).catch(() => true);
            if (!accepted || signal.aborted) continue;
          }
          if (this.show(id, record)) this.publish();
          updated += 1;
        } catch {
          // A failed request or undecodable response leaves the last verified icon in place.
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
    return updated;
  }

  private show(feedId: string, icon: IconContent): boolean {
    const previous = this.sources.get(feedId);
    if (previous?.hash === icon.hash) return false;
    if (!icon.bytes.byteLength || !icon.contentType.startsWith("image/")) {
      throw new Error("Invalid cached feed icon");
    }
    // Rebuild a memory-backed Blob. Some Safari versions cannot render IndexedDB-backed Blobs.
    const blob = new Blob([icon.bytes], { type: icon.contentType });
    this.sources.set(feedId, { url: URL.createObjectURL(blob), hash: icon.hash });
    if (previous) URL.revokeObjectURL(previous.url);
    return true;
  }

  private releaseSources() {
    for (const { url } of this.sources.values()) URL.revokeObjectURL(url);
    this.sources.clear();
    this.publish();
  }

  private publish() {
    for (const listener of this.listeners) listener();
  }
}
