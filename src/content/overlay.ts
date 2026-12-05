/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 *
 * The interaction model (states, drag threshold, mover handles, keyboard
 * moves, button placement) follows Firefox's
 * browser/components/screenshots/ScreenshotsOverlayChild.sys.mjs.
 *
 * States:
 *  crosshairs    Hover highlights an element. Arrow keys walk the element tree,
 *                or move the pointer (the arrowKeys setting).
 *  draggingReady Pointer is down but has not moved far enough to drag.
 *  dragging      The user is drawing a region.
 *  selected      A region is selected; it can be moved, resized, copied or saved.
 *  resizing      A mover handle (or the whole region) is being dragged.
 *  capturing     We are taking pixels; the overlay is invisible.
 *  preview       The result of "Save visible" / "Save full page" is shown.
 */

import { buildFilename } from '../shared/filename';
import {
  anchoredRect,
  anchorOf,
  clamp,
  clampRect,
  height,
  intersect,
  isEmpty,
  sameRect,
  shiftInto,
  translate,
  width,
  type EdgeAnchor,
  type Point,
  type Rect,
} from '../shared/geometry';
import { localize, type MessageKey } from '../shared/i18n';
import type { Settings } from '../shared/settings';
import { captureRegion, type CaptureResult } from './capture';
import { buildElement, place } from './dom';
import {
  deepElementFromPoint,
  describeElement,
  detectLimitsForViewport,
  pickElement,
  topLevelRect,
  visibleChild,
  visibleParent,
  visibleSibling,
} from './element-picker';
import { HOST_TAG, styleHost } from './host';
import { cursor as cursorIcon, face, icon, type Face, type IconName } from './icons';
import {
  captureFinished,
  captureViewport,
  ClipboardUnavailableError,
  copyPng,
  download,
} from './output';
import css from './overlay.css';
import {
  afterPaint,
  findMainScroller,
  measurePage,
  measureScroller,
  viewportRect,
  type PageMetrics,
} from './page';
import { hideToast, showToast } from './toast';

type State =
  'crosshairs' | 'draggingReady' | 'dragging' | 'selected' | 'resizing' | 'capturing' | 'preview';

/** Minimum diagonal drag distance before a click becomes a drag (Firefox: 40). */
const DRAG_THRESHOLD = 40;
/** Where the save panel starts: Firefox's top-right corner. */
const DEFAULT_PANEL_ANCHOR: EdgeAnchor = { horizontal: 'right', x: 12, vertical: 'top', y: 12 };

interface PanelDrag {
  pointerId: number;
  start: Point;
  /** The panel's rect when the press began. */
  origin: Rect;
  moved: boolean;
}
/** Auto-scroll when dragging within this many pixels of the viewport edge. */
const SCROLL_BY_EDGE = 20;

/** Which selection coordinates each mover handle controls. */
const MOVER_EDGES = {
  topLeft: ['x1', 'y1'],
  top: ['y1'],
  topRight: ['x2', 'y1'],
  right: ['x2'],
  bottomRight: ['x2', 'y2'],
  bottom: ['y2'],
  bottomLeft: ['x1', 'y2'],
  left: ['x1'],
} as const satisfies Record<string, readonly (keyof Corners)[]>;
type Mover = keyof typeof MOVER_EDGES;
const MOVERS = Object.keys(MOVER_EDGES) as Mover[];
const CORNERS: ReadonlySet<string> = new Set(['topLeft', 'topRight', 'bottomRight', 'bottomLeft']);
/** States in which the pointer matters, so a keyboard-moved one is drawn. */
const POINTER_STATES: ReadonlySet<State> = new Set(['crosshairs', 'draggingReady', 'dragging']);

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const ACCEL = IS_MAC ? 'Cmd+' : 'Ctrl+';

/** How long notices stay up, in milliseconds. */
const SHORT_NOTICE_MS = 2500;
const LONG_NOTICE_MS = 6000;

let sheet: CSSStyleSheet | null = null;

interface Elements {
  root: HTMLDivElement;
  preview: HTMLDivElement;
  face: Face;
  panel: HTMLDivElement;
  hover: HTMLDivElement;
  hoverLabel: HTMLDivElement;
  cursor: HTMLDivElement;
  selection: HTMLDivElement;
  bgTop: HTMLDivElement;
  bgBottom: HTMLDivElement;
  bgLeft: HTMLDivElement;
  bgRight: HTMLDivElement;
  highlight: HTMLDivElement;
  size: HTMLSpanElement;
  buttons: HTMLDivElement;
  copy: HTMLButtonElement;
  download: HTMLButtonElement;
  dialog: HTMLDivElement;
  dialogCopy: HTMLButtonElement;
  dialogDownload: HTMLButtonElement;
  previewCanvas: HTMLCanvasElement;
}

/** Selection corners in page coordinates. They may be unsorted while dragging. */
interface Corners {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

function cornersOf(rect: Rect): Corners {
  return { x1: rect.left, y1: rect.top, x2: rect.right, y2: rect.bottom };
}

interface ButtonOptions {
  icon?: IconName;
  primary?: boolean;
  ghost?: boolean;
  title?: string;
  aria?: string;
}

function button(id: string, label: MessageKey | null, options: ButtonOptions = {}) {
  const classes = [options.primary && 'primary', options.ghost && 'ghost', !label && 'icon'];
  const created = buildElement('button', {
    id,
    type: 'button',
    class: classes.filter(Boolean).join(' '),
    title: options.title,
    'aria-label': options.aria,
  });
  if (options.icon) created.append(icon(options.icon));
  if (label) created.append(buildElement('span', {}, localize(label)));
  return created;
}

export class Overlay {
  readonly host: HTMLElement;
  #shadow: ShadowRoot;
  #ui: Elements;
  #state: State = 'crosshairs';
  #metrics: PageMetrics;
  #listeners = new AbortController();
  #destroyed = false;

  // Hover and element navigation
  #hoverElement: Element | null = null;
  #hoverByKeyboard = false;
  /** The element the highlight was last drawn around, and where, while it is shown. */
  #drawnHover: { target: Element; rect: Rect } | null = null;
  #navigationStack: Element[] = [];
  /** Where the pointer is, in client coordinates. Moved by the mouse or the arrow keys. */
  #pointer: Point | null = null;
  /** The last position the mouse reported. */
  #mousePointer: Point | null = null;
  /** What the mouse is over, or null once it leaves the page. */
  #mouseTarget: Element | null = null;
  /** The pointer was last moved with the arrow keys, so we draw it ourselves. */
  #keyboardPointer = false;
  #probeQueued = false;

  // Save panel
  #panelAnchor: EdgeAnchor = DEFAULT_PANEL_ANCHOR;
  #panelDrag: PanelDrag | null = null;
  /** The last press was on the panel's bar, so a double click there resets it. */
  #pressedPanelBar = false;

