import { shouldSuppressTouchPress } from "@/components/touchPressFeedback";
import { getBottomToolbar } from "@/components/toolbarGeometry";
import type { Article, ToolbarPosition } from "@/types";
import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { measureArticlePage } from "./articleVisibility";

const DRAG_SLOP = 6;
const TOUCH_PRESS_DELAY_MS = 60;
const TOUCH_PRESS_FEEDBACK_MS = 180;
const PAGE_SETTLE_MS = 520;
const CONTINUOUS_PAGE_SETTLE_MS = 420;
const WHEEL_MEANINGFUL_IDLE_MS = 110;
const WHEEL_EVENT_MIN_DELTA = 4;
const WHEEL_GESTURE_ACTIVATION_DISTANCE = 22;
const WHEEL_SINGLE_EVENT_DISTANCE = 32;
const WHEEL_TAIL_EVENTS_TO_REARM = 3;
const WHEEL_FRESH_INTENT_WINDOW_MS = 120;
const PAGE_SETTLE_FALLBACK_MS = 80;
const TOP_EDGE_MASK_HEIGHT = 49;
const SYSTEM_GESTURE_BUFFER_PX = 12;
const PAGE_EASING = "cubic-bezier(.22,.61,.36,1)";

type MaskGeometry = {
  topHeight: number;
  bottomTop: number;
};

type PageGeometry = MaskGeometry & { offset: number };
type CardPosition = { top: number; element: HTMLElement };
type TrackGeometry = {
  height: number;
  cards: CardPosition[];
  cardsById: Map<string, CardPosition>;
  pages: Map<number, { anchor: string | null; geometry: PageGeometry }>;
};

type WheelGesturePhase = "initial" | "consumed" | "armed";
type PageVisibility = ReturnType<typeof measureArticlePage>;
type ReadSnapshot = { batch: Set<string>; ids: string[] };
const EMPTY_READ_PREVIEW: ReadonlySet<string> = new Set();
const NO_READ_PREVIEW = { ids: EMPTY_READ_PREVIEW, previousIds: EMPTY_READ_PREVIEW };

type PagingOptions = {
  viewportRef: RefObject<HTMLDivElement | null>;
  toolbarRef: RefObject<HTMLDivElement | null>;
  pageOffsets: number[];
  bottomMaskOffsets: number[];
  articleIds: readonly string[];
  articles: readonly Article[];
  toolbarPosition: ToolbarPosition;
  resetKey: string;
  onPageDirection: (direction: 1 | -1) => void;
  onAutoMarkRead?: (ids: string[]) => void;
  contextMenu: {
    enabled: boolean;
    onLongPress: (articleId: string, x: number, y: number) => boolean;
    onPagingStart: () => void;
  };
};

/**
 * Editable controls retain their arrow-key behavior; list paging must not take over input focus.
 * 编辑控件保留自己的方向键语义，不让列表翻组抢走输入焦点。
 */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable
    || target instanceof HTMLInputElement
    || target instanceof HTMLTextAreaElement
    || target instanceof HTMLSelectElement;
}

/**
 * Exclude the bottom exit gesture in iOS home-screen apps from list paging; ordinary browsers and
 * mouse input are unaffected.
 * iOS 主屏幕应用底部的退出手势不参与列表翻页；普通浏览器和鼠标不受影响。
 */
function startsInSystemGestureArea(event: PointerEvent, viewport: HTMLElement): boolean {
  if (event.pointerType !== "touch") return false;
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone = window.matchMedia("(display-mode: standalone)").matches
    || (navigator as Navigator & { standalone?: boolean }).standalone === true;
  if (!ios || !standalone) return false;

  const safeBottom = Number.parseFloat(getComputedStyle(viewport).getPropertyValue("--list-safe-area-bottom")) || 0;
  const visualViewport = window.visualViewport;
  const bottom = visualViewport
    ? visualViewport.offsetTop + visualViewport.height
    : window.innerHeight;
  return event.clientY >= bottom - safeBottom - SYSTEM_GESTURE_BUFFER_PX;
}

/**
 * Read mask fallbacks from precomputed groups; recalculate using the final track offset when the actual
 * DOM is available.
 * 读取静态分组的遮罩兜底；真实 DOM 可用时会按最终轨道偏移重新解析。
 */
function getMaskGeometry(
  viewportHeight: number,
  page: number,
  pageCount: number,
  bottomMaskOffsets: readonly number[],
): MaskGeometry {
  return {
    topHeight: page > 0 ? TOP_EDGE_MASK_HEIGHT : 0,
    bottomTop: page < pageCount - 1
      ? (bottomMaskOffsets[page] ?? viewportHeight)
      : viewportHeight,
  };
}

/**
 * Synchronize both viewport masks at constant opacity, moving their boundaries with the same timing
 * as the track.
 * 同步两块视口遮罩；透明度恒定，只让边界与轨道采用相同节奏移动。
 */
function applyMaskGeometry(
  viewport: HTMLDivElement,
  geometry: MaskGeometry,
  duration = 0,
) {
  const topMask = viewport.querySelector<HTMLElement>(".article-edge-control.previous");
  const bottomMask = viewport.querySelector<HTMLElement>(".article-edge-control.next");
  const transition = duration > 0
    ? `height ${duration}ms ${PAGE_EASING}`
    : "none";
  const bottomTransition = duration > 0
    ? `top ${duration}ms ${PAGE_EASING}`
    : "none";

  if (topMask) {
    topMask.style.transition = transition;
    topMask.style.height = `${geometry.topHeight}px`;
  }
  if (bottomMask) {
    bottomMask.style.transition = bottomTransition;
    bottomMask.style.top = `${geometry.bottomTop}px`;
  }
}

/**
 * Map article groups to a vertical track that advances one page per gesture. Pointer dragging snaps
 * according to distance and speed; trackpad wheel input consumes one gesture and waits to rearm,
 * preventing strong momentum from turning two pages while allowing a quick independent next
 * gesture.
 *
 * 将文章组映射为一次一页的垂直手势轨道。
 *
 * 指针拖动根据距离和速度吸附；触控板滚轮使用“消费一次、等待重新武装”
 * 的状态机，防止一次强惯性连续翻两页，又允许用户快速发起下一次手势。
 */
