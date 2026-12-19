import { SwipyMark } from "@/components/SwipyMark";
import { useArticleTime } from "@/lib/time/ArticleTimeProvider";
import { formatArticleTime } from "@/lib/time/articleTime";
import { CalendarDays, Check, ChevronDown, ChevronLeft, ChevronUp, Share2, Star, UserRound } from "lucide-react";
import DOMPurify, { type Config as DOMPurifyConfig } from "dompurify";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type RefObject } from "react";
import { flushSync } from "react-dom";
import { useSideToolbarDismiss } from "@/components/useSideToolbarDismiss";
import { ToolbarAnchor } from "@/components/ToolbarAnchor";
import { FeedIcon } from "@/components/FeedIcon";
import { ReadStateIcon } from "@/components/ReadStateIcon";
import type { ExternalArticleOpenOptions, ExternalArticleOpenResult } from "@/platform/Platform";
import { OriginalArticleDialog } from "./OriginalArticleDialog";
import type { Article, ToolbarPosition } from "@/types";
import { isInteractiveReaderTarget, useReaderInteraction } from "../hooks/useReaderInteraction";
import { useReaderArticleNavigation } from "../hooks/useReaderArticleNavigation";
import { useReaderToolbarSwipe } from "../hooks/useReaderToolbarSwipe";

type Props = {
  open: boolean;
  toolbarPosition: ToolbarPosition;
  obscured?: boolean;
  navigationBlocked?: boolean;
  resetKey: number;
  listRevision: number;
  article: Article;
  onBack: () => void;
  onSwipeBack: () => void;
  onKeyboardBack: () => void;
  previousArticle: Article | null;
  nextArticle: Article | null;
  remainingLoaded: number;
  continuation?: string;
  onSelectArticle: (id: string) => void;
  onLoadMore: () => Promise<void>;
  onLoadingNext: (visible: boolean) => void;
  onToggleRead: () => void;
  onToggleStar: () => void;
  onOpenExternal: (url: string, options?: ExternalArticleOpenOptions) => Promise<ExternalArticleOpenResult | void>;
  onToast: (message: string) => void;
};

const SANITIZE_OPTIONS: DOMPurifyConfig = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ["style", "iframe", "object", "embed", "form", "svg", "math", "audio", "video"],
  FORBID_ATTR: ["style", "srcset", "data-reader-leading-heading"],
  ALLOWED_URI_REGEXP: /^(?:(?:https?):|[^a-z]|[a-z+.-]+(?:[^a-z+.-:]|$))/i,
};
const ARTICLE_TURN_GAP = 12;

/**
 * Display sanitized article content and coordinate reading gestures, state actions, and external
 * links.
 *
 * 展示清洗后的文章正文，并协调阅读手势、状态操作和外链跳转。
 */
