import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { Article } from "@/types";

const PREFETCH_REMAINING = 2;
const MAX_PAGES_PER_TURN = 3;
const LOADING_NOTICE_DELAY = 250;
const TURN_DURATION = 280;
const MIN_TURN_DURATION = 64;
const TURN_END_FALLBACK_MS = 80;
const REBOUND_DURATION = 160;

export type ArticleDirection = -1 | 1;

type ArticleTurn = {
  direction: ArticleDirection;
  target: Article | null;
  progress: number;
  duration: number;
  startProgress?: number;
};

type PendingNext = { cursors: Set<string>; loading: boolean };

type Options = {
  open: boolean;
  enabled: boolean;
  horizontal: boolean;
  articleId: string;
  resetKey: number;
  listRevision: number;
  viewportRef: RefObject<HTMLDivElement | null>;
  previewViewportRef: RefObject<HTMLDivElement | null>;
  previousArticle: Article | null;
  nextArticle: Article | null;
  remainingLoaded: number;
  continuation?: string;
  onLoadMore: () => Promise<void>;
  onSelectArticle: (id: string) => void;
  onLoadingNext: (visible: boolean) => void;
  onToast: (message: string) => void;
};

/** Coordinate visual turns with the current list and its shared continuation requests. */
export function useReaderArticleNavigation(options: Options) {
  const { open, enabled, horizontal, articleId, resetKey, listRevision, nextArticle, continuation } = options;
  const latest = useRef(options);
  latest.current = options;
  const scrollPositions = useRef(new Map<string, number>());
  const destination = useRef<string | null>(null);
  const [turn, setTurn] = useState<ArticleTurn | null>(null);
  const turnRef = useRef<ArticleTurn | null>(null);
  const settling = useRef(false);
  const frame = useRef(0);
  const settleTimer = useRef(0);
  const finishTurnRef = useRef<(() => void) | null>(null);
  const loadingTimer = useRef(0);
  const pending = useRef<PendingNext | null>(null);
  const [pendingVersion, setPendingVersion] = useState(0);
  const prefetched = useRef<string | undefined>(undefined);

  const updateTurn = useCallback((value: ArticleTurn | null) => {
    turnRef.current = value;
    setTurn(value);
  }, []);

  const cancelTurn = useCallback(() => {
    window.cancelAnimationFrame(frame.current);
    window.clearTimeout(settleTimer.current);
    finishTurnRef.current = null;
    settling.current = false;
    updateTurn(null);
  }, [updateTurn]);

  const finishTurn = useCallback(() => finishTurnRef.current?.(), []);

  const cancelPending = useCallback(() => {
    if (!pending.current) return;
    pending.current = null;
    window.clearTimeout(loadingTimer.current);
    latest.current.onLoadingNext(false);
  }, []);

  useLayoutEffect(() => {
    scrollPositions.current.clear();
    destination.current = null;
    prefetched.current = undefined;
  }, [open, listRevision]);

  useLayoutEffect(() => {
    cancelTurn();
    cancelPending();
    return () => {
      cancelTurn();
      cancelPending();
    };
  }, [articleId, resetKey, listRevision, enabled, horizontal, cancelPending, cancelTurn]);

  const preview = useCallback((direction: ArticleDirection, progress: number) => {
    if (!latest.current.enabled || settling.current) return;
    if (direction < 0) cancelPending();
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const target = direction > 0 ? latest.current.nextArticle : latest.current.previousArticle;
    updateTurn({ direction, target, progress: target ? progress : Math.min(progress / 4, 0.045), duration: 0 });
  }, [cancelPending, updateTurn]);

  const animate = useCallback((direction: ArticleDirection, target: Article | null) => {
    const finish = () => {
      const current = latest.current;
      const adjacent = direction > 0 ? current.nextArticle : current.previousArticle;
      if (target && current.enabled && adjacent?.id === target.id) {
        scrollPositions.current.set(current.articleId, current.viewportRef.current?.scrollTop ?? 0);
        destination.current = target.id;
        current.onSelectArticle(target.id);
      }
      cancelTurn();
    };

    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      finish();
      return;
    }

    window.cancelAnimationFrame(frame.current);
    window.clearTimeout(settleTimer.current);
    finishTurnRef.current = null;
    settling.current = true;
    const previous = turnRef.current;
    const sameTurn = previous?.direction === direction && previous.target?.id === target?.id;
    const progress = sameTurn ? previous.progress : target ? 0 : Math.min(previous?.progress ?? 0.035, 0.045);
    const duration = target ? Math.round(TURN_DURATION - (TURN_DURATION - MIN_TURN_DURATION) * progress) : REBOUND_DURATION;
    const startSettling = () => {
      if (target) finishTurnRef.current = finish;
      updateTurn({ direction, target, progress: target ? 1 : 0, duration, startProgress: target ? progress : undefined });
      // The target layer completes the turn on transitionend; the timer covers a missing event.
      settleTimer.current = window.setTimeout(finish, duration + (target ? TURN_END_FALLBACK_MS : 0));
    };
    const layer = latest.current.previewViewportRef.current;
    if (target && sameTurn && previous.duration === 0 && layer?.isConnected) {
      // Resolve the visible starting pose before applying the transition to the existing layer.
      layer.getBoundingClientRect();
      startSettling();
      return;
    }
    updateTurn({ direction, target, progress, duration: 0 });

    // Paint the starting position before setting the CSS transition's destination.
    frame.current = window.requestAnimationFrame(() => {
      frame.current = window.requestAnimationFrame(startSettling);
    });
  }, [cancelTurn, updateTurn]);

  const rebound = useCallback(() => {
    const current = turnRef.current;
    if (!current || settling.current) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      cancelTurn();
      return;
    }
    const duration = Math.round(REBOUND_DURATION + (TURN_DURATION - REBOUND_DURATION) * current.progress);
    updateTurn({ ...current, progress: 0, duration });
    settling.current = true;
    settleTimer.current = window.setTimeout(cancelTurn, duration);
  }, [cancelTurn, updateTurn]);

  const navigate = useCallback((direction: ArticleDirection) => {
    const current = latest.current;
    if (!current.enabled || settling.current || (direction > 0 && pending.current)) return;
    cancelPending();
    const target = direction > 0 ? current.nextArticle : current.previousArticle;
    animate(direction, target);
    if (target) return;
    if (direction < 0 || !current.continuation) {
      current.onToast(direction < 0 ? "已是第一篇" : "已是最后一篇");
      return;
    }

    const request = { cursors: new Set<string>(), loading: false };
    pending.current = request;
    loadingTimer.current = window.setTimeout(() => {
      if (pending.current === request) latest.current.onLoadingNext(true);
    }, LOADING_NOTICE_DELAY);
    setPendingVersion(version => version + 1);
  }, [animate, cancelPending]);

  const onLoadMore = options.onLoadMore;
  useEffect(() => {
    const request = pending.current;
    if (!enabled || !request) return;
    if (nextArticle) {
      cancelPending();
      animate(1, nextArticle);
      return;
    }
    if (request.loading) return;
    if (!continuation) {
      cancelPending();
      latest.current.onToast("已是最后一篇");
      return;
    }
    const reportFailure = () => {
      if (pending.current !== request) return;
      cancelPending();
      latest.current.onToast("加载失败，再滑一次重试");
    };
    if (request.cursors.has(continuation) || request.cursors.size >= MAX_PAGES_PER_TURN) {
      reportFailure();
      return;
    }

    request.cursors.add(continuation);
    request.loading = true;
    void onLoadMore().then(() => {
      if (pending.current !== request) return;
      request.loading = false;
      setPendingVersion(version => version + 1);
    }, reportFailure);
  }, [enabled, nextArticle, continuation, pendingVersion, onLoadMore, animate, cancelPending]);

  useEffect(() => {
    const current = latest.current;
    const cursor = current.continuation;
    if (!current.enabled || !cursor || current.remainingLoaded > PREFETCH_REMAINING
      || prefetched.current === cursor || pending.current) return;
    prefetched.current = cursor;
    void current.onLoadMore().catch(() => {});
  }, [articleId, enabled, listRevision]);

  const scrollTopFor = useCallback((id: string) => scrollPositions.current.get(id) ?? 0, []);

  return { turn, settling, destination, scrollTopFor, preview, rebound, navigate, cancelPending, cancelTurn, finishTurn };
}