  // Selection
  #selection: Corners = { x1: 0, y1: 0, x2: 0, y2: 0 };
  #selectedElement: Element | null = null;
  #mover: Mover | 'highlight' | null = null;
  #lastPagePoint: Point = { x: 0, y: 0 };

  // Preview
  #previewResult: CaptureResult | null = null;

  readonly #settings: Settings;
  readonly #onClose: () => void;
  /** Firefox focuses the action the user picked last time. */
  readonly #lastSaveMethod: SaveMethod;

  constructor(settings: Settings, onClose: () => void, remembered: Partial<Remembered> = {}) {
    this.#settings = settings;
    this.#onClose = onClose;
    this.#lastSaveMethod = remembered.lastSaveMethod ?? 'download';
    if (settings.movablePanel && remembered.panelAnchor) {
      this.#panelAnchor = remembered.panelAnchor;
    }
    this.host = document.createElement(HOST_TAG);
    styleHost(this.host, { interactive: true });
    this.#shadow = this.host.attachShadow({ mode: 'closed' });
    if (!sheet) {
      sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
    }
    this.#shadow.adoptedStyleSheets = [sheet];
    this.#ui = this.#build();
    this.#shadow.append(this.#ui.root);
    this.#metrics = measurePage();
  }

  get state(): State {
    return this.#state;
  }

  /** Read-only snapshot for tests and debugging (isolated world only). */
  snapshot() {
    const hoverRect = this.#hoverElement ? topLevelRect(this.#hoverElement) : null;
    const labelBox = this.#ui.hoverLabel.getBoundingClientRect();
    return {
      state: this.#state,
      hover: this.#hoverElement
        ? { label: describeElement(this.#hoverElement), rect: hoverRect }
        : null,
      labelShown: labelBox.width > 1 && labelBox.height > 1,
      zenBrowserStyle: this.#ui.root.classList.contains('zen-browser-style'),
      hoverBox: this.#ui.hover.hidden ? null : topLevelRect(this.#ui.hover),
      keyboardPointer: this.#keyboardPointerShown() ? this.#pointer : null,
      drawnCursor: this.#ui.cursor.hidden ? null : this.#cursorPoint(),
      panel: this.#ui.panel.hidden ? null : topLevelRect(this.#ui.panel),
      buttons: this.#ui.buttons.hidden ? null : topLevelRect(this.#ui.buttons),
      selection: this.#state === 'crosshairs' ? null : this.#selectionRect(),
      selectedElement: this.#selectedElement ? describeElement(this.#selectedElement) : null,
    };
  }

  mount() {
    document.documentElement.append(this.host);
    try {
      this.host.showPopover();
    } catch {
      // Fall back to the z-index set in styleHost.
    }
    this.#listen();
    this.#setState('crosshairs');
    this.#ui.root.focus({ preventScroll: true });
  }

  destroy() {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#listeners.abort();
    this.host.remove();
    this.#onClose();
  }

  // ---------------------------------------------------------------------------
  // DOM

  #build(): Elements {
    const theFace = face();
    const preview = buildElement(
      'div',
      { id: 'preview' },
      buildElement('div', { id: 'face' }, theFace.root),
      buildElement('div', { id: 'instructions' }, localize('instructions')),
      buildElement(
        'div',
        { id: 'nav-hint' },
        localize(this.#settings.arrowKeys === 'pointer' ? 'navHintPointer' : 'navHint'),
      ),
      button('preview-cancel', 'cancel', { ghost: true, title: localize('cancelTitle') }),
    );

    // When it can be moved, the panel has a bar on top to drag it by, like a
    // window's title bar. The bar is for the mouse only.
    const panel = buildElement(
      'div',
      { id: 'panel' },
      this.#settings.movablePanel &&
        buildElement(
          'div',
          { id: 'panel-bar', title: localize('movePanelTitle'), 'aria-hidden': 'true' },
          buildElement('div', { class: 'bar-track' }, buildElement('div', { class: 'grip' })),
        ),
      buildElement(
        'div',
        { id: 'panel-buttons' },
        button('save-visible', 'saveVisible', { icon: 'saveVisible' }),
        button('save-fullpage', 'saveFullPage', { icon: 'saveFullpage', primary: true }),
      ),
    );

    const hover = buildElement('div', { id: 'hover', hidden: true });
    // With the label turned off it stays in the DOM, visually hidden, so
    // screen readers still announce the element.
    const hoverLabel = buildElement('div', {
      id: 'hover-label',
      class: this.#settings.showElementLabel ? undefined : 'visually-hidden',
      hidden: true,
      'aria-live': 'polite',
    });
    // Firefox moves the real pointer with the arrow keys. We can't, so we
    // hide it and draw a crosshair where the keys put it.
    const cursor = buildElement('div', { id: 'cursor', hidden: true }, cursorIcon());

    const size = buildElement('span', { id: 'size' });
    const movers = MOVERS.map((mover) => {
      const isCorner = CORNERS.has(mover);
      return buildElement(
        'div',
        {
          id: `mover-${mover}`,
          class: isCorner ? 'mover-target' : 'mover-target edge',
          tabindex: isCorner ? 0 : undefined,
          role: isCorner ? 'button' : undefined,
          'aria-label': isCorner ? localize('resizeHandleLabel') : undefined,
        },
        buildElement('div', { class: 'mover' }),
      );
    });
    const highlight = buildElement(
      'div',
      { id: 'highlight', tabindex: 0, role: 'group', 'aria-label': localize('selectionLabel') },
      ...movers,
      buildElement('div', { id: 'size-wrap' }, size),
    );
    const bgTop = buildElement('div', { class: 'bg' });
    const bgBottom = buildElement('div', { class: 'bg' });
    const bgLeft = buildElement('div', { class: 'bg' });
    const bgRight = buildElement('div', { class: 'bg' });
    const selection = buildElement(
      'div',
      { id: 'selection', hidden: true },
      bgTop,
      bgBottom,
      bgLeft,
      bgRight,
      highlight,
    );

    const copyTitle = localize('copyTitle', `${ACCEL}C`);
    const downloadTitle = localize('downloadTitle', `${ACCEL}S`);
    const cancelTitle = localize('cancelTitle');
    const copyButton = button('copy', 'copy', { icon: 'copy', title: copyTitle });
    const downloadButton = button('download', 'download', {
      icon: 'download',
      primary: true,
      title: downloadTitle,
    });
    const buttons = buildElement(
      'div',
      { id: 'buttons', hidden: true },
      button('cancel', null, { icon: 'close', title: cancelTitle, aria: localize('cancel') }),
      copyButton,
      downloadButton,
    );

    const dialogCopy = button('dialog-copy', 'copy', { icon: 'copy', title: copyTitle });
    const dialogDownload = button('dialog-download', 'download', {
      icon: 'download',
      primary: true,
      title: downloadTitle,
    });
    const previewCanvas = buildElement('canvas', { id: 'preview-canvas' });
    const dialog = buildElement(
      'div',
      {
        id: 'dialog',
        hidden: true,
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': localize('dialogLabel'),
      },
      buildElement(
        'div',
        { id: 'dialog-bar' },
        button('dialog-retry', null, {
          icon: 'retry',
          title: localize('retryTitle'),
          aria: localize('retry'),
        }),
        button('dialog-cancel', null, {
          icon: 'close',
          title: cancelTitle,
          aria: localize('cancel'),
        }),
        dialogCopy,
        dialogDownload,
      ),
      buildElement('div', { id: 'dialog-body' }, previewCanvas),
    );

    const root = buildElement(
      'div',
      { id: 'root', tabindex: -1 },
      preview,
      hover,
      hoverLabel,
      // Above the highlight and its label, which may lie under it.
      panel,
      selection,
      cursor,
      buttons,
      dialog,
    );

    return {
      root,
      preview,
      face: theFace,
      panel,
      hover,
      hoverLabel,
      cursor,
      selection,
      bgTop,
      bgBottom,
      bgLeft,
      bgRight,
      highlight,
      size,
      buttons,
      copy: copyButton,
      download: downloadButton,
      dialog,
      dialogCopy,
      dialogDownload,
      previewCanvas,
    };
  }

  // ---------------------------------------------------------------------------
  // Events

  #listen() {
    const signal = this.#listeners.signal;
    const root = this.#ui.root;
    const on = <Type extends keyof HTMLElementEventMap>(
      type: Type,
      handler: (event: HTMLElementEventMap[Type]) => void,
    ) => {
      root.addEventListener(type, handler, { signal });
    };
    on('pointerdown', (event) => {
      this.#onPointerDown(event);
    });
    on('pointerover', (event) => {
      this.#onPointerOver(event);
    });
    on('pointerout', (event) => {
      this.#onPointerOut(event);
    });
    on('pointermove', (event) => {
      this.#onPointerMove(event);
    });
    on('pointerup', (event) => {
      this.#onPointerUp(event);
    });
    on('pointercancel', (event) => {
      this.#onPointerUp(event);
    });
    on('click', (event) => {
      this.#onClick(event);
    });
    on('dblclick', () => {
      if (this.#pressedPanelBar) this.#resetPanel();
    });

    // Keep page handlers from seeing interaction with the overlay.
    const swallowed = [
      'pointerdown',
      'pointermove',
      'pointerup',
      'pointercancel',
      'pointerover',
      'pointerout',
      'click',
      'dblclick',
      'auxclick',
      'mousedown',
      'mousemove',
      'mouseup',
      'mouseover',
      'mouseout',
      'contextmenu',
      'touchstart',
      'touchmove',
      'touchend',
      'wheel',
    ];
    for (const type of swallowed) {
      root.addEventListener(
        type,
        (event) => {
          event.stopPropagation();
        },
        { signal, passive: true },
      );
    }

    // Keys are handled at the very start of dispatch so the page cannot
    // swallow Escape, and page shortcuts do not fire while we are open.
    window.addEventListener(
      'keydown',
      (event) => {
        this.#onKeyDown(event);
      },
      { capture: true, signal },
    );
    for (const type of ['keyup', 'keypress']) {
      window.addEventListener(
        type,
        (event) => {
          event.stopImmediatePropagation();
        },
        { capture: true, signal },
      );
    }
    window.addEventListener(
      'scroll',
      () => {
        this.#onScroll();
      },
      { passive: true, signal },
    );
    window.addEventListener(
      'resize',
      () => {
        this.#onResize();
      },
      { passive: true, signal },
    );
    window.addEventListener(
      'pagehide',
      () => {
        this.destroy();
      },
      { signal },
    );
  }

  #pagePoint(client: Point): Point {
    const bounds = this.#metrics.bounds;
    return {
      x: clamp(client.x + window.scrollX, bounds.left, bounds.right),
      y: clamp(client.y + window.scrollY, bounds.top, bounds.bottom),
    };
  }

  /**
   * Follow the mouse and return the pointer position. Events that repeat the
   * mouse's last position leave a pointer moved with the arrow keys alone, so
   * a click without moving the mouse acts where the keys put the pointer.
   */
  #trackPointer(event: PointerEvent): Point {
    this.#mouseTarget = event.target instanceof Element ? event.target : null;
    const mouse = this.#mousePointer;
    if (!this.#pointer || mouse?.x !== event.clientX || mouse.y !== event.clientY) {
      this.#mousePointer = { x: event.clientX, y: event.clientY };
      this.#pointer = this.#mousePointer;
      this.#setKeyboardPointer(false);
    }
    return this.#pointer;
  }