export function ReaderPage({ toolbarPosition, open, obscured = false, navigationBlocked = false, resetKey, listRevision,
  article, onBack, onSwipeBack, onKeyboardBack, previousArticle, nextArticle, remainingLoaded, continuation,
  onSelectArticle, onLoadMore, onLoadingNext, onToggleRead, onToggleStar, onOpenExternal, onToast }: Props) {
  const panelRef = useRef<HTMLElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const previewViewportRef = useRef<HTMLDivElement>(null);
  const continuityMarkerRef = useRef<HTMLDivElement>(null);
  const positionMarkerRef = useRef<HTMLDivElement>(null);
  const [originalConfirmation, setOriginalConfirmation] = useState(false);
  const horizontal = toolbarPosition === "bottom";
  const canNavigate = open && !obscured && !originalConfirmation && !navigationBlocked;
  const { turn: pendingTurn, settling, destination, scrollTopFor, preview, rebound, navigate, cancelPending, cancelTurn, finishTurn } = useReaderArticleNavigation({
    open, enabled: canNavigate, horizontal, articleId: article.id, resetKey, listRevision, viewportRef, previewViewportRef, previousArticle,
    nextArticle, remainingLoaded, continuation, onSelectArticle, onLoadMore, onLoadingNext, onToast,
  });
  const leave = useCallback((action: () => void) => {
    cancelPending();
    cancelTurn();
    action();
  }, [cancelPending, cancelTurn]);
  const back = useCallback(() => leave(onBack), [leave, onBack]);
  const swipeBack = useCallback(() => leave(onSwipeBack), [leave, onSwipeBack]);
  const keyboardBack = useCallback(() => leave(onKeyboardBack), [leave, onKeyboardBack]);
  const originalRequestRef = useRef(0);
  const openingOriginalRef = useRef(false);
  const originalArticleUrl = useMemo(
    () => normalizeExternalHttpUrl(article.articleUrl),
    [article.articleUrl],
  );
  useLayoutEffect(() => {
    originalRequestRef.current += 1;
    openingOriginalRef.current = false;
    setOriginalConfirmation(false);
    return () => { originalRequestRef.current += 1; };
  }, [article.id, originalArticleUrl, resetKey, open, obscured]);
  const openOriginalArticle = useCallback(() => {
    if (!originalArticleUrl || !open || obscured || originalConfirmation || openingOriginalRef.current) return;
    const request = ++originalRequestRef.current;
    openingOriginalRef.current = true;
    // Attempt the open during the gesture event so a touch release can retain user activation.
    void onOpenExternal(originalArticleUrl, { preferForeground: true }).then((result) => {
      if (request === originalRequestRef.current && result === "blocked") setOriginalConfirmation(true);
    }).catch(() => {
      if (request === originalRequestRef.current) onToast("暂时无法打开原文，请重试。");
    }).finally(() => {
      if (request === originalRequestRef.current) openingOriginalRef.current = false;
    });
  }, [onOpenExternal, onToast, originalArticleUrl, open, obscured, originalConfirmation]);
  const { toolbarDimmed, wakeToolbar, resetToolbar, collapseToolbar } = useReaderInteraction(
    viewportRef,
    continuityMarkerRef,
    positionMarkerRef,
    panelRef,
    swipeBack,
    keyboardBack,
    open && !obscured && !originalConfirmation,
    toolbarPosition !== "bottom",
    originalArticleUrl ? openOriginalArticle : undefined,
    article.id,
  );
  const toolbarSwipe = useReaderToolbarSwipe({
    toolbarRef, panelRef, enabled: canNavigate && !toolbarDimmed, horizontal, resetKey, settling, preview, rebound,
    cancelPreview: cancelTurn, navigate,
  });
  useSideToolbarDismiss(toolbarRef, canNavigate && !horizontal && !toolbarDimmed, collapseToolbar);
  const turn = pendingTurn?.target?.id === article.id ? null : pendingTurn;
  const previewArticle = turn?.target;
  const turnGap = previewArticle ? ARTICLE_TURN_GAP : 0;
  const outgoingOffset = turn ? -turn.direction * turn.progress : 0;
  const outgoingEdge = turn?.direction === -1 ? "left" : "right";
  const incomingEdge = outgoingEdge === "left" ? "right" : "left";
  const rounding = turn && previewArticle ? turnRounding(horizontal, turn) : undefined;

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const switchedArticle = destination.current === article.id;
    destination.current = null;

    // The reader reuses the same DOM. Even when transparent, absolute markers from the previous
    // article can extend a short article's scrollHeight through their top and height values.
    // 阅读页复用同一个 DOM；旧文章的绝对定位标记即使透明，
    // 其 top/height 仍会把短文章的 scrollHeight 撑长。
    for (const marker of [continuityMarkerRef.current, positionMarkerRef.current]) {
      if (!marker) continue;
      marker.classList.remove("visible");
      marker.style.removeProperty("top");
      marker.style.removeProperty("height");
    }
    if (viewport) viewport.scrollTop = switchedArticle ? scrollTopFor(article.id) : 0;
    if (switchedArticle) wakeToolbar();
    else resetToolbar();
  }, [article.id, resetKey, resetToolbar, wakeToolbar, destination, scrollTopFor]);

  useEffect(() => {
    if (open && !obscured) resetToolbar();
  }, [open, obscured, resetToolbar]);

  useEffect(() => {
    if (!open || obscured) return;
    // Focus the content scroll wrapper so arrow keys and PageUp/PageDown work immediately.
    // 键盘焦点进入正文滚动容器，使方向键和 PageUp/PageDown 立即可用。
    const frame = window.requestAnimationFrame(() => {
      viewportRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, obscured, article.id, resetKey]);

  /**
   * Prefer system sharing; fall back to copying the actual article URL when unsupported.
   * 优先调用系统分享能力，不支持时退化为复制真实文章链接。
   */
  const share = async () => {
    if (settling.current) return;
    cancelPending();
    if (toolbarDimmed) { wakeToolbar(); return; }
    const shareUrl = article.articleUrl ?? location.href;
    try {
      if (navigator.share) await navigator.share({ title: article.title, text: article.summaryText, url: shareUrl });
      else { await navigator.clipboard?.writeText(shareUrl); onToast("文章链接已复制"); }
    } catch { /*
     * No feedback is needed when the user cancels sharing.
     * 用户取消分享时无需反馈
     */ }
  };

  /**
   * Intercept links in sanitized content so third-party pages cannot replace the main application
   * WebView.
   * 拦截清洗后正文中的链接，避免第三方页面替换主应用 WebView。
   */
  const openContentLink = (event: MouseEvent<HTMLDivElement>) => {
    const anchor = (event.target as HTMLElement).closest<HTMLAnchorElement>("a[href]");
    if (!anchor) return;

    event.preventDefault();
    try {
      const url = new URL(anchor.href, article.articleUrl);
      if (url.protocol === "http:" || url.protocol === "https:") onOpenExternal(url.href);
      else onToast("暂不支持打开这种链接");
    } catch {
      onToast("文章链接无效");
    }
  };

  /**
   * The first click on a dormant toolbar only wakes it to prevent accidental article state changes.
   * 工具栏休眠时第一次点击只唤醒，避免用户误操作文章状态。
   */
  const act = (action: () => void) => {
    if (settling.current) return;
    cancelPending();
    if (toolbarDimmed) { wakeToolbar(); return; }
    action();
  };

  /**
   * Article shortcuts reuse button callbacks and execute immediately even when the toolbar is
   * dormant.
   * 文章级快捷键复用按钮回调，工具栏休眠时也立即执行。
   */
  const handleArticleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!canNavigate || event.defaultPrevented || event.nativeEvent.isComposing || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
    if (isInteractiveReaderTarget(event.target)) return;
    const key = event.key.toLowerCase();
    if (key !== "[" && key !== "]" && key !== "enter" && key !== "s") return;
    event.preventDefault();
    wakeToolbar();
    if (key === "[" || key === "]") {
      navigate(key === "[" ? -1 : 1);
    } else if (key === "enter") {
      cancelPending();
      if (originalArticleUrl) onOpenExternal(originalArticleUrl);
      else onToast("当前文章没有可用的原文链接");
    } else {
      cancelPending();
      onToggleStar();
    }
  };

  return (
    <section
      ref={panelRef}
      data-toolbar-position={toolbarPosition}
      data-turning={previewArticle ? "" : undefined}
      className={`reader-panel ${open ? "open" : ""} ${obscured ? "obscured" : ""}`}
      aria-hidden={!open || obscured}
      inert={!open || obscured}
      onKeyDown={handleArticleKeyDown}
    >
      <button
        className="reader-back-button"
        style={{ opacity: toolbarDimmed ? 0.48 : 1 }}
        onClick={back}
        aria-label="返回文章列表"
      ><ChevronLeft size={24}/></button>
      <div
        className="reader-article-nav"
        style={{ opacity: toolbarDimmed ? 0.48 : 1 }}
        role="group"
        aria-label="切换文章"
      >
        <button className="reader-article-nav-button" onClick={() => navigate(-1)} disabled={!previousArticle} aria-label={previousArticle ? "上一篇文章" : "没有上一篇文章"}><ChevronUp size={20}/></button>
        <button className="reader-article-nav-button" onClick={() => navigate(1)} disabled={!nextArticle && !continuation} aria-label={nextArticle || continuation ? "下一篇文章" : "没有下一篇文章"}><ChevronDown size={20}/></button>
      </div>

      {(previewArticle ? [article, previewArticle] : [article]).map(layerArticle => {
        const active = layerArticle.id === article.id;
        const offset = turn && !active ? turn.direction * (1 - turn.progress) : outgoingOffset;
        const edge = turnGap ? (active ? outgoingEdge : incomingEdge) : undefined;
        return <ReaderArticleLayer key={layerArticle.id} article={layerArticle} open={open} toolbarPosition={toolbarPosition}
          scrollTop={scrollTopFor(layerArticle.id)}
          layerRef={active ? viewportRef : previewViewportRef}
          style={turn ? { ...turnStyle(horizontal, offset, turn.duration, turnGap, edge), ...rounding } : undefined}
          onTurnEnd={!active && turn?.startProgress !== undefined ? finishTurn : undefined}
          interaction={active ? {
            continuityMarkerRef, positionMarkerRef, onInteract: cancelPending, onContentLink: openContentLink,
            onOpenOriginal: originalArticleUrl ? () => { void onOpenExternal(originalArticleUrl); } : undefined,
          } : undefined}/>;
      })}

      <ToolbarAnchor position={toolbarPosition}>
        <div ref={toolbarRef} data-toolbar-position={toolbarPosition} className={`reader-toolbar ${!horizontal ? "side-toolbar" : ""} ${toolbarDimmed ? "dimmed" : ""}`}
          {...toolbarSwipe} onClick={() => { if (toolbarDimmed) wakeToolbar(); }}
          aria-label={toolbarDimmed ? "点击激活阅读工具栏" : "阅读工具栏"}>
          <button className="reader-tool" aria-label={article.isRead ? "取消已读" : "标记已读"} onClick={(e) => { e.stopPropagation(); act(onToggleRead); }}>
            <span className="reader-tool-icon" aria-hidden="true">{article.isRead ? <Check size={20}/> : <ReadStateIcon isRead={false} size={17}/>}</span>
            <span className="reader-tool-label">{article.isRead ? "取消已读" : "标记已读"}</span>
          </button>
          <button className={`reader-tool reader-star-tool ${article.isStarred ? "starred" : ""}`} aria-label={article.isStarred ? "取消收藏" : "收藏文章"} onClick={(e) => { e.stopPropagation(); act(onToggleStar); }}>
            <span className="reader-star-icon" aria-hidden="true"><Star size={17} fill={article.isStarred ? "currentColor" : "none"}/></span>
            <span className="reader-tool-label">{article.isStarred ? "取消收藏" : "收藏文章"}</span>
          </button>
          <button className="reader-tool" aria-label="分享文章" onClick={(e) => { e.stopPropagation(); void share(); }}>
            <span className="reader-tool-icon" aria-hidden="true"><Share2 size={17}/></span>
            <span className="reader-tool-label">分享文章</span>
          </button>
        </div>
      </ToolbarAnchor>
      {originalConfirmation && originalArticleUrl && open && !obscured ? <OriginalArticleDialog
        url={originalArticleUrl}
        title={article.title}
        onOpen={() => onOpenExternal(originalArticleUrl, { preferForeground: true })}
        onClose={() => setOriginalConfirmation(false)}
      /> : null}
    </section>
  );
}

