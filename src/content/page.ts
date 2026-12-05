import { pickMainScroller, type Rect, type ScrollRange } from '../shared/geometry';

/**
 * A snapshot of the scroll geometry of the top-level document, or of an
 * element that scrolls (then in the element's content coordinates), in CSS
 * pixels.
 */
export interface PageMetrics {
  /** Viewport size excluding scrollbars. */
  clientWidth: number;
  clientHeight: number;
  scrollX: number;
  scrollY: number;
  /** The whole scrollable page, in page coordinates (`clientX + scrollX`). */
  bounds: Rect;
  range: ScrollRange;
}

function scrollingBox(doc: Document): Element {
  const body = doc.body as HTMLElement | null;
  return doc.compatMode === 'BackCompat' && body ? body : doc.documentElement;
}

export function measurePage(win: Window = window): PageMetrics {
  const doc = win.document;
  const box = scrollingBox(doc);
  const clientWidth = box.clientWidth || win.innerWidth;
  const clientHeight = box.clientHeight || win.innerHeight;
  const root = doc.scrollingElement ?? doc.documentElement;
  return metrics(
    { width: clientWidth, height: clientHeight },
    { width: root.scrollWidth, height: root.scrollHeight },
    { x: win.scrollX, y: win.scrollY },
    win.getComputedStyle(doc.documentElement).direction === 'rtl',
  );
}

/** Like measurePage, for an element that scrolls, in its content coordinates. */
export function measureScroller(element: HTMLElement): PageMetrics {
  return metrics(
    { width: element.clientWidth, height: element.clientHeight },
    { width: element.scrollWidth, height: element.scrollHeight },
    { x: element.scrollLeft, y: element.scrollTop },
    getComputedStyle(element).direction === 'rtl',
  );
}

function metrics(
  client: { width: number; height: number },
  scroll: { width: number; height: number },
  position: { x: number; y: number },
  rtl: boolean,
): PageMetrics {
  const { width: clientWidth, height: clientHeight } = client;
  const scrollWidth = Math.max(scroll.width, clientWidth);
  const scrollHeight = Math.max(scroll.height, clientHeight);
  // Right to left, Chromium uses negative horizontal offsets: scrollX runs
  // from -(scrollWidth - clientWidth) up to 0.
  const minX = rtl ? clientWidth - scrollWidth : 0;

  return {
    clientWidth,
    clientHeight,
    scrollX: position.x,
    scrollY: position.y,
    bounds: { left: minX, top: 0, right: minX + scrollWidth, bottom: scrollHeight },
    range: {
      minX,
      minY: 0,
      maxX: minX + scrollWidth - clientWidth,
      maxY: scrollHeight - clientHeight,
    },
  };
}

/**
 * The box an element's content scrolls in (inside its borders and
 * scrollbars), in viewport coordinates.
 */
export function scrollportRect(element: Element): Rect {
  const box = element.getBoundingClientRect();
  const left = box.left + element.clientLeft;
  const top = box.top + element.clientTop;
  return { left, top, right: left + element.clientWidth, bottom: top + element.clientHeight };
}

/**
 * The element that scrolls in place of the page, as in apps like Gmail or
 * Slack, or null. Only looked for when the document itself doesn't scroll.
 * See docs/design-notes.md, "Capturing pixels".
 */
export function findMainScroller(): HTMLElement | null {
  const page = measurePage();
  // Allow for a rounding error.
  if (page.range.maxY - page.range.minY > 1) return null;
  const candidates = Array.from(document.querySelectorAll('*')).filter(
    (element): element is HTMLElement =>
      element instanceof HTMLElement &&
      element.scrollHeight > element.clientHeight + 1 &&
      ['auto', 'scroll'].includes(getComputedStyle(element).overflowY),
  );
  const viewport = { left: 0, top: 0, right: page.clientWidth, bottom: page.clientHeight };
  const index = pickMainScroller(candidates.map(scrollportRect), viewport);
  return candidates[index] ?? null;
}

/** The visible viewport in page coordinates. */
export function viewportRect(metrics: PageMetrics): Rect {
  return {
    left: metrics.scrollX,
    top: metrics.scrollY,
    right: metrics.scrollX + metrics.clientWidth,
    bottom: metrics.scrollY + metrics.clientHeight,
  };
}

export function nextFrame(win: Window = window): Promise<void> {
  return new Promise((resolve) => {
    win.requestAnimationFrame(() => {
      resolve();
    });
  });
}

/** Wait until the browser has painted the current DOM state. */
export async function afterPaint(win: Window = window): Promise<void> {
  await nextFrame(win);
  await nextFrame(win);
}