export function useArticlePaging({
  viewportRef, toolbarRef, pageOffsets, bottomMaskOffsets, articleIds, articles, toolbarPosition, resetKey,
  onPageDirection, onAutoMarkRead, contextMenu,
}: PagingOptions) {
  const enabled = articles.length > 0;
  const autoReadEnabled = enabled && onAutoMarkRead !== undefined;
  const pageDirectionRef = useRef(onPageDirection);
  const markReadRef = useRef(onAutoMarkRead);
  const pendingReadIdsRef = useRef<Set<string> | null>(null);
  const [readPreview, setReadPreview] = useState(NO_READ_PREVIEW);
  useLayoutEffect(() => {
    pageDirectionRef.current = onPageDirection;
    markReadRef.current = onAutoMarkRead;
  }, [onAutoMarkRead, onPageDirection]);
  useLayoutEffect(() => {
    // Each list owns its completed turns and any still in flight.
    pendingReadIdsRef.current = autoReadEnabled ? new Set() : null;
    setReadPreview(NO_READ_PREVIEW);
    return () => { pendingReadIdsRef.current = null; };
  }, [autoReadEnabled, resetKey]);
  const contextMenuRef = useRef(contextMenu);
  contextMenuRef.current = contextMenu;
  const cancelLongPressRef = useRef<() => void>(() => {});
  useLayoutEffect(() => { cancelLongPressRef.current(); }, [contextMenu?.enabled, resetKey]);
  const trackRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef(0);
  const settledPageRef = useRef(0);
  const pageOffsetsRef = useRef(pageOffsets);
  const bottomMaskOffsetsRef = useRef(bottomMaskOffsets);
  const pageAnchorArticleIdsRef = useRef(new Map<number, string>());
  const trackGeometryRef = useRef<TrackGeometry | null>(null);
  const pageVisibilityRef = useRef<{ page: number; visibility: PageVisibility } | null>(null);
  const measuredArticlesRef = useRef(articles);
  const layoutRefreshFrameRef = useRef(0);
  const resetKeyRef = useRef(resetKey);
  const suppressClickRef = useRef(false);
  const stepPageRef = useRef<(direction: 1 | -1) => boolean>(() => false);
  const interruptPagingRef = useRef<() => void>(() => {});
  const refreshDragGeometryRef = useRef<() => void>(() => {});
  const [currentPage, setCurrentPage] = useState(0);
  const [settledPage, setSettledPage] = useState(0);
  const [leadingArticleId, setLeadingArticleId] = useState<string | null>(null);
  const [hasNextPage, setHasNextPage] = useState(pageOffsets.length > 1);
  const [visiblePage, setVisiblePage] = useState<{
    page: number;
    articleIds: string[];
    lastReadArticleId: string | null;
  } | null>(null);
  const [returnPageCapacity, setReturnPageCapacity] = useState(0);

  // Group measurement and preloading update offsets, but must not recreate listeners and lose
  // gesture state.
  // 分组测量和预加载会更新偏移，但不能因此重建监听器并丢失手势状态。
  pageOffsetsRef.current = pageOffsets;
  bottomMaskOffsetsRef.current = bottomMaskOffsets;

  const pageCount = Math.max(pageOffsets.length, returnPageCapacity);
  const pageCountRef = useRef(pageCount);
  pageCountRef.current = pageCount;

  const getTrackGeometry = useCallback((viewport: HTMLDivElement): TrackGeometry => {
    if (trackGeometryRef.current) return trackGeometryRef.current;
    const elements = trackRef.current?.querySelectorAll<HTMLElement>("[data-article-id]") ?? [];
    const cards = Array.from(elements, (element) => ({ top: element.offsetTop, element }));
    const cardsById = new Map(cards.map((card) => [card.element.dataset.articleId!, card]));
    const geometry: TrackGeometry = { height: viewport.clientHeight, cards, cardsById, pages: new Map() };
    trackGeometryRef.current = geometry;
    return geometry;
  }, []);

  /**
   * Resolve the snap offset and mask boundaries from the same card positions. The anchor may be
   * the current screen's final article when the bottom toolbar obscures it.
   */
  const getPageGeometry = useCallback((
    viewport: HTMLDivElement,
    page: number,
    anchor = pageAnchorArticleIdsRef.current.get(page) ?? null,
  ): PageGeometry => {
    const { height, cards, cardsById, pages } = getTrackGeometry(viewport);
    const cached = pages.get(page);
    if (cached?.anchor === anchor) return cached.geometry;

    const anchorCard = anchor === null ? undefined : cardsById.get(anchor);
    const offset = anchorCard ? Math.max(0, anchorCard.top - TOP_EDGE_MASK_HEIGHT) : pageOffsetsRef.current[page] ?? 0;
    const pageCount = pageCountRef.current;
    const geometry = { offset, ...getMaskGeometry(height, page, pageCount, bottomMaskOffsetsRef.current) };
    if (page < pageCount - 1) {
      // Find the first card below the viewport in track order. Its predecessor is the preview.
      let first = 0;
      let end = cards.length;
      while (first < end) {
        const middle = (first + end) >>> 1;
        if (cards[middle].top < offset + height) first = middle + 1;
        else end = middle;
      }
      const preview = cards[first - 1];
      if (preview && preview.top >= offset) {
        geometry.bottomTop = first < cards.length ? preview.top - offset : height;
      }
    }
    pages.set(page, { anchor, geometry });
    return geometry;
  }, [getTrackGeometry]);

  /**
   * Synchronize masks, paging entry points, and reading boundaries on a stable view instead of
   * inferring scope from an old last-screen flag.
   * 在稳定画面上同步遮罩、翻屏入口和阅读边界，不使用旧的末屏标志推断范围。
   */
  const refreshLayout = useCallback(() => {
    window.cancelAnimationFrame(layoutRefreshFrameRef.current);
    layoutRefreshFrameRef.current = 0;
    const viewport = viewportRef.current;
    const track = trackRef.current;
    if (!viewport || !track) return;
    if (viewport.classList.contains("is-paging")) {
      if (!trackGeometryRef.current) refreshDragGeometryRef.current();
      return;
    }
    const page = pageRef.current;
    const geometry = getPageGeometry(viewport, page);
    track.style.transition = "none";
    track.style.transform = `translate3d(0, ${-geometry.offset}px, 0)`;
    applyMaskGeometry(viewport, geometry);
    const visibility = measureArticlePage(viewport, toolbarRef.current);
    pageVisibilityRef.current = { page, visibility };
    const { forward, focusedArticleIds } = visibility;
    setHasNextPage(page < pageCountRef.current - 1 && forward.kind !== "end");
    if (page > 0) getPageGeometry(viewport, page - 1);
    if (page < pageCountRef.current - 1 && forward.kind !== "end") {
      getPageGeometry(viewport, page + 1, forward.kind === "anchor" ? forward.articleId : null);
    }
    // If the toolbar obscures the final article, repeat it on the next screen; it remains clickable
    // but cannot yet count as fully read.
    // 工具栏遮住末篇时，下一屏会重复这篇；可点击，但不能提前算作已经完整阅读。
    const nextAnchorIndex = forward.kind === "anchor" ? focusedArticleIds.indexOf(forward.articleId) : -1;
    const readIds = nextAnchorIndex >= 0 ? focusedArticleIds.slice(0, nextAnchorIndex) : focusedArticleIds;
    const lastReadArticleId = readIds.at(-1) ?? null;
    setVisiblePage((previous) => previous?.page === page
      && previous.lastReadArticleId === lastReadArticleId
      && previous.articleIds.length === focusedArticleIds.length
      && previous.articleIds.every((id, index) => id === focusedArticleIds[index])
      ? previous : { page, articleIds: focusedArticleIds, lastReadArticleId });
  }, [getPageGeometry, toolbarRef, viewportRef]);

  const scheduleLayoutRefresh = useCallback(() => {
    // Invalidate immediately so input before the next frame cannot use old geometry.
    pageVisibilityRef.current = null;
    window.cancelAnimationFrame(layoutRefreshFrameRef.current);
    layoutRefreshFrameRef.current = window.requestAnimationFrame(refreshLayout);
  }, [refreshLayout]);

  useLayoutEffect(() => {
    const previous = measuredArticlesRef.current;
    measuredArticlesRef.current = articles;
    if (previous.length !== articles.length || articles.some((article, index) => {
      const old = previous[index];
      return old !== article && (old.id !== article.id || old.title !== article.title
        || old.summaryText !== article.summaryText || old.isRead !== article.isRead);
    })) scheduleLayoutRefresh();
  }, [articles, scheduleLayoutRefresh]);

  /**
   * After regrouping by height, move without animation to the page containing the original anchor
   * article. This corrects layout only and preserves wheel-consumption and momentum state.
   *
   * 页面重新按高度分组后，无动画移动到仍包含原锚点文章的页面。
   * 这个操作只修正布局位置，不重置滚轮的消费和惯性状态。
   */
  const repositionToPage = useCallback((requestedPage: number, anchorArticleId?: string) => {
    interruptPagingRef.current();
    let nextPage = Math.max(
      0,
      Math.min(Math.max(0, pageCountRef.current - 1), requestedPage),
    );
    if (anchorArticleId) {
      const viewport = viewportRef.current;
      const cards = Array.from(trackRef.current?.querySelectorAll<HTMLElement>("[data-article-id]") ?? []);
      const targetIndex = cards.findIndex((card) => card.dataset.articleId === anchorArticleId);
      if (viewport && targetIndex >= 0) {
        const toolbar = getBottomToolbar(toolbarRef.current);
        const readingHeight = Math.max(TOP_EDGE_MASK_HEIGHT + cards[targetIndex].offsetHeight,
          toolbar
            ? Math.min(viewport.clientHeight, toolbar.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 8)
            : viewport.clientHeight);
        // Build adjacent screens forward from the return anchor, leaving each next screen's first
        // article in the preview area so the old route cannot skip articles.
        // 从返回首篇向前生成相邻屏：每屏把下一屏首篇留在预览区，避免旧路线跳过文章。
        const starts = [targetIndex];
        let index = targetIndex;
        while (index > 0) {
          const minimumTop = cards[index].offsetTop - readingHeight + TOP_EDGE_MASK_HEIGHT + 1;
          const candidate = cards.findIndex((card) => card.offsetTop >= minimumTop);
          index = Math.max(0, Math.min(index - 1, candidate));
          starts.unshift(index);
        }
        pageAnchorArticleIdsRef.current.clear();
        starts.forEach((start, page) => pageAnchorArticleIdsRef.current.set(page, cards[start].dataset.articleId!));
        nextPage = starts.length - 1;
        // Advance later screens using actual text boundaries; reserve enough page indices so the
        // precomputed page count cannot truncate this route.
        // 后续屏仍按真实文字边界推进；预留足够页码，不让静态页数提前截断这条路线。
        const capacity = Math.max(pageOffsetsRef.current.length, nextPage + cards.length - targetIndex);
        pageCountRef.current = capacity;
        trackGeometryRef.current = null;
        setReturnPageCapacity(capacity);
      }
    }
    pageRef.current = nextPage;
    settledPageRef.current = nextPage;
    setCurrentPage(nextPage);
    setSettledPage(nextPage);

    setLeadingArticleId(pageAnchorArticleIdsRef.current.get(nextPage) ?? null);
    refreshLayout();
    return nextPage;
  }, [refreshLayout, toolbarRef, viewportRef]);

  /**
   * Let page controls such as edge-mask hot zones reuse the gesture state machine's current paging
   * implementation. A ref keeps the public callback stable so page changes do not recreate native
   * event listeners.
   *
   * 让边缘遮罩热区等页面控件复用手势状态机当前生效的翻组实现。
   * ref 保证公开回调稳定，不会因为页码变化重建原生事件监听器。
   */
  const stepPage = useCallback((direction: 1 | -1) => (
    stepPageRef.current(direction)
  ), []);

  useLayoutEffect(() => {
    if (!enabled) return;
    const viewportElement = viewportRef.current;
    const track = trackRef.current;
    if (!viewportElement || !track) return;
    const viewport = viewportElement;

    // Pointer drag state handles touch, pen, and mouse dragging.
    // 指针拖动状态：负责触摸、触控笔和鼠标拖拽。
    let startY = 0;
    let startX = 0;
    let lastY = 0;
    let lastTime = 0;
    let velocity = 0;
    let dragging = false;
    let reportedDirection = 0;
    let forwardBlocked = false;
    let pointerId: number | null = null;
    let touchPressTimer = 0;
    let longPressTimer = 0;
    let longPressConsumed = false;
    let suppressClickTimer = 0;
    let touchPressedCard: HTMLElement | null = null;
    // Wheel state excludes trailing momentum after consuming a page, then rearms for the next
    // deliberate gesture.
    // 滚轮状态：消费一页后先排除惯性尾部，再重新武装下一次明确发力。
    let wheelGesturePhase: WheelGesturePhase = "initial";
    let wheelIdleTimer = 0;
    let wheelCandidateDirection: 1 | -1 | 0 = 0;
    let wheelCandidateDistance = 0;
    let wheelCandidateEvents = 0;
    let wheelCandidateStartedAt = 0;
    let wheelTailEvents = 0;
    let pendingWheelDirection: 1 | -1 | 0 = 0;
    let pagingSettleTimer = 0;
    let readBatchFrame = 0;
    let paging = false;
    let pagingSequence = 0;
    let finishPagingAnimation: ((completed: boolean) => void) | null = null;
    let dragDeparture: ReturnType<typeof captureDeparture> | null = null;
    let dragGeometry: { from: PageGeometry; next: PageGeometry; previous: PageGeometry } | null = null;
    let previewIds = EMPTY_READ_PREVIEW;
    let previewFrame = 0;

    const setPaging = (value: boolean) => {
      if (value) {
        pageVisibilityRef.current = null;
        window.cancelAnimationFrame(layoutRefreshFrameRef.current);
        window.cancelAnimationFrame(readBatchFrame);
        window.clearTimeout(longPressTimer);
        contextMenuRef.current?.onPagingStart();
      }
      paging = value;
      viewport.classList.toggle("is-paging", value);
    };
    const clearTouchPress = () => {
      window.clearTimeout(longPressTimer);
      window.clearTimeout(touchPressTimer);
      touchPressTimer = 0;
      touchPressedCard?.classList.remove("touch-pressed");
      touchPressedCard = null;
    };
    cancelLongPressRef.current = clearTouchPress;
    const scheduleTouchPress = (event: PointerEvent) => {
      clearTouchPress();
      if (event.pointerType === "mouse" || !(event.target instanceof Element) || shouldSuppressTouchPress(event.target)) return;
      if (event.target.closest("button, a")) return;
      const card = event.target.closest<HTMLElement>(".article-card");
      if (!card || !viewport.contains(card)) return;
      touchPressedCard = card;
      touchPressTimer = window.setTimeout(() => {
        touchPressTimer = 0;
        if (touchPressedCard && !shouldSuppressTouchPress(touchPressedCard)) touchPressedCard.classList.add("touch-pressed");
      }, TOUCH_PRESS_DELAY_MS);
    };
    const releaseTouchPress = (linger: boolean) => {
      window.clearTimeout(touchPressTimer);
      touchPressTimer = 0;
      if (!touchPressedCard) return;
      if (!linger || shouldSuppressTouchPress(touchPressedCard)) {
        clearTouchPress();
        return;
      }
      touchPressedCard.classList.add("touch-pressed");
      touchPressTimer = window.setTimeout(clearTouchPress, TOUCH_PRESS_FEEDBACK_MS);
    };
    const translate = (offset: number, duration = 0) => {
      track.style.transition = duration > 0 ? `transform ${duration}ms ${PAGE_EASING}` : "none";
      track.style.transform = `translate3d(0, ${-offset}px, 0)`;
    };
    const snapToCurrentPage = () => {
      const geometry = getPageGeometry(viewport, pageRef.current);
      translate(geometry.offset);
      applyMaskGeometry(viewport, geometry);
    };

    /**
     * Lock the next screen's first article using actual content boundaries; distinguish the end of
     * content from temporarily unavailable measurements.
     * 根据真实内容边界锁定下一屏首篇，并明确区分到底与暂时无法测量。
     */
    const preparePageAnchor = (resolution: PageVisibility["forward"]): boolean => {
      const targetPage = Math.min(pageCountRef.current - 1, pageRef.current + 1);
      if (targetPage === pageRef.current) return false;
      if (resolution.kind === "end") {
        setHasNextPage(false);
        return false;
      }
      if (resolution.kind === "anchor") {
        pageAnchorArticleIdsRef.current.set(targetPage, resolution.articleId);
      } else {
        pageAnchorArticleIdsRef.current.delete(targetPage);
      }
      setHasNextPage(true);
      return true;
    };

    const captureDeparture = () => {
      const batch = pendingReadIdsRef.current;
      const cached = pageVisibilityRef.current;
      const { forward, focusedArticleIds } = cached?.page === pageRef.current
        ? cached.visibility
        : measureArticlePage(viewport, toolbarRef.current);
      // A repeated article belongs to the destination screen's reading range.
      const anchorIndex = forward.kind === "anchor" ? focusedArticleIds.indexOf(forward.articleId) : -1;
      const ids = anchorIndex >= 0 ? focusedArticleIds.slice(0, anchorIndex) : focusedArticleIds;
      return { forward, readSnapshot: batch && ids.length ? { batch, ids } : null };
    };

    const getDragGeometry = () => {
      const page = pageRef.current;
      const from = getPageGeometry(viewport, page);
      const forward = dragDeparture?.forward;
      const next = forward && forward.kind !== "end" && page < pageCountRef.current - 1
        ? getPageGeometry(viewport, page + 1, forward.kind === "anchor" ? forward.articleId : null)
        : from;
      const previous = page > 0 ? getPageGeometry(viewport, page - 1) : from;
      return { from, next, previous };
    };

    const renderDrag = (geometry: NonNullable<typeof dragGeometry>, dy: number) => {
      const { from } = geometry;
      const to = dy < 0 ? geometry.next : geometry.previous;
      const offset = from === to ? dy * 0.22 : dy;
      const distance = Math.abs(to.offset - from.offset);
      const progress = distance > 0 ? Math.min(1, Math.abs(offset) / distance) : 0;
      translate(from.offset - offset);
      applyMaskGeometry(viewport, {
        topHeight: from.topHeight + (to.topHeight - from.topHeight) * progress,
        bottomTop: from.bottomTop + (to.bottomTop - from.bottomTop) * progress,
      });
    };

    refreshDragGeometryRef.current = () => {
      if (!dragging) return;
      dragGeometry = getDragGeometry();
      renderDrag(dragGeometry, lastY - startY);
    };

    const showReadPreview = (edgeArticleId?: string) => {
      const ids = new Set(pendingReadIdsRef.current);
      if (edgeArticleId !== undefined) ids.add(edgeArticleId);
      if (ids.size === previewIds.size && [...ids].every((id) => previewIds.has(id))) return;

      const previousIds = new Set([...previewIds].filter((id) => !ids.has(id)));
      previewIds = ids.size ? ids : EMPTY_READ_PREVIEW;
      window.cancelAnimationFrame(previewFrame);
      setReadPreview({ ids: previewIds, previousIds });
      if (!previousIds.size) return;
      // Keep the CSS transition disabled through the paint that clears the preview.
      previewFrame = window.requestAnimationFrame(() => {
        previewFrame = window.requestAnimationFrame(() => {
          setReadPreview({ ids: previewIds, previousIds: EMPTY_READ_PREVIEW });
        });
      });
    };

    const scheduleReadBatch = () => {
      window.cancelAnimationFrame(readBatchFrame);
      const batch = pendingReadIdsRef.current;
      if (!batch?.size || paging || document.hidden) return;

      // Let the destination paint before changing the cards and unread counts.
      readBatchFrame = window.requestAnimationFrame(() => {
        readBatchFrame = window.requestAnimationFrame(() => {
          if (paging || document.hidden || pendingReadIdsRef.current !== batch) return;
          const ids = Array.from(batch);
          batch.clear();
          markReadRef.current?.(ids);
          showReadPreview();
        });
      });
    };

    /**
     * Clear the candidate offset for the next page turn.
     * 清空下一次翻页的位移候选。
     */
    function resetWheelCandidate() {
      wheelCandidateDirection = 0;
      wheelCandidateDistance = 0;
      wheelCandidateEvents = 0;
      wheelCandidateStartedAt = 0;
    }

    /**
     * Rearm after trailing momentum ends; confirm a new gesture using multiple events.
     * 尾部结束后重新武装；新动作需要多个事件共同确认。
     */
    function armWheelGesture() {
      window.clearTimeout(wheelIdleTimer);
      wheelGesturePhase = "armed";
      wheelTailEvents = 0;
      resetWheelCandidate();
    }

    /**
     * Schedule rearming only for meaningful movement so tiny momentum cannot postpone it
     * indefinitely.
     * 只按有效位移安排重新武装，微小惯性不再无限推迟计时。
     */
    function scheduleWheelIdle() {
      window.clearTimeout(wheelIdleTimer);
      wheelIdleTimer = window.setTimeout(() => {
        if (wheelGesturePhase === "consumed") armWheelGesture();
        else resetWheelCandidate();
      }, WHEEL_MEANINGFUL_IDLE_MS);
    }

    /**
     * Lock the completed page turn and initially treat subsequent events as trailing momentum.
     * 锁定刚完成的翻页，后续事件先作为惯性尾部处理。
     */
    function consumeWheelGesture() {
      wheelGesturePhase = "consumed";
      wheelTailEvents = 0;
      resetWheelCandidate();
      scheduleWheelIdle();
    }

    /**
     * After snapping finishes, dequeue a page confirmed by an independent gesture and recheck its
     * boundaries.
     * 当吸附完成时取出一个由独立手势确认的缓冲页，并重新校验边界。
     */
    function flushPendingWheelPage(): boolean {
      if (!pendingWheelDirection) return false;
      const direction = pendingWheelDirection;
      pendingWheelDirection = 0;
      return beginWheelPage(direction, CONTINUOUS_PAGE_SETTLE_MS);
    }

    /**
     * Cancel the old animation completion handler so interrupted snapping cannot later release or
     * overwrite newer state.
     * 取消旧的动画完成器，避免被中断的吸附稍后释放或覆盖新状态。
     */
    function cancelPagingCompletion() {
      pagingSequence += 1;
      window.clearTimeout(pagingSettleTimer);
      finishPagingAnimation = null;
    }

    /**
     * Snap the track to the target page; transitionend and the timeout fallback share one
     * completion path.
     * 将轨道吸附到目标页；transitionend 与超时兜底共用唯一完成出口。
     */
    function settle(next: number, duration: number, readSnapshot: ReadSnapshot | null) {
      cancelPagingCompletion();
      const sequence = pagingSequence;
      const previousPage = pageRef.current;
      const targetPage = Math.max(0, Math.min(Math.max(0, pageCountRef.current - 1), next));
      const targetAnchor = pageAnchorArticleIdsRef.current.get(targetPage) ?? null;
      const departure = targetPage > previousPage ? readSnapshot : null;
      const geometry = getPageGeometry(viewport, targetPage);
      if (departure && departure.batch === pendingReadIdsRef.current) {
        // Only the outgoing card still visible under the destination's top mask changes early.
        const edgeArticleId = departure.ids.at(-1)!;
        const card = getTrackGeometry(viewport).cardsById.get(edgeArticleId);
        if (card && card.top < geometry.offset + geometry.topHeight
          && card.top + card.element.offsetHeight > geometry.offset) showReadPreview(edgeArticleId);
      }
      setPaging(true);
      pageRef.current = targetPage;
      setCurrentPage(targetPage);
      setLeadingArticleId(targetAnchor);
      translate(geometry.offset, duration);
      applyMaskGeometry(viewport, geometry, duration);

      const complete = (completed: boolean) => {
        if (sequence !== pagingSequence) return;
        cancelPagingCompletion();
        settledPageRef.current = pageRef.current;
        setSettledPage(pageRef.current);
        setLeadingArticleId(pageAnchorArticleIdsRef.current.get(pageRef.current) ?? null);
        if (departure) {
          if (completed && departure.batch === pendingReadIdsRef.current) {
            for (const id of departure.ids) departure.batch.add(id);
          }
          showReadPreview();
        }
        setPaging(false);
        if (completed && pendingWheelDirection) {
          // Measure the screen we just reached before starting the buffered turn.
          refreshLayout();
          if (flushPendingWheelPage()) return;
        } else {
          scheduleLayoutRefresh();
        }
        scheduleReadBatch();
      };
      finishPagingAnimation = complete;
      pagingSettleTimer = window.setTimeout(() => complete(true), duration + PAGE_SETTLE_FALLBACK_MS);
    }

    /**
     * Give non-wheel input higher priority so an old buffered page cannot execute afterward.
     * 非滚轮输入拥有更高优先级，避免稍后又执行旧的缓冲页。
     */
    function cancelPendingWheelPage() {
      pendingWheelDirection = 0;
      window.clearTimeout(wheelIdleTimer);
      resetWheelGesture();
    }

    /**
     * Request one-group movement from buttons or the keyboard with consistent direction and
     * snapping animation.
     * 从按钮或键盘请求移动一组，并统一发送方向和吸附动画。
     */
    const requestPageStep = (direction: 1 | -1): boolean => {
      cancelPendingWheelPage();
      const next = Math.max(0, Math.min(pageCountRef.current - 1, pageRef.current + direction));
      if (next === pageRef.current || paging) return false;
      const departure = direction > 0 ? captureDeparture() : null;
      if (departure && !preparePageAnchor(departure.forward)) return false;
      pageDirectionRef.current(direction);
      settle(next, PAGE_SETTLE_MS, departure?.readSnapshot ?? null);
      return true;
    };
    stepPageRef.current = requestPageStep;
    /**
     * Restore the full initial gesture state for non-wheel interaction.
     * 非滚轮交互重新建立完整的初始手势状态。
     */
    function resetWheelGesture() {
      wheelGesturePhase = "initial";
      wheelTailEvents = 0;
      resetWheelCandidate();
    }

    /**
     * Consume a confirmed gesture, changing the page index by exactly one.
     * 消费一个已确认手势，每次只把页码增减一。
     */
    function beginWheelPage(direction: 1 | -1, duration = PAGE_SETTLE_MS): boolean {
      const next = Math.max(0, Math.min(pageCountRef.current - 1, pageRef.current + direction));
      if (next === pageRef.current) {
        resetWheelCandidate();
        return false;
      }
      const departure = direction > 0 ? captureDeparture() : null;
      if (departure && !preparePageAnchor(departure.forward)) {
        resetWheelCandidate();
        return false;
      }
      consumeWheelGesture();
      pageDirectionRef.current(direction);
      settle(next, duration, departure?.readSnapshot ?? null);
      return true;
    }
    /**
     * Accumulate meaningful wheel movement in the same direction until it reaches the gesture
     * confirmation distance. Reset on direction changes so small trackpad rebound cannot add to the
     * original movement.
     *
     * 累计同方向的有效滚轮位移，直到达到一次明确手势的确认距离。
     * 方向改变时从零开始，避免把触控板的细小回弹与原方向位移相加。
     */
    const accumulateWheelIntent = (direction: 1 | -1, magnitude: number, now: number, allowSingleEvent: boolean): boolean => {
      const candidateExpired = wheelCandidateStartedAt > 0
        && now - wheelCandidateStartedAt > WHEEL_FRESH_INTENT_WINDOW_MS;
      if (direction !== wheelCandidateDirection || candidateExpired) {
        wheelCandidateDirection = direction;
        wheelCandidateDistance = 0;
        wheelCandidateEvents = 0;
        wheelCandidateStartedAt = now;
      }
      wheelCandidateDistance += magnitude;
      wheelCandidateEvents += 1;
      const enoughEvents = wheelGesturePhase === "initial"
        || allowSingleEvent
        || wheelCandidateEvents >= 2;
      return enoughEvents && wheelCandidateDistance >= WHEEL_GESTURE_ACTIVATION_DISTANCE;
    };

    /**
     * During animation, accept only newly rearmed gestures and verify their target before queuing
     * them.
     * 动画中只接收已重新武装的新手势，并在入队前确认目标仍然有效。
     */
    function queueWheelPage(direction: 1 | -1): boolean {
      if (pendingWheelDirection) return false;
      const next = Math.max(0, Math.min(pageCountRef.current - 1, pageRef.current + direction));
      if (next === pageRef.current) {
        resetWheelCandidate();
        return false;
      }
      pendingWheelDirection = direction;
      consumeWheelGesture();
      return true;
    }
    const releasePointer = () => {
      const previousPointerId = pointerId;
      pointerId = null;
      dragging = false;
      dragDeparture = null;
      dragGeometry = null;
      forwardBlocked = false;
      reportedDirection = 0;
      velocity = 0;
      if (previousPointerId !== null && viewport.hasPointerCapture(previousPointerId)) {
        viewport.releasePointerCapture(previousPointerId);
      }
      window.clearTimeout(suppressClickTimer);
      suppressClickTimer = window.setTimeout(() => { suppressClickRef.current = false; }, longPressConsumed ? 800 : 0);
    };
    /**
     * System takeover and blur only cancel drag-follow movement; they must not commit paging or
     * mark articles as read automatically.
     * 系统接管和失焦只撤销跟手位移，不能提交翻页或自动已读。
     */
    const cancelPointerGesture = () => {
      if (pointerId === null) return;
      clearTouchPress();
      suppressClickRef.current = true;
      if (dragging) {
        cancelPagingCompletion();
        snapToCurrentPage();
        setPaging(false);
        scheduleLayoutRefresh();
        scheduleReadBatch();
      }
      releasePointer();
    };
    const interruptPaging = () => {
      pendingWheelDirection = 0;
      cancelPointerGesture();
      finishPagingAnimation?.(false);
    };
    interruptPagingRef.current = interruptPaging;
    // Pointer phase: determine vertical intent, then capture the pointer and move the track with
    // the drag.
    // 指针阶段：先判定纵向意图，再捕获指针并跟手移动轨道。
    const onPointerDown = (event: PointerEvent) => {
      if (!event.isPrimary) { clearTouchPress(); return; }
      if (document.hidden || event.button !== 0 || pointerId !== null || paging) return;
      // Decide only from the starting point; moving into the list from the protected area does not
      // transfer control of this touch.
      // 只按起点判定；从保护区滑入列表后也不会重新接管这次触摸。
      if (startsInSystemGestureArea(event, viewport)) return;
      cancelPendingWheelPage();
      pointerId = event.pointerId;
      startX = event.clientX;
      startY = lastY = event.clientY;
      lastTime = performance.now();
      velocity = 0;
      dragging = false;
      reportedDirection = 0;
      forwardBlocked = false;
      window.clearTimeout(suppressClickTimer);
      suppressClickRef.current = false;
      longPressConsumed = false;
      scheduleTouchPress(event);
      const card = event.target instanceof Element ? event.target.closest<HTMLElement>(".article-card:not([inert])") : null;
      if (contextMenuRef.current?.enabled && event.pointerType !== "mouse" && card?.dataset.articleId && !card.closest("[inert]")) {
        const articleId = card.dataset.articleId;
        longPressTimer = window.setTimeout(() => {
          clearTouchPress();
          if (contextMenuRef.current?.enabled && contextMenuRef.current.onLongPress(articleId, startX, startY)) {
            longPressConsumed = true;
            suppressClickRef.current = true;
          }
        }, 500);
      }
    };
    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return;
      if (longPressConsumed) { event.preventDefault(); event.stopPropagation(); return; }
      const dy = event.clientY - startY;
      const dx = event.clientX - startX;
      if (Math.hypot(dx, dy) >= DRAG_SLOP) clearTouchPress();
      if (!dragging) {
        if (Math.abs(dy) < DRAG_SLOP || Math.abs(dy) <= Math.abs(dx)) return;
        // Resolve from the departure screen even if the finger changes direction mid-drag.
        dragDeparture = pageRef.current < pageCountRef.current - 1 ? captureDeparture() : null;
        dragGeometry = getDragGeometry();
        dragging = true;
        suppressClickRef.current = true;
        cancelPagingCompletion();
        setPaging(true);
        viewport.setPointerCapture(event.pointerId);
      }
      event.preventDefault();
      const now = performance.now();
      velocity = (event.clientY - lastY) / Math.max(1, now - lastTime);
      lastY = event.clientY;
      lastTime = now;
      const atStart = pageRef.current === 0 && dy > 0;
      const direction = dy < 0 ? 1 : -1;
      const atStaticEnd = pageRef.current === pageCountRef.current - 1 && direction > 0;
      if (!atStart && !atStaticEnd && direction !== reportedDirection) {
        reportedDirection = direction;
        forwardBlocked = direction > 0 && dragDeparture !== null && !preparePageAnchor(dragDeparture.forward);
        if (!forwardBlocked) pageDirectionRef.current(direction);
      }
      if (dragGeometry) renderDrag(dragGeometry, dy);
    };
    const onPointerEnd = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return;
      window.clearTimeout(longPressTimer);
      releaseTouchPress(event.type === "pointerup" && !dragging && !longPressConsumed);
      const dy = event.clientY - startY;
      if (dragging) {
        const direction = dy < 0 ? 1 : -1;
        const shouldMove = Math.abs(dy) > getTrackGeometry(viewport).height * 0.12 || Math.abs(velocity) > 0.55;
        if (direction > 0 && shouldMove && reportedDirection !== direction && dragDeparture) {
          forwardBlocked = !preparePageAnchor(dragDeparture.forward);
        }
        settle(shouldMove && !forwardBlocked ? pageRef.current + direction : pageRef.current, PAGE_SETTLE_MS, dragDeparture?.readSnapshot ?? null);
      }
      releasePointer();
    };
    const onPointerCancel = (event: PointerEvent) => {
      if (event.pointerId === pointerId) cancelPointerGesture();
    };
    const onAdditionalPointer = (event: PointerEvent) => {
      if (!event.isPrimary) clearTouchPress();
    };
    const onClickCapture = (event: MouseEvent) => {
      if (!longPressConsumed) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    };
    const onLostPointerCapture = (event: PointerEvent) => {
      // Touch is implicitly captured by children such as titles before passing to the list. A
      // child's lost-capture event bubbles during this normal handoff; cancel dragging only when
      // the list itself truly loses capture.
      // 触摸先由标题等子元素隐式捕获，再交给列表。子元素的丢失事件会冒泡，
      // 这是正常交接；只有列表自身真正丢失捕获时才撤销拖动。
      if (event.target === viewport && event.pointerId === pointerId
        && !viewport.hasPointerCapture(event.pointerId)) cancelPointerGesture();
    };
    /**
     * Keep pages committed on release; discard only unfinished dragging and buffered subsequent
     * page turns.
     * 已松手提交的页保留，只丢弃未完成拖动和缓冲的后续翻页。
     */
    const suspendInteraction = () => {
      cancelPendingWheelPage();
      interruptPaging();
      clearTouchPress();
      window.cancelAnimationFrame(readBatchFrame);
      snapToCurrentPage();
      setPaging(false);
    };
    const onVisibilityChange = () => {
      if (document.hidden) suspendInteraction();
      else scheduleReadBatch();
    };
    // Wheel phase: consume one page per actual gesture and buffer at most one subsequent gesture
    // during animation.
    // 滚轮阶段：每个真实手势只消费一页，动画期间最多缓冲一个后续手势。
    const onWheel = (event: WheelEvent) => {
      if (document.hidden) return;
      const magnitude = Math.abs(event.deltaY);
      const horizontalMagnitude = Math.abs(event.deltaX);

      // Consume diagonal gestures only when vertical intent dominates so horizontal momentum cannot
      // be mistaken for upward paging.
      // 斜向手势只在纵向意图占主导时才由列表消费，避免横向惯性被当成向上翻组。
      if (magnitude < 1 || magnitude <= horizontalMagnitude * 1.1) return;
      event.preventDefault();
      const now = performance.now();
      const direction: 1 | -1 = event.deltaY > 0 ? 1 : -1;

      if (magnitude < WHEEL_EVENT_MIN_DELTA) {
        // Tiny momentum does not extend the timeout; consecutive low-amplitude events can confirm
        // that the previous gesture has ended early.
        // 微小惯性不续期；连续低幅尾部可提前确认上一手势已经释放。
        if (wheelGesturePhase === "consumed") {
          wheelTailEvents += 1;
          if (wheelTailEvents >= WHEEL_TAIL_EVENTS_TO_REARM) armWheelGesture();
        }
        return;
      }

      // Do not queue a third page when the buffer is full, but keep tracking meaningful momentum to
      // schedule rearming correctly.
      // 缓冲已满时不堆积第三页，但仍跟踪有效惯性，以正确安排下一次重新武装。
      scheduleWheelIdle();
      if (pendingWheelDirection) {
        wheelGesturePhase = "consumed";
        wheelTailEvents = 0;
        resetWheelCandidate();
        return;
      }
      if (wheelGesturePhase === "consumed") {
        wheelTailEvents = 0;
        return;
      }

      const allowSingleEvent = event.deltaMode !== 0 || magnitude >= WHEEL_SINGLE_EVENT_DISTANCE;
      if (accumulateWheelIntent(direction, magnitude, now, allowSingleEvent)) {
        if (paging) {
          queueWheelPage(direction);
        } else {
          beginWheelPage(direction);
        }
      }
    };
    const onTrackTransitionEnd = (event: TransitionEvent) => {
      if (event.target !== track || event.propertyName !== "transform") return;
      finishPagingAnimation?.(true);
    };
    const onTrackTransitionCancel = (event: TransitionEvent) => {
      if (event.target !== track || event.propertyName !== "transform" || !finishPagingAnimation) return;
      // A cancellation from the preceding turn can arrive after its successor has started.
      if (track.getAnimations?.().some((animation) => "transitionProperty" in animation && animation.transitionProperty === "transform")) return;
      interruptPaging();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (document.hidden) return;
      if (event.defaultPrevented || event.isComposing || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
      if (viewport.closest("[inert]") || document.querySelector("[role='menu'], .feed-read-confirm") || document.getElementById("mark-read-confirm-popover") || isEditableTarget(event.target)) return;
      const key = event.key.toLowerCase();
      const direction = event.key === "ArrowDown" || event.key === "PageDown" || key === "j"
        ? 1
        : event.key === "ArrowUp" || event.key === "PageUp" || key === "k"
          ? -1
          : 0;
      if (!direction) return;
      event.preventDefault();
      // Arrow keys, Page keys, and J/K share the same paging path as buttons and dragging.
      // 方向键、Page 键和 J/K 共用按钮、拖动相同的翻组出口。
      requestPageStep(direction);
    };
    const onResize = () => {
      trackGeometryRef.current = null;
      interruptPaging();
      snapToCurrentPage();
      scheduleLayoutRefresh();
    };

    // Return to the first page when the scope changes; preserve the nearest possible page when only
    // the article count changes.
    // 范围变化回到第一页；仅文章数量变化时保留尽可能接近的页码。
    if (resetKeyRef.current !== resetKey) {
      trackGeometryRef.current = null;
      setReturnPageCapacity(0);
      pageRef.current = 0;
      settledPageRef.current = 0;
      pageAnchorArticleIdsRef.current.clear();
      resetKeyRef.current = resetKey;
    } else {
      pageRef.current = Math.min(pageRef.current, Math.max(0, pageCountRef.current - 1));
      settledPageRef.current = Math.min(settledPageRef.current, Math.max(0, pageCountRef.current - 1));
    }
    setCurrentPage(pageRef.current);
    setSettledPage(settledPageRef.current);
    setLeadingArticleId(pageAnchorArticleIdsRef.current.get(settledPageRef.current) ?? null);
    snapToCurrentPage();
    scheduleLayoutRefresh();
    // Register all native listeners in the same effect and clean them up in matching pairs.
    // 所有原生监听都在同一个 effect 中注册和成对清理。
    viewport.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("pointerdown", onAdditionalPointer, true);
    viewport.addEventListener("click", onClickCapture, true);
    viewport.addEventListener("pointermove", onPointerMove, { passive: false });
    viewport.addEventListener("pointerup", onPointerEnd);
    viewport.addEventListener("pointercancel", onPointerCancel);
    viewport.addEventListener("lostpointercapture", onLostPointerCapture);
    viewport.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("keydown", onKeyDown);
    track.addEventListener("transitionend", onTrackTransitionEnd);
    track.addEventListener("transitioncancel", onTrackTransitionCancel);
    window.addEventListener("resize", onResize);
    window.addEventListener("blur", suspendInteraction);
    window.addEventListener("focus", scheduleReadBatch);
    window.addEventListener("pagehide", suspendInteraction);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stepPageRef.current = () => false;
      interruptPagingRef.current = () => {};
      refreshDragGeometryRef.current = () => {};
      window.clearTimeout(wheelIdleTimer);
      clearTouchPress();
      cancelPointerGesture();
      window.cancelAnimationFrame(layoutRefreshFrameRef.current);
      trackGeometryRef.current = null;
      pageVisibilityRef.current = null;
      window.clearTimeout(suppressClickTimer);
      suppressClickRef.current = false;
      cancelPagingCompletion();
      window.cancelAnimationFrame(readBatchFrame);
      window.cancelAnimationFrame(previewFrame);
      setPaging(false);
      viewport.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("pointerdown", onAdditionalPointer, true);
      viewport.removeEventListener("click", onClickCapture, true);
      viewport.removeEventListener("pointermove", onPointerMove);
      viewport.removeEventListener("pointerup", onPointerEnd);
      viewport.removeEventListener("pointercancel", onPointerCancel);
      viewport.removeEventListener("lostpointercapture", onLostPointerCapture);
      viewport.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKeyDown);
      track.removeEventListener("transitionend", onTrackTransitionEnd);
      track.removeEventListener("transitioncancel", onTrackTransitionCancel);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("blur", suspendInteraction);
      window.removeEventListener("focus", scheduleReadBatch);
      window.removeEventListener("pagehide", suspendInteraction);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [enabled, getPageGeometry, getTrackGeometry, refreshLayout, resetKey, scheduleLayoutRefresh, toolbarRef, viewportRef]);

  useLayoutEffect(() => {
    const maximumPage = Math.max(0, pageCount - 1);
    const viewport = viewportRef.current;
    const track = trackRef.current;
    if (!viewport || !track) return;
    trackGeometryRef.current = null;

    if (pageRef.current > maximumPage) {
      interruptPagingRef.current();
      // Clamp the target and stable page when articles are removed; preserve position when
      // preloading adds pages.
      // 文章减少时夹紧目标和稳定页；预加载增加页数时保留当前位置。
      pageRef.current = maximumPage;
      settledPageRef.current = maximumPage;
      setCurrentPage(maximumPage);
      setSettledPage(maximumPage);
    }

    if (viewport.classList.contains("is-paging")) {
      // Refresh both sides of an active drag together. An in-flight snap keeps its endpoints
      // until completion so a prefetch cannot retarget just the masks mid-transition.
      scheduleLayoutRefresh();
      return;
    }

    // Synchronize the group's updated snap offset when measurements change even if the anchor
    // remains in the same group.
    // 测量结果改变但锚点仍在同组时，也要同步该组新的真实吸附偏移。
    refreshLayout();
  }, [articleIds, bottomMaskOffsets, pageCount, pageOffsets, refreshLayout, scheduleLayoutRefresh, viewportRef]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const track = trackRef.current;
    if (!enabled || !viewport || !track) return;
    // Height-tier changes use CSS transitions; completing React measurement does not mean the
    // actual cards have stopped resizing.
    // 高度档位变化带有 CSS 过渡。React 测量结束不代表真实卡片已经停止变化。
    const observer = new ResizeObserver((entries) => {
      if (entries.some(({ target }) => target !== toolbar)) trackGeometryRef.current = null;
      scheduleLayoutRefresh();
    });
    observer.observe(viewport);
    const toolbar = getBottomToolbar(toolbarRef.current);
    if (toolbar) observer.observe(toolbar);
    track.querySelectorAll<HTMLElement>("[data-article-id]").forEach((card) => observer.observe(card));

    // A dormant toolbar can start obscuring text on hover or focus without changing size.
    const toolbarChanges = toolbar ? new MutationObserver(scheduleLayoutRefresh) : null;
    const onToolbarInteraction = () => {
      if (toolbar?.classList.contains("dimmed")) scheduleLayoutRefresh();
    };
    const onToolbarTransition = (event: TransitionEvent) => {
      if (event.target === toolbar && event.propertyName === "transform") scheduleLayoutRefresh();
    };
    if (toolbar) {
      toolbarChanges?.observe(toolbar, { attributes: true, attributeFilter: ["class", "style"] });
      toolbar.addEventListener("pointerenter", onToolbarInteraction);
      toolbar.addEventListener("pointerleave", onToolbarInteraction);
      toolbar.addEventListener("focusin", onToolbarInteraction);
      toolbar.addEventListener("focusout", onToolbarInteraction);
      toolbar.addEventListener("transitionend", onToolbarTransition);
      toolbar.addEventListener("transitioncancel", onToolbarTransition);
    }
    document.fonts?.addEventListener("loadingdone", scheduleLayoutRefresh);
    scheduleLayoutRefresh();
    return () => {
      observer.disconnect();
      toolbarChanges?.disconnect();
      toolbar?.removeEventListener("pointerenter", onToolbarInteraction);
      toolbar?.removeEventListener("pointerleave", onToolbarInteraction);
      toolbar?.removeEventListener("focusin", onToolbarInteraction);
      toolbar?.removeEventListener("focusout", onToolbarInteraction);
      toolbar?.removeEventListener("transitionend", onToolbarTransition);
      toolbar?.removeEventListener("transitioncancel", onToolbarTransition);
      document.fonts?.removeEventListener("loadingdone", scheduleLayoutRefresh);
    };
  }, [articleIds, enabled, scheduleLayoutRefresh, toolbarPosition, toolbarRef, viewportRef]);

  return { viewportRef, trackRef, currentPage, settledPage, leadingArticleId, hasNextPage,
    focusedArticleIds: visiblePage?.page === currentPage ? visiblePage.articleIds : null,
    lastReadArticleId: visiblePage?.page === currentPage ? visiblePage.lastReadArticleId : null,
    readPreview, suppressClickRef, repositionToPage, stepPage };
}