type ArticleLayerInteraction = {
  continuityMarkerRef: RefObject<HTMLDivElement | null>;
  positionMarkerRef: RefObject<HTMLDivElement | null>;
  onInteract: () => void;
  onContentLink: (event: MouseEvent<HTMLDivElement>) => void;
  onOpenOriginal?: () => void;
};

/** Keep a layer mounted by article ID when it takes over the active reader. */
function ReaderArticleLayer({ article, open, toolbarPosition, scrollTop, style, interaction, layerRef, onTurnEnd }: {
  article: Article;
  open: boolean;
  toolbarPosition: ToolbarPosition;
  scrollTop: number;
  style?: CSSProperties;
  interaction?: ArticleLayerInteraction;
  layerRef: RefObject<HTMLDivElement | null>;
  onTurnEnd?: () => void;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const documentRef = useRef<HTMLElement>(null);
  const copyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const active = Boolean(interaction);
  const attachViewport = useCallback((element: HTMLDivElement | null) => {
    viewportRef.current = element;
    layerRef.current = element;
  }, [layerRef]);

  // A new HTML prop object makes React replace its children. Keep it stable across turns and promotion.
  const contentMarkup = useMemo(
    () => ({ __html: sanitizeArticleHtml(article.contentHtml, article.articleUrl) }),
    [article.articleUrl, article.contentHtml],
  );
  const hasOriginal = Boolean(normalizeExternalHttpUrl(article.articleUrl));

  useLayoutEffect(() => {
    const layer = viewportRef.current;
    if (!layer || !onTurnEnd) return;
    const complete = (event: TransitionEvent) => {
      if (event.target === layer && event.propertyName === "transform") flushSync(onTurnEnd);
    };
    layer.addEventListener("transitionend", complete);
    return () => layer.removeEventListener("transitionend", complete);
  }, [onTurnEnd]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const readerDocument = documentRef.current;
    const copy = copyRef.current;
    const content = contentRef.current;
    if (!viewport || !readerDocument || !copy || !content || !open) return;

    // Measure through the article's positioned layout so the turn transform cannot affect the result.
    const measure = () => {
      readerDocument.dataset.longArticle = String(content.offsetTop + content.offsetHeight > viewport.clientHeight + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(copy);
    return () => observer.disconnect();
  }, [open, contentMarkup, toolbarPosition]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!active && viewport) viewport.scrollTop = scrollTop;
  }, [active, scrollTop]);

  useLayoutEffect(() => {
    const content = contentRef.current;
    if (active || !content) return;
    // The visible layers can contain identical feed IDs. Restore the preview's IDs in place on activation.
    const ids = Array.from(content.querySelectorAll("[id]"), element => ({ element, id: element.id }));
    for (const { element } of ids) element.removeAttribute("id");
    return () => {
      for (const { element, id } of ids) {
        if (content.contains(element)) element.id = id;
      }
    };
  }, [active, contentMarkup]);

  return (
    <div ref={attachViewport} className={`reader-article-layer ${active ? "reader-viewport" : "reader-turn-preview"}`}
      inert={!active} aria-hidden={!active ? true : undefined} tabIndex={active ? -1 : undefined}
      style={style} onPointerDownCapture={interaction?.onInteract} onWheel={interaction?.onInteract} onScroll={interaction?.onInteract}
      aria-label={active ? "文章正文，可双击定位或使用方向键翻屏，[ 和 ] 切换文章，回车或左滑打开原文，S 切换收藏" : undefined}>
      <article ref={documentRef} className="reader-document" lang={article.language}>
        <div ref={interaction?.continuityMarkerRef} className="continuity-marker" aria-hidden="true"/>
        <div ref={interaction?.positionMarkerRef} className="position-marker" aria-hidden="true"/>
        <div ref={copyRef} className="reader-copy">
          <ReaderArticleHeader article={article} hasOriginal={hasOriginal} openOriginal={interaction?.onOpenOriginal}/>
          <div ref={contentRef} className="reader-html" onClick={interaction?.onContentLink} dangerouslySetInnerHTML={contentMarkup}/>
          <div className="reader-ending" aria-hidden="true"><span className="reader-ending-logo swipy-brand-icon"><SwipyMark/></span></div>
        </div>
      </article>
    </div>
  );
}