  #isUiControl(target: EventTarget | null): boolean {
    return target instanceof Element && !!target.closest('button, #panel, #buttons, #dialog');
  }

  #onPointerDown(event: PointerEvent) {
    const point = this.#trackPointer(event);
    if (event.button !== 0) {
      this.#pressedPanelBar = false;
      this.#cancelPointerGesture();
      return;
    }
    this.#pressedPanelBar = this.#startPanelDrag(event, point);
    if (this.#pressedPanelBar) return;
    if (this.#isUiControl(event.target)) return;
    const pagePoint = this.#pagePoint(point);

    if (this.#state === 'crosshairs') {
      // A click can come before any pointermove (e.g. right after the
      // shortcut). Keep a highlight the user chose with the keyboard.
      if (!this.#hoverByKeyboard) this.#probe(point.x, point.y);
      this.#selection = { x1: pagePoint.x, y1: pagePoint.y, x2: pagePoint.x, y2: pagePoint.y };
      this.#ui.root.setPointerCapture(event.pointerId);
      this.#setState('draggingReady');
    } else if (this.#state === 'selected') {
      const target = event.target as Element;
      const grabbed = target.closest('.mover-target, #highlight');
      if (!grabbed) {
        this.#setState('crosshairs');
        return;
      }
      this.#mover = grabbed.id === 'highlight' ? 'highlight' : (grabbed.id.slice(6) as Mover);
      this.#normalizeSelection();
      this.#lastPagePoint = pagePoint;
      this.#ui.root.setPointerCapture(event.pointerId);
      this.#setState('resizing');
    }
  }

  /**
   * Chrome fires pointerover when the overlay appears under a mouse that
   * isn't moving. Until the mouse moves, that is the only way to learn where
   * it is, so the pointer starts there instead of in the middle.
   */
  #onPointerOver(event: PointerEvent) {
    if (!this.#pointer) {
      this.#onPointerMove(event);
    } else {
      // Chrome also fires it when what is under a still mouse changes.
      this.#mouseTarget = event.target instanceof Element ? event.target : null;
      this.#drawCursor();
    }
  }

  #onPointerOut(event: PointerEvent) {
    // No related target: the mouse left the page.
    if (event.relatedTarget) return;
    this.#mouseTarget = null;
    this.#drawCursor();
  }

