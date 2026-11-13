import { getBottomToolbar } from "@/components/toolbarGeometry";

type ForwardPageResolution =
  | { kind: "anchor"; articleId: string }
  | { kind: "end" }
  | { kind: "unavailable" };

type ArticlePageVisibility = {
  forward: ForwardPageResolution;
  focusedArticleIds: string[];
};

/**
 * Return only visible text lines, excluding text hidden by line-clamp.
 * 只返回实际显示的文字行，排除 line-clamp 隐藏的文字。
 */
function getArticleTextRects(card: HTMLElement): DOMRect[] {
  return Array.from(card.querySelectorAll<HTMLElement>(".article-heading, .article-summary"))
    .flatMap((element) => {
      const bounds = element.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(element);
      return Array.from(range.getClientRects()).filter((rect) => (
        Math.min(rect.bottom, bounds.bottom) - Math.max(rect.top, bounds.top)
          >= Math.max(10, rect.height * 0.5)
      ));
    });
}

/**
 * Read the next anchor and the focused articles from the same text measurements. A bottom toolbar
 * covering the last readable line can make that article the next screen's first one.
 * 共用文字测量确定下一屏锚点和聚焦文章。底部工具栏遮住末篇时，下一屏从该篇开始。
 */
export function measureArticlePage(
  viewport: HTMLElement,
  toolbar: HTMLElement | null,
): ArticlePageVisibility {
  const viewportBounds = viewport.getBoundingClientRect();
  const maskTop = viewport.querySelector(".article-edge-control.previous")?.getBoundingClientRect().bottom;
  const maskBottom = viewport.querySelector(".article-edge-control.next")?.getBoundingClientRect().top;
  const top = maskTop ?? viewportBounds.top;
  const bottom = maskBottom ?? viewportBounds.bottom;
  const focusTop = Math.max(top, viewportBounds.top);
  const focusBottom = Math.min(bottom, viewportBounds.bottom);
  const canResolveForward = toolbar !== null && maskTop !== undefined && maskBottom !== undefined;
  const focusedArticleIds: string[] = [];
  const cards = viewport.querySelectorAll<HTMLElement>("[data-article-id]");
  let lastReadableIndex = -1;
  let lastReadableLines: DOMRect[] = [];

  for (const [index, card] of cards.entries()) {
    const bounds = card.getBoundingClientRect();
    const canLeadNext = canResolveForward && bounds.top < bottom && bounds.bottom > top;
    const canFocus = bounds.top >= focusTop - 1 && bounds.top < focusBottom;
    if (!canLeadNext && !canFocus) continue;

    const lines = getArticleTextRects(card);
    if (canLeadNext && lines.some((line) => hasReadableLine(line, top, bottom))) {
      lastReadableIndex = index;
      lastReadableLines = lines;
    }
    if (canFocus && lines.some((line) => hasReadableLine(line, focusTop, focusBottom))) {
      focusedArticleIds.push(card.dataset.articleId!);
    }
  }

  if (lastReadableIndex < 0) return { forward: { kind: "unavailable" }, focusedArticleIds };

  const bottomToolbar = getBottomToolbar(toolbar);
  const toolbarIsPassive = bottomToolbar?.classList.contains("dimmed") && !bottomToolbar.matches(":hover, :focus-within");
  let nextIndex = lastReadableIndex + 1;
  if (bottomToolbar && !toolbarIsPassive) {
    const bounds = bottomToolbar.getBoundingClientRect();
    // Ignore the rounded ends of the capsule when checking whether it obscures the text.
    const overlapsText = lastReadableLines.some((line) => {
      const overlapWidth = Math.min(line.right, bounds.right - 8) - Math.max(line.left, bounds.left + 8);
      return overlapWidth >= 12 && hasReadableLine(line, bounds.top, bounds.bottom);
    });
    if (overlapsText) nextIndex = lastReadableIndex;
  }
  const articleId = cards[nextIndex]?.dataset.articleId;
  return { forward: articleId ? { kind: "anchor", articleId } : { kind: "end" }, focusedArticleIds };
}

function hasReadableLine(line: DOMRect, top: number, bottom: number): boolean {
  return Math.min(line.bottom, bottom) - Math.max(line.top, top) >= Math.max(10, line.height * 0.5);
}