function ReaderArticleHeader({ article, hasOriginal, openOriginal }: { article: Article; hasOriginal: boolean; openOriginal?: () => void }) {
  const { now, timeZone } = useArticleTime();
  const published = formatArticleTime(article.publishedAt, now, timeZone, "reader");
  return <>
    <div className="mb-4 flex items-center gap-2 text-sm font-medium text-muted"><FeedIcon feedId={article.feedId} color={article.feedColor}/><span>{article.feedTitle}</span></div>
    <h1 className="m-0 text-[27px] font-bold leading-[1.15] tracking-[-.035em] text-ink sm:text-[37px]">
      {hasOriginal ? (
        <button
          type="button"
          className="reader-title-link"
          title="在应用内打开原文"
          aria-label={`访问原文：${article.title}`}
          onClick={openOriginal}
        >
          {article.title}
        </button>
      ) : article.title}
    </h1>
    <div className="mt-4 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted">
      <span className="inline-flex items-center gap-1.5"><CalendarDays size={14} strokeWidth={1.8} aria-hidden="true"/><time dateTime={published.dateTime}>{published.label}</time></span>
      {article.author ? <><span aria-hidden="true">·</span><span className="inline-flex items-center gap-1.5"><UserRound size={14} strokeWidth={1.8} aria-hidden="true"/><span>{article.author}</span></span></> : null}
    </div>
  </>;
}