  #onPointerMove(event: PointerEvent) {
    const state = this.#state;
    const before = this.#pointer;
    const point = this.#trackPointer(event);
    // The button was released somewhere we didn't hear about.
    if (this.#panelDrag && (event.buttons & 1) === 0) {
      this.#endPanelDrag(this.#panelDrag, this.#panelDrag.pointerId);
    }
    if (this.#panelDrag) {
      this.#dragPanel(this.#panelDrag, point);
    } else if (state === 'crosshairs') {
      if (point === before) return;
      this.#drawEyes(point.x, point.y);
      this.#queueProbe();
    } else if (state === 'draggingReady') {
      const pagePoint = this.#pagePoint(point);
      this.#selection.x2 = pagePoint.x;
      this.#selection.y2 = pagePoint.y;
      const distance = Math.hypot(
        this.#selection.x2 - this.#selection.x1,
        this.#selection.y2 - this.#selection.y1,
      );
      if (distance > DRAG_THRESHOLD) this.#setState('dragging');
    } else if (state === 'dragging') {
      this.#dragTo(point);
    } else if (state === 'resizing') {
      this.#scrollIfByEdge(point.x, point.y);
      this.#resizeTo(this.#pagePoint(point));
      this.#drawSelection();
    }
  }

  #onPointerUp(event: PointerEvent) {
    if (this.#panelDrag) {
      this.#endPanelDrag(this.#panelDrag, event.pointerId);
      return;
    }
    if (this.#ui.root.hasPointerCapture(event.pointerId)) {
      this.#ui.root.releasePointerCapture(event.pointerId);
    }
    const point = this.#trackPointer(event);
    const state = this.#state;
    if (state === 'draggingReady') {
      if (this.#hoverElement) this.#selectElement(this.#hoverElement);
      else this.#setState('crosshairs');
    } else if (state === 'dragging') {
      const pagePoint = this.#pagePoint(point);
      this.#selection.x2 = pagePoint.x;
      this.#selection.y2 = pagePoint.y;
      this.#selectedElement = null;
      this.#setState('selected');
    } else if (state === 'resizing') {
      this.#resizeTo(this.#pagePoint(point));
      this.#setState('selected', { keepFocus: true });
    }
  }

  /** A non-primary button press aborts the current gesture, as in Firefox. */
  #cancelPointerGesture() {
    if (this.#state === 'draggingReady') this.#setState('crosshairs');
    else if (this.#state === 'dragging' || this.#state === 'resizing') this.#setState('selected');
  }

  #onClick(event: MouseEvent) {
    const clicked = event.target instanceof Element ? event.target.closest('button') : null;
    const actions: Record<string, () => void> = {
      'preview-cancel': () => {
        this.destroy();
      },
      'dialog-cancel': () => {
        this.destroy();
      },
      cancel: () => {
        this.#setState('crosshairs');
      },
      'save-visible': () => void this.#captureForPreview('visible'),
      'save-fullpage': () => void this.#captureForPreview('fullpage'),
      copy: () => {
        this.#copySelection();
      },
      download: () => void this.#downloadSelection(),
      'dialog-retry': () => {
        this.#previewResult = null;
        this.#setState('crosshairs');
      },
      'dialog-copy': () => {
        this.#copyPreview();
      },
      'dialog-download': () => void this.#downloadPreview(),
    };
    if (clicked) actions[clicked.id]?.();
  }

  #onKeyDown(event: KeyboardEvent) {
    // Everything stops here; only keys we act on lose their default action.
    event.stopImmediatePropagation();
    if (this.#handleKey(event)) event.preventDefault();
  }

  /** Returns true when the key was consumed. */
  #handleKey(event: KeyboardEvent): boolean {
    const key = event.key;
    if (key === 'Escape') {
      this.#onEscape();
      return true;
    }
    if (key === 'Tab') return this.#trapFocus(event.shiftKey);

    const accel = IS_MAC ? event.metaKey : event.ctrlKey;
    const shortcut = accel ? key.toLowerCase() : '';
    const state = this.#state;
    if (state === 'crosshairs') return this.#handleCrosshairsKey(event);
    if (state === 'dragging' && this.#settings.arrowKeys === 'pointer') {
      return this.#handleDraggingKey(event);
    }
    if (state === 'selected' || state === 'resizing') {
      if (key.startsWith('Arrow')) return this.#keyboardResize(event, this.#shadow.activeElement);
      if (shortcut === 'c') this.#copySelection();
      if (shortcut === 's') void this.#downloadSelection();
      return shortcut === 'c' || shortcut === 's';
    }
    if (state === 'preview') {
      if (shortcut === 'c') this.#copyPreview();
      if (shortcut === 's') void this.#downloadPreview();
      return shortcut === 'c' || shortcut === 's';
    }
    // While capturing, every key is swallowed.
    return state === 'capturing';
  }

  #onEscape() {
    if (this.#state === 'crosshairs' || this.#state === 'preview') this.destroy();
    else if (this.#state !== 'capturing') this.#setState('crosshairs');
  }

  #handleCrosshairsKey(event: KeyboardEvent): boolean {
    const key = event.key;
    const pointerMode = this.#settings.arrowKeys === 'pointer';
    if (key.startsWith('Arrow')) {
      if (pointerMode) this.#movePointer(event);
      else this.#navigate(key);
      return true;
    }
    const onButton = this.#shadow.activeElement instanceof HTMLButtonElement;
    if (onButton) return false;
    if (key === ' ' && pointerMode) {
      // Firefox: Space starts drawing a region from the pointer.
      const start = this.#pagePoint(this.#pointerOrCenter());
      this.#selection = { x1: start.x, y1: start.y, x2: start.x, y2: start.y };
      this.#setState('dragging');
      return true;
    }
    if (key === 'Enter' || key === ' ') {
      if (this.#hoverElement) this.#selectElement(this.#hoverElement);
      return true;
    }
    return false;
  }

  /** Pointer mode, while drawing a region: arrows move its corner, Enter or Space ends it. */
  #handleDraggingKey(event: KeyboardEvent): boolean {
    const key = event.key;
    if (key.startsWith('Arrow')) {
      this.#movePointer(event);
      return true;
    }
    if (key === 'Enter' || key === ' ') {
      // A held Space that started the region must not end it straight away.
      if (event.repeat) return true;
      this.#selectedElement = null;
      this.#setState('selected');
      return true;
    }
    return false;
  }

  #onScroll() {
    this.#metrics = measurePage();
    const state = this.#state;
    if (state === 'crosshairs') {
      if (this.#hoverByKeyboard || !this.#pointer) this.#drawHover();
      else this.#queueProbe();
    } else if (state === 'dragging' || state === 'selected' || state === 'resizing') {
      this.#drawSelection();
      if (state === 'selected') this.#drawButtons();
    }
  }

  #onResize() {
    this.#metrics = measurePage();
    if (this.#state === 'crosshairs') {
      this.#setHover(null);
      this.#placePanel();
    } else if (this.#state === 'selected') {
      this.#selection = cornersOf(shiftInto(this.#selectionRect(), this.#metrics.bounds));
      this.#drawSelection();
      this.#drawButtons();
    } else if (this.#state === 'preview' && this.#previewResult) {
      this.#drawPreview(this.#previewResult.canvas);
    }
  }

  // ---------------------------------------------------------------------------
  // State

  #setState(next: State, opts: { keepFocus?: boolean } = {}) {
    const previous = this.#state;
    this.#state = next;
    const ui = this.#ui;
    ui.root.className = next === 'capturing' ? 'capturing' : next === 'resizing' ? 'dragging' : '';
    ui.root.classList.toggle('own-cursor', this.#settings.ownCursor);
    ui.root.classList.toggle('zen-browser-style', this.#settings.zenBrowserStyle);

    // The mouse takes over again once the pointer stops mattering.
    if (!POINTER_STATES.has(next) && this.#keyboardPointer) {
      this.#keyboardPointer = false;
      this.#pointer = this.#mousePointer;
    }
    this.#drawCursor();

    const crosshairs = next === 'crosshairs';
    const selecting = next === 'dragging' || next === 'selected' || next === 'resizing';
    ui.preview.hidden = !crosshairs;
    ui.panel.hidden = !crosshairs;
    this.#placePanel();
    ui.hover.hidden = !crosshairs || !this.#hoverElement;
    ui.hoverLabel.hidden = ui.hover.hidden;
    ui.selection.hidden = !selecting && !(next === 'capturing' && previous !== 'crosshairs');
    ui.buttons.hidden = next !== 'selected';
    ui.dialog.hidden = next !== 'preview';

    if (crosshairs) {
      this.#selectedElement = null;
      if (previous !== 'crosshairs') {
        this.#setHover(null);
        ui.root.focus({ preventScroll: true });
      }
    } else if (next === 'dragging') {
      this.#drawSelection();
    } else if (next === 'selected') {
      this.#normalizeSelection();
      this.#drawSelection();
      this.#drawButtons();
      if (!opts.keepFocus) {
        const target = this.#lastSaveMethod === 'copy' ? ui.copy : ui.download;
        target.focus({ preventScroll: true, focusVisible: true });
      }
    } else if (next === 'preview') {
      const target = this.#lastSaveMethod === 'copy' ? ui.dialogCopy : ui.dialogDownload;
      target.focus({ preventScroll: true });
    }
  }

  // ---------------------------------------------------------------------------
  // Hover and element-tree navigation

  #queueProbe() {
    if (this.#probeQueued) return;
    this.#probeQueued = true;
    requestAnimationFrame(() => {
      this.#probeQueued = false;
      if (this.#state === 'crosshairs' && this.#pointer && !this.#destroyed) {
        this.#probe(this.#pointer.x, this.#pointer.y);
      }
    });
  }

  /** Find the element under a client point, looking "through" the overlay like Firefox does. */
  #probe(clientX: number, clientY: number) {
    const root = this.#ui.root;
    // The host must be transparent to hit testing too, not just its contents.
    this.host.style.setProperty('pointer-events', 'none', 'important');
    root.classList.add('probing');
    let hit: Element | null;
    try {
      hit = deepElementFromPoint(document, clientX, clientY, this.host);
    } finally {
      root.classList.remove('probing');
      this.host.style.setProperty('pointer-events', 'auto', 'important');
    }
    const limits = detectLimitsForViewport(this.#metrics.clientWidth, this.#metrics.clientHeight);
    const picked = hit ? pickElement(hit, this.#settings.elementDetection, limits) : null;
    this.#navigationStack = [];
    this.#hoverByKeyboard = false;
    this.#setHover(picked);
  }

  #setHover(target: Element | null) {
    this.#hoverElement = target;
    this.#drawHover();
  }

  #navigate(key: string) {
    const current = this.#hoverElement;
    if (!current) {
      // Start from the element under the pointer, or the middle of the viewport.
      this.#probe(
        this.#pointer?.x ?? this.#metrics.clientWidth / 2,
        this.#pointer?.y ?? this.#metrics.clientHeight / 2,
      );
      return;
    }
    const moves: Record<string, () => Element | null> = {
      ArrowUp: () => {
        const parent = visibleParent(current);
        if (parent) this.#navigationStack.push(current);
        return parent;
      },
      ArrowDown: () => this.#navigationStack.pop() ?? visibleChild(current, this.#pointer),
      ArrowLeft: () => visibleSibling(current, -1),
      ArrowRight: () => visibleSibling(current, 1),
    };
    const next = moves[key]?.() ?? null;
    if (!next) return;
    if (key === 'ArrowLeft' || key === 'ArrowRight') this.#navigationStack = [];
    this.#hoverByKeyboard = true;
    this.#setHover(next);
    this.#ensureVisible(next);
  }

  /** The pointer, or the middle of the viewport when the mouse hasn't been seen yet. */
  #pointerOrCenter(): Point {
    if (!this.#pointer) {
      const { clientWidth, clientHeight } = this.#metrics;
      this.#pointer = { x: Math.floor(clientWidth / 2), y: Math.floor(clientHeight / 2) };
      this.#setKeyboardPointer(true);
    }
    return this.#pointer;
  }

  /**
   * Pointer mode: the arrow keys move the pointer by 1 pixel, or 10 with
   * Shift, as Firefox does. It stays inside the viewport.
   */
  #movePointer(event: KeyboardEvent) {
    const step = event.shiftKey ? 10 : 1;
    const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
    const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
    const start = this.#pointerOrCenter();
    const { clientWidth, clientHeight } = this.#metrics;
    const point = {
      x: clamp(start.x + dx, 0, clientWidth - 1),
      y: clamp(start.y + dy, 0, clientHeight - 1),
    };
    this.#pointer = point;
    this.#setKeyboardPointer(true);
    this.#drawEyes(point.x, point.y);
    if (this.#state === 'crosshairs') this.#probe(point.x, point.y);
    else if (this.#state === 'dragging') this.#dragTo(point);
  }

  #setKeyboardPointer(on: boolean) {
    this.#keyboardPointer = on;
    this.#drawCursor();
  }

  #keyboardPointerShown(): boolean {
    return this.#keyboardPointer && POINTER_STATES.has(this.#state);
  }

  /**
   * Where to draw our crosshair: at the pointer the arrow keys moved, or with
   * the ownCursor setting, at the mouse wherever the system crosshair would
   * show. The own-cursor class turns exactly those places' cursor to none.
   */
  #cursorPoint(): Point | null {
    if (this.#keyboardPointerShown()) return this.#pointer;
    const target = this.#mouseTarget;
    if (!this.#settings.ownCursor || !target?.isConnected || !this.#mousePointer) return null;
    return getComputedStyle(target).cursor === 'none' ? this.#mousePointer : null;
  }

  /** Draw our crosshair where it belongs, and hide the real pointer for the arrow keys. */
  #drawCursor() {
    const { root, cursor } = this.#ui;
    const point = this.#cursorPoint();
    cursor.hidden = !point;
    root.classList.toggle('keyboard-pointer', this.#keyboardPointerShown());
    if (point) place(cursor, { left: point.x, top: point.y });
  }

  /** Scroll so a keyboard-chosen element is at least partly on screen. */
  #ensureVisible(target: Element) {
    const rect = topLevelRect(target);
    const { clientWidth, clientHeight } = this.#metrics;
    const offScreen =
      !!rect &&
      (rect.bottom < 0 || rect.top > clientHeight || rect.right < 0 || rect.left > clientWidth);
    if (offScreen)
      target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  }

  #drawHover() {
    const { hover, hoverLabel } = this.#ui;
    const target = this.#hoverElement;
    const rect = target?.isConnected ? topLevelRect(target) : null;
    if (!target || !rect || this.#state !== 'crosshairs') {
      hover.hidden = true;
      hoverLabel.hidden = true;
      this.#drawnHover = null;
      return;
    }
    hover.classList.toggle('keyboard', this.#hoverByKeyboard);
    // The Zen browser style slides the highlight to a new element. Every mouse
    // move redraws it, so leave it alone while nothing changed, or the slide
    // is cut short. When the same element moved (a scroll), jump with it, or
    // the highlight trails the page.
    const drawn = !hover.hidden ? this.#drawnHover : null;
    if (drawn?.target === target && sameRect(drawn.rect, rect)) return;
    const still = drawn?.target === target;
    hover.classList.toggle('still', still);
    hoverLabel.classList.toggle('still', still);
    this.#drawnHover = { target, rect };
    hover.hidden = false;
    place(hover, { left: rect.left, top: rect.top, width: width(rect), height: height(rect) });

    hoverLabel.hidden = false;
    hoverLabel.replaceChildren(
      describeElement(target),
      buildElement('span', { class: 'dim' }, `  ${sizeText(rect)}`),
    );
    const labelHeight = 22;
    const { clientWidth, clientHeight } = this.#metrics;
    const above = rect.top - labelHeight - 4;
    const below = rect.bottom + 4;
    const preferred = above >= 4 ? above : below;
    // Neither above nor below fits: put it inside the element's top edge.
    const top = preferred + labelHeight > clientHeight - 4 ? Math.max(4, rect.top + 4) : preferred;
    place(hoverLabel, { left: clamp(rect.left, 4, Math.max(4, clientWidth - 220)), top });
  }

  // ---------------------------------------------------------------------------
  // Save panel: the user can drag it out of the way, and it stays there.

  /** Put the panel where its anchor says, inside the viewport. */
  #placePanel() {
    const { panel, root } = this.#ui;
    if (panel.hidden) return;
    const bounds = root.getBoundingClientRect();
    const box = panel.getBoundingClientRect();
    const rect = anchoredRect(this.#panelAnchor, box, bounds);
    place(panel, { left: rect.left - bounds.left, top: rect.top - bounds.top });
  }

  /** A press on the panel's bar starts a drag. Returns true when it did. */
  #startPanelDrag(event: PointerEvent, point: Point): boolean {
    const { panel, root } = this.#ui;
    const onBar = event.target instanceof Element && !!event.target.closest('#panel-bar');
    if (!onBar || this.#state !== 'crosshairs') return false;
    this.#panelDrag = {
      pointerId: event.pointerId,
      start: point,
      origin: panel.getBoundingClientRect(),
      moved: false,
    };
    root.setPointerCapture(event.pointerId);
    root.classList.add('moving-panel');
    return true;
  }

  #dragPanel(drag: PanelDrag, point: Point) {
    const { panel, root } = this.#ui;
    const dx = point.x - drag.start.x;
    const dy = point.y - drag.start.y;
    drag.moved ||= dx !== 0 || dy !== 0;
    const bounds = root.getBoundingClientRect();
    const moved = shiftInto(translate(drag.origin, dx, dy), bounds);
    this.#panelAnchor = anchorOf(moved, bounds);
    place(panel, { left: moved.left - bounds.left, top: moved.top - bounds.top });
  }

  #endPanelDrag(drag: PanelDrag, pointerId: number) {
    const root = this.#ui.root;
    this.#panelDrag = null;
    if (root.hasPointerCapture(pointerId)) root.releasePointerCapture(pointerId);
    root.classList.remove('moving-panel');
    if (drag.moved) rememberPanelAnchor(this.#panelAnchor);
  }

  /**
   * Double-clicking the bar puts the panel back in its default corner. The
   * click events go to the root, which captured the pointer, so we go by
   * where the presses began.
   */
  #resetPanel() {
    this.#pressedPanelBar = false;
    this.#panelAnchor = DEFAULT_PANEL_ANCHOR;
    this.#placePanel();
    forgetPanelAnchor();
  }

  #drawEyes(clientX: number, clientY: number) {
    const { clientWidth, clientHeight } = this.#metrics;
    const offsetX = Math.floor((10 * (clientX - clientWidth / 2)) / clientWidth);
    const offsetY = Math.floor((10 * (clientY - clientHeight / 2)) / clientHeight);
    const transform = `translate(${offsetX}px, ${offsetY}px)`;
    this.#ui.face.leftPupil.style.transform = transform;
    this.#ui.face.rightPupil.style.transform = transform;
  }

  // ---------------------------------------------------------------------------
  // Selection

  #selectionRect(): Rect {
    const corners = this.#selection;
    return {
      left: Math.min(corners.x1, corners.x2),
      top: Math.min(corners.y1, corners.y2),
      right: Math.max(corners.x1, corners.x2),
      bottom: Math.max(corners.y1, corners.y2),
    };
  }

  /** Sort the corners, and keep the selection at least 1x1 inside the page. */
  #normalizeSelection() {
    const rect = this.#selectionRect();
    const bounds = this.#metrics.bounds;
    const right = rect.right - rect.left < 1 ? Math.min(rect.left + 1, bounds.right) : rect.right;
    const bottom = rect.bottom - rect.top < 1 ? Math.min(rect.top + 1, bounds.bottom) : rect.bottom;
    this.#selection = {
      x1: Math.min(rect.left, right - 1),
      y1: Math.min(rect.top, bottom - 1),
      x2: right,
      y2: bottom,
    };
  }

  #selectElement(target: Element) {
    const rect = topLevelRect(target);
    if (!rect) return;
    const page = clampRect(translate(rect, window.scrollX, window.scrollY), this.#metrics.bounds);
    if (isEmpty(page)) return;
    this.#selection = cornersOf(page);
    this.#selectedElement = target;
    this.#setState('selected');
  }

  /** Move the far corner of the region being drawn to a client point. */
  #dragTo(client: Point) {
    this.#scrollIfByEdge(client.x, client.y);
    const pagePoint = this.#pagePoint(client);
    this.#selection.x2 = pagePoint.x;
    this.#selection.y2 = pagePoint.y;
    this.#drawSelection();
  }

  #resizeTo(pagePoint: Point) {
    const mover = this.#mover;
    if (mover === 'highlight') {
      const moved = shiftInto(
        translate(
          this.#selectionRect(),
          pagePoint.x - this.#lastPagePoint.x,
          pagePoint.y - this.#lastPagePoint.y,
        ),
        this.#metrics.bounds,
      );
      this.#selection = cornersOf(moved);
      this.#lastPagePoint = pagePoint;
    } else if (mover) {
      for (const edge of MOVER_EDGES[mover]) {
        this.#selection[edge] = edge.startsWith('x') ? pagePoint.x : pagePoint.y;
      }
    }
  }

  /**
   * Arrow keys in the selected state, following Firefox: on the region they
   * move it, on a corner handle they move that corner. Shift moves by 10px.
   */
  #keyboardResize(event: KeyboardEvent, focused: Element | null): boolean {
    const id = focused?.id ?? '';
    const isHighlight = id === 'highlight';
    const corner = id.startsWith('mover-') ? id.slice(6) : '';
    if (!isHighlight && !CORNERS.has(corner)) return false;

    const step = event.shiftKey ? 10 : 1;
    const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
    const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
    const bounds = this.#metrics.bounds;
    this.#normalizeSelection();
    const corners = this.#selection;

    if (isHighlight) {
      this.#selection = cornersOf(shiftInto(translate(this.#selectionRect(), dx, dy), bounds));
    } else {
      if (corner.endsWith('Left')) corners.x1 = clamp(corners.x1 + dx, bounds.left, corners.x2 - 1);
      else corners.x2 = clamp(corners.x2 + dx, corners.x1 + 1, bounds.right);
      if (corner.startsWith('top')) corners.y1 = clamp(corners.y1 + dy, bounds.top, corners.y2 - 1);
      else corners.y2 = clamp(corners.y2 + dy, corners.y1 + 1, bounds.bottom);
    }
    this.#scrollSelectionIntoView();
    this.#drawSelection();
    this.#drawButtons();
    return true;
  }

  #scrollSelectionIntoView() {
    const rect = this.#selectionRect();
    if (!intersect(viewportRect(measurePage()), rect)) {
      window.scrollTo({ left: rect.left - 20, top: rect.top - 20, behavior: 'instant' });
    }
  }

  /** Auto-scroll while dragging near the viewport edge (Firefox's scrollIfByEdge). */
  #scrollIfByEdge(clientX: number, clientY: number) {
    const { clientWidth, clientHeight } = this.#metrics;
    const towardsEdge = (position: number, size: number) => {
      if (position < SCROLL_BY_EDGE) return -(SCROLL_BY_EDGE - position);
      if (size - position < SCROLL_BY_EDGE) return SCROLL_BY_EDGE - (size - position);
      return 0;
    };
    const dx = towardsEdge(clientX, clientWidth);
    const dy = towardsEdge(clientY, clientHeight);
    if (dx || dy) {
      window.scrollBy({ left: dx, top: dy, behavior: 'instant' });
      this.#metrics = measurePage();
    }
  }

  #drawSelection() {
    const ui = this.#ui;
    const rect = translate(this.#selectionRect(), -window.scrollX, -window.scrollY);
    const rectWidth = width(rect);
    const rectHeight = height(rect);
    const { clientWidth, clientHeight } = this.#metrics;

    place(ui.highlight, { left: rect.left, top: rect.top, width: rectWidth, height: rectHeight });
    ui.highlight.classList.toggle('small', rectWidth < 40 || rectHeight < 40);
    place(ui.bgTop, { left: 0, top: 0, width: clientWidth, height: Math.max(0, rect.top) });
    place(ui.bgBottom, {
      left: 0,
      top: rect.bottom,
      width: clientWidth,
      height: Math.max(0, clientHeight - rect.bottom),
    });
    place(ui.bgLeft, { left: 0, top: rect.top, width: Math.max(0, rect.left), height: rectHeight });
    place(ui.bgRight, {
      left: rect.right,
      top: rect.top,
      width: Math.max(0, clientWidth - rect.right),
      height: rectHeight,
    });
    ui.size.textContent = sizeText(rect);
  }

  /** Put the action bar under the bottom-right of the selection, kept on screen (Firefox's rules). */
  #drawButtons() {
    const { buttons } = this.#ui;
    const rect = translate(this.#selectionRect(), -window.scrollX, -window.scrollY);
    const { clientWidth, clientHeight } = this.#metrics;
    if (!intersect(rect, { left: 0, top: 0, right: clientWidth, bottom: clientHeight })) {
      buttons.hidden = true;
      return;
    }
    buttons.hidden = false;
    const roomBelow = clientHeight - rect.bottom >= 70;
    const bottomOnScreen = rect.bottom < clientHeight;
    const topNearBottom = clientHeight - rect.top < 70;
    const top = roomBelow
      ? rect.bottom
      : bottomOnScreen
        ? rect.bottom - 60
        : topNearBottom
          ? rect.top - 60
          : clientHeight - 60;
    const barWidth = Math.ceil(buttons.getBoundingClientRect().width);
    const rightEdge = Math.max(Math.min(clientWidth, rect.right), barWidth);
    place(buttons, { top: Math.max(0, top), left: null, right: clientWidth - rightEdge });
  }

  #trapFocus(backwards: boolean): boolean {
    const candidates = Array.from(
      this.#shadow.querySelectorAll<HTMLElement>('button, [tabindex="0"]'),
    ).filter((candidate) => candidate.getClientRects().length > 0);
    if (candidates.length === 0) return true;
    const active = this.#shadow.activeElement;
    const index = candidates.findIndex((candidate) => candidate === active);
    const step = backwards ? -1 : 1;
    const nextIndex =
      index === -1
        ? backwards
          ? candidates.length - 1
          : 0
        : (index + step + candidates.length) % candidates.length;
    candidates[nextIndex]?.focus({ preventScroll: true });
    return true;
  }

  // ---------------------------------------------------------------------------
  // Capturing and output

  async #capture(
    region: Rect,
    keep: Element | null,
    fixedElements: 'first-tile' | 'as-seen',
    scroller: HTMLElement | null = null,
  ): Promise<CaptureResult> {
    hideToast();
    this.#setState('capturing');
    await afterPaint();
    try {
      return await captureRegion({
        region,
        scroller,
        keep,
        fixedElements,
        ignore: [this.host],
        captureViewport,
      });
    } finally {
      captureFinished();
    }
  }

  #copySelection() {
    if (this.#state !== 'selected') return;
    if (!clipboardAvailable()) {
      showToast(localize('errorClipboardInsecure'), 'error', LONG_NOTICE_MS);
      return;
    }
    const capture = this.#capture(this.#selectionRect(), this.#selectedElement, 'as-seen');
    // Start the clipboard write now, inside the user gesture.
    const written = copyPng(
      capture.then((result) => result.canvas.convertToBlob({ type: 'image/png' })),
    );
    Promise.all([capture, written]).then(
      ([result]) => {
        rememberSaveMethod('copy');
        this.destroy();
        const message = result.cropped
          ? `${localize('copied')}. ${localize('cropped')}`
          : localize('copied');
        showToast(message, 'info', result.cropped ? LONG_NOTICE_MS : SHORT_NOTICE_MS);
      },
      (error: unknown) => {
        this.#fail(error, 'copy', 'selected');
      },
    );
  }

  async #downloadSelection() {
    if (this.#state !== 'selected') return;
    const result = await this.#capture(
      this.#selectionRect(),
      this.#selectedElement,
      'as-seen',
    ).catch((error: unknown) => {
      this.#fail(error, 'capture', 'selected');
      return null;
    });
    if (!result) return;
    await this.#save(result, 'selected').catch((error: unknown) => {
      this.#fail(error, 'download', 'selected');
    });
  }

  async #captureForPreview(kind: 'visible' | 'fullpage') {
    const metrics = measurePage();
    // When the page doesn't scroll but a panel in it does, the full page is
    // that panel's content.
    const scroller = kind === 'fullpage' ? findMainScroller() : null;
    const region =
      kind === 'visible'
        ? viewportRect(metrics)
        : scroller
          ? measureScroller(scroller).bounds
          : metrics.bounds;
    try {
      const result = await this.#capture(region, null, 'first-tile', scroller);
      this.#previewResult = result;
      this.#setState('preview');
      this.#drawPreview(result.canvas);
      if (result.cropped) showToast(localize('cropped'), 'info', LONG_NOTICE_MS);
    } catch (error) {
      this.#fail(error, 'capture', 'crosshairs');
    }
  }

  #drawPreview(source: OffscreenCanvas) {
    const canvas = this.#ui.previewCanvas;
    const dpr = window.devicePixelRatio || 1;
    const maxCssWidth = Math.max(100, this.#metrics.clientWidth - 32);
    const cssWidth = Math.min(source.width / dpr, maxCssWidth);
    const scale = (cssWidth * dpr) / source.width;
    canvas.width = Math.max(1, Math.round(source.width * scale));
    canvas.height = Math.max(1, Math.round(source.height * scale));
    canvas.style.width = `${cssWidth}px`;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.imageSmoothingQuality = 'high';
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
  }

  #copyPreview() {
    const result = this.#previewResult;
    if (!result || this.#state !== 'preview') return;
    if (!clipboardAvailable()) {
      showToast(localize('errorClipboardInsecure'), 'error', LONG_NOTICE_MS);
      return;
    }
    copyPng(result.canvas.convertToBlob({ type: 'image/png' })).then(
      () => {
        rememberSaveMethod('copy');
        this.destroy();
        showToast(localize('copied'), 'info', SHORT_NOTICE_MS);
      },
      (error: unknown) => {
        this.#fail(error, 'copy', 'preview');
      },
    );
  }

  async #downloadPreview() {
    const result = this.#previewResult;
    if (!result || this.#state !== 'preview') return;
    const dialogButtons = this.#ui.dialog.querySelectorAll('button');
    dialogButtons.forEach((dialogButton) => (dialogButton.disabled = true));
    try {
      await this.#save(result, 'preview');
    } catch (error) {
      this.#fail(error, 'download', 'preview');
    } finally {
      dialogButtons.forEach((dialogButton) => (dialogButton.disabled = false));
    }
  }

  /** Encode and download; on cancel or error, return to `back`. */
  async #save(result: CaptureResult, back: 'selected' | 'preview') {
    const blob = await result.canvas.convertToBlob({ type: 'image/png' });
    const outcome = await download(blob, buildFilename(document.title, new Date()));
    if (outcome.ok) {
      rememberSaveMethod('download');
      this.destroy();
      if (result.cropped) showToast(localize('cropped'), 'info', LONG_NOTICE_MS);
      return;
    }
    if (this.#destroyed) return;
    this.#setState(back);
    if (!outcome.canceled) {
      showToast(localize('errorDownload', outcome.error ?? ''), 'error', LONG_NOTICE_MS);
    }
  }

  #fail(error: unknown, kind: 'copy' | 'capture' | 'download', back: State) {
    console.error('[Element Screenshotter]', error);
    if (this.#destroyed) return;
    this.#setState(back === 'preview' && !this.#previewResult ? 'crosshairs' : back);
    showToast(errorMessage(error, kind), 'error', LONG_NOTICE_MS);
  }
}