function turnStyle(horizontal: boolean, offset: number, duration: number, gap: number, edge?: "left" | "right"): CSSProperties {
  const percentage = `${offset * 100}%`;
  const distance = gap
    ? `calc(${percentage} ${offset < 0 ? "-" : "+"} ${Math.abs(offset * gap)}px)`
    : `clamp(-28px, ${percentage}, 28px)`;
  const translation = horizontal ? `translate3d(${distance}, 0, 0)` : `translate3d(0, ${distance}, 0)`;
  // Scale only along the seam's travel axis so the top and bottom edges stay fixed.
  const scaleCard = horizontal && edge;
  return {
    transform: scaleCard ? `${translation} scaleX(${1 - Math.abs(offset) * 0.025})` : translation,
    transformOrigin: scaleCard ? `${edge} center` : undefined,
    transition: duration ? `transform ${duration}ms cubic-bezier(.22,.61,.36,1), border-radius ${duration}ms ease-out` : "none",
    pointerEvents: "none",
  };
}

function turnRounding(horizontal: boolean, turn: { progress: number; duration: number; startProgress?: number }): CSSProperties {
  const maxRadius = horizontal ? 22 : 18;
  const progress = turn.startProgress ?? turn.progress;
  const radius = maxRadius * Math.min(1, progress / 0.12);
  return {
    borderRadius: `${radius}px`,
    animation: turn.startProgress === undefined ? undefined : `reader-turn-rounding ${turn.duration}ms ease both`,
    "--reader-turn-radius": `${maxRadius}px`,
  } as CSSProperties;
}