/** "400 x 200", in whole CSS pixels. */
function sizeText(rect: Rect): string {
  return localize('selectionSize', [
    String(Math.round(width(rect))),
    String(Math.round(height(rect))),
  ]);
}

export type SaveMethod = 'copy' | 'download';
const LAST_SAVE_METHOD_KEY = 'lastSaveMethod';
const PANEL_ANCHOR_KEY = 'panelAnchor';

/** What the overlay remembers between uses, in chrome.storage.local. */
export interface Remembered {
  lastSaveMethod: SaveMethod;
  panelAnchor: EdgeAnchor | null;
}

export async function loadRemembered(): Promise<Remembered> {
  const stored = await chrome.storage.local.get([LAST_SAVE_METHOD_KEY, PANEL_ANCHOR_KEY]);
  return {
    lastSaveMethod: stored[LAST_SAVE_METHOD_KEY] === 'copy' ? 'copy' : 'download',
    panelAnchor: parseAnchor(stored[PANEL_ANCHOR_KEY]),
  };
}

function parseAnchor(raw: unknown): EdgeAnchor | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { horizontal, x, vertical, y } = raw as Record<string, unknown>;
  const valid =
    (horizontal === 'left' || horizontal === 'right') &&
    (vertical === 'top' || vertical === 'bottom') &&
    typeof x === 'number' &&
    typeof y === 'number' &&
    Number.isFinite(x) &&
    Number.isFinite(y);
  return valid ? { horizontal, x, vertical, y } : null;
}

function rememberPanelAnchor(anchor: EdgeAnchor) {
  void chrome.storage.local.set({ [PANEL_ANCHOR_KEY]: anchor }).catch(() => undefined);
}

function forgetPanelAnchor() {
  void chrome.storage.local.remove(PANEL_ANCHOR_KEY).catch(() => undefined);
}

function rememberSaveMethod(method: SaveMethod) {
  void chrome.storage.local.set({ [LAST_SAVE_METHOD_KEY]: method }).catch(() => undefined);
}

function clipboardAvailable(): boolean {
  return window.isSecureContext && 'clipboard' in navigator && typeof ClipboardItem !== 'undefined';
}

function errorMessage(error: unknown, kind: 'copy' | 'capture' | 'download'): string {
  if (error instanceof ClipboardUnavailableError) return localize('errorClipboardInsecure');
  const message = error instanceof Error ? error.message : String(error);
  const detail = message === 'tab-not-active' ? localize('errorTabNotActive') : message;
  const keys = {
    copy: 'errorClipboard',
    capture: 'errorCapture',
    download: 'errorDownload',
  } as const;
  return localize(keys[kind], detail);
}