/**
 * Create a clickable title only for HTTP/HTTPS article URLs. Treat FreshRSS data as untrusted:
 * invalid URLs and other schemes leave the title as plain text rather than an unusable link. Rust
 * validates the URL again before opening it.
 *
 * 只为 HTTP/HTTPS 原文地址生成标题入口。
 *
 * FreshRSS 数据仍视为不可信输入；无效地址或其他协议保持普通标题，避免
 * 创建一个看似可点击但最终无法打开的入口。真正打开前 Rust 端还会复核一次。
 */
function normalizeExternalHttpUrl(rawUrl?: string): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const url = new URL(rawUrl);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Sanitize article content, then apply a second stage of URL constraints. DOMPurify handles
 * elements and attributes; inspect images and links separately in the actual DOM so links may use
 * HTTP/HTTPS while content images require HTTPS.
 *
 * 清洗正文并对 URL 做第二阶段约束。
 *
 * DOMPurify 负责元素和属性安全；随后使用真实 DOM 分别检查图片与链接，
 * 从而实现“链接可 HTTP/HTTPS，但正文图片只允许 HTTPS”的差异化策略。
 */
function sanitizeArticleHtml(html: string, articleUrl?: string): string {
  const template = document.createElement("template");
  template.innerHTML = DOMPurify.sanitize(html, SANITIZE_OPTIONS);

  template.content.querySelectorAll("pre").forEach((codeBlock) => {
    codeBlock.tabIndex = 0;
    codeBlock.dataset.readerHorizontalScroll = "";
    codeBlock.setAttribute("aria-label", "代码块，可左右滚动");
  });

  template.content.querySelectorAll("table").forEach((table) => {
    const scrollArea = document.createElement("div");
    scrollArea.className = "reader-table-scroll";
    scrollArea.dataset.readerHorizontalScroll = "";
    scrollArea.tabIndex = 0;
    scrollArea.setAttribute("role", "region");
    scrollArea.setAttribute("aria-label", "表格，可左右滚动");
    table.replaceWith(scrollArea);
    scrollArea.append(table);
  });

  template.content.querySelectorAll("img").forEach((image) => {
    image.loading = "lazy";
    image.referrerPolicy = "no-referrer";
    image.decoding = "async";
  });

  template.content.querySelectorAll<HTMLImageElement>("img[src]").forEach((image) => {
    try {
      const source = new URL(image.getAttribute("src") ?? "", articleUrl);
      if (source.protocol !== "https:") throw new Error("insecure image URL");
      image.src = source.href;
    } catch {
      image.removeAttribute("src");
      image.dataset.imageBlocked = "true";
      image.alt ||= "图片已阻止加载";
    }
  });

  // Some feeds output URLs as plain text; linkify them first, then validate all URLs consistently.
  // 部分 RSS 正文把网址作为普通文本输出；先将其转换为链接，再统一校验地址。
  linkifyPlainTextUrls(template.content);

  template.content.querySelectorAll<HTMLAnchorElement>("a[href]").forEach((anchor) => {
    try {
      // Resolve relative links only against the actual article URL, never accidentally against the
      // local application URL.
      // 相对链接只能以真实文章地址为基准，不能意外解析成本地应用地址。
      const destination = new URL(anchor.getAttribute("href") ?? "", articleUrl);
      if (destination.protocol !== "http:" && destination.protocol !== "https:") {
        throw new Error("unsupported link protocol");
      }
      anchor.href = destination.href;
      anchor.removeAttribute("target");
      anchor.rel = "noopener noreferrer";
    } catch {
      anchor.removeAttribute("href");
    }
  });

  // Follow leading content through feed wrappers, without skipping introductory text or media.
  let opening: ParentNode = template.content;
  while (true) {
    const first = Array.from(opening.childNodes).find((node) =>
      node instanceof Element || (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()),
    );
    if (!(first instanceof Element)) break;
    if (first.matches("h1,h2,h3,h4")) first.setAttribute("data-reader-leading-heading", "");
    if (!first.matches("article,div,header,main,section")) break;
    opening = first;
  }

  // Remove only the final chain's bottom margins, including nested feed wrappers. The ending
  // supplies the same single gap as a normal paragraph, regardless of the last element's tag.
  // 只清理正文末尾这条嵌套链的下外边距，确保与结束 Logo 之间只有一个正常段落间距。
  let tail = template.content.lastElementChild;
  while (tail) {
    tail.setAttribute("data-reader-tail", "");
    tail = tail.lastElementChild;
  }

  return template.innerHTML;
}

/**
 * Convert plain HTTP/HTTPS URLs in article text into clickable links. Preserve existing links and
 * code blocks to avoid nested links or altered examples, and exclude trailing Chinese or English
 * sentence punctuation from the URL.
 *
 * 将正文中的 HTTP/HTTPS 纯文本网址转换为可点击链接。
 *
 * 已存在的链接以及代码块保持原样，避免产生嵌套链接或改变代码示例；URL
 * 末尾属于自然语言的中英文标点也不会被错误地收入链接地址。
 */
function linkifyPlainTextUrls(root: DocumentFragment): void {
  const urlCandidatePattern = /https?:\/\/[^\s<>"']+/i;
  const urlPattern = /https?:\/\/[^\s<>"']+/gi;
  const trailingPunctuationPattern = /[.,!?;:，。！？；：、)）\]】}》〉”’]+$/u;
  const textNodes: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || parent.closest("a, code, pre")) return NodeFilter.FILTER_REJECT;
      return urlCandidatePattern.test(node.textContent ?? "")
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_REJECT;
    },
  });

  // Do not modify the DOM while TreeWalker is traversing it; replacing nodes could skip subsequent
  // text.
  // TreeWalker 遍历期间不直接改 DOM，避免替换节点导致后续文本被跳过。
  while (walker.nextNode()) textNodes.push(walker.currentNode as Text);

  textNodes.forEach((textNode) => {
    const text = textNode.data;
    const replacement = document.createDocumentFragment();
    let cursor = 0;

    for (const match of text.matchAll(urlPattern)) {
      const matchIndex = match.index ?? 0;
      const rawUrl = match[0];
      const linkUrl = rawUrl.replace(trailingPunctuationPattern, "");
      if (!linkUrl) continue;

      replacement.append(text.slice(cursor, matchIndex));
      const anchor = document.createElement("a");
      anchor.href = linkUrl;
      anchor.textContent = linkUrl;
      replacement.append(anchor);

      // Keep stripped sentence-ending punctuation as ordinary article text.
      // 被剥离的句末标点仍作为普通正文保留。
      replacement.append(rawUrl.slice(linkUrl.length));
      cursor = matchIndex + rawUrl.length;
    }

    replacement.append(text.slice(cursor));
    textNode.replaceWith(replacement);
  });
}
