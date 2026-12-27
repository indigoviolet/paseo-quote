import type { PluginClientContext } from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/react-native";
import { Platform } from "react-native";
import {
  listTargetChats,
  sendReply,
  startFreshChat,
  startSideChat,
  type SendBehavior,
  type TargetChat,
} from "./actions";
import { formatQuote, formatReply, joinParagraph, type QuoteSource } from "./format";

/*
 * The selection bar: Quote, Comment, ok, explain, Side chat, target chat picker,
 * and Copy for text selected in a chat or a Markdown file.
 *
 * Web and desktop only. iOS and Android route selection through the platform
 * menu, which a plugin cannot extend.
 *
 * The bar lives in a shadow root on `document.body`: the chat and file panes
 * clip and translate their content, and the host's global CSS would otherwise
 * restyle the bar. The comment / side-chat field is the one exception: it is a
 * light-DOM textarea slotted into the shadow tree, because the host's keyboard
 * shortcuts classify the event target (a textarea reads as "editable", while
 * anything inside a shadow root reads as the shadow host).
 *
 * Paseo evaluates this bundle once per daemon the app is connected to, so with
 * several daemons there are several installations on one page. They share one
 * bar through a registry on `window`, and actions route to the daemon that owns
 * the selected agent.
 */

// ---------------------------------------------------------------------------
// Host DOM contract

/** One chat transcript. Inactive tabs keep theirs mounted with `display: none`. */
const CHAT_SCROLL = '[data-testid="agent-chat-scroll"]';
/** File viewer pane (Markdown preview, source editor, etc.). */
const FILE_PANE = '[data-testid="workspace-file-pane"]';
/** Rendered Markdown preview inside a file pane. */
const MARKDOWN_PREVIEW = '[data-testid="markdown-preview-frame"]';
/** Source editor (CodeMirror) inside a file pane. */
const FILE_SOURCE_EDITOR = '[data-testid="file-source-editor"]';
/** The composer textarea. Every retained chat has one, visible or not. */
const COMPOSER = "textarea[data-composer-input]";
/** A split-view pane; its tab row names the active tab it shows. */
const PANE = '[data-testid^="workspace-pane-"]';
const AGENT_TAB = '[data-testid^="workspace-tab-agent_"]';
const ACTIVE_AGENT_TAB = '[data-testid^="workspace-tab-agent_"][aria-selected="true"]';
const ANY_ACTIVE_TAB = '[data-testid^="workspace-tab-"][aria-selected="true"], [role="tab"][aria-selected="true"]';
const AGENT_TAB_PREFIX = "workspace-tab-agent_";
/** Markdown serialization hints the host puts on rendered Markdown. */
const CODE_BLOCK = '[data-paseo-markdown-tag="pre"]';
const CODE_SPAN = '[data-paseo-markdown-tag="code"]';
const CODE_LANGUAGE_ATTRIBUTE = "data-paseo-markdown-language";
/** Monospace surfaces such as tool output. */
const CODE_SURFACE = "[data-pmono]";

const MARKDOWN_FILE_RE = /\.(md|mdx|markdown|mdown|mkd)$/i;
const LAST_AGENT_STORAGE_KEY = "@paseo-quote:last-agent-id";

// ---------------------------------------------------------------------------
// The DOM this module uses. The plugin typechecks without the DOM library.

interface DomRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

interface DomEvent {
  readonly type: string;
  readonly target: DomNode | null;
  readonly defaultPrevented: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

interface DomKeyboardEvent extends DomEvent {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly isComposing: boolean;
}

type DomListener = (event: DomEvent) => void;

interface DomEventTarget {
  addEventListener(type: string, listener: DomListener, capture?: boolean): void;
  removeEventListener(type: string, listener: DomListener, capture?: boolean): void;
  dispatchEvent(event: DomEvent): boolean;
}

interface DomNode extends DomEventTarget {
  readonly nodeType: number;
  readonly parentElement: DomElement | null;
  readonly isConnected: boolean;
}

interface DomStyle {
  setProperty(name: string, value: string, priority?: string): void;
  readonly color: string;
  readonly backgroundColor: string;
  readonly fontFamily: string;
}

interface DomElement extends DomNode {
  readonly style: DomStyle;
  readonly offsetWidth: number;
  readonly offsetHeight: number;
  textContent: string | null;
  innerHTML: string;
  hidden: boolean;
  closest(selector: string): DomElement | null;
  matches(selector: string): boolean;
  querySelector(selector: string): DomElement | null;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  appendChild<Child extends DomNode>(child: Child): Child;
  contains(node: DomNode | null): boolean;
  remove(): void;
  getClientRects(): ArrayLike<DomRect>;
  attachShadow(init: { mode: "open" }): DomShadowRoot;
  focus(options?: { preventScroll?: boolean }): void;
}

interface DomButton extends DomElement {
  disabled: boolean;
}

interface DomShadowRoot {
  innerHTML: string;
  querySelector(selector: string): DomElement | null;
}

interface DomTextArea extends DomElement {
  value: string;
  placeholder: string;
  rows: number;
  readOnly: boolean;
  disabled: boolean;
  scrollTop: number;
  readonly scrollHeight: number;
  setSelectionRange(start: number, end: number): void;
}

interface DomRange {
  readonly startContainer: DomNode;
  readonly startOffset: number;
  readonly endContainer: DomNode;
  readonly endOffset: number;
  readonly commonAncestorContainer: DomNode;
  getClientRects(): ArrayLike<DomRect>;
  getBoundingClientRect(): DomRect;
}

interface DomSelection {
  readonly isCollapsed: boolean;
  readonly rangeCount: number;
  getRangeAt(index: number): DomRange;
  toString(): string;
}

interface DomDataTransfer {
  getData(format: string): string;
}

declare const window: DomEventTarget & {
  __paseoQuote?: QuoteRegistry;
  readonly innerWidth: number;
  readonly innerHeight: number;
  getSelection(): DomSelection | null;
  getComputedStyle(element: DomElement): DomStyle;
  setTimeout(callback: () => void, ms: number): number;
  clearTimeout(handle: number): void;
};
declare const document: DomEventTarget & {
  readonly body: DomElement;
  createElement(tag: "div"): DomElement;
  createElement(tag: "textarea"): DomTextArea;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
  execCommand(command: "insertText", showUi: boolean, value: string): boolean;
};
declare const Event: new (type: string, init?: { bubbles?: boolean }) => DomEvent;
declare const DataTransfer: new () => DomDataTransfer;
declare const ClipboardEvent: new (
  type: string,
  init: { bubbles: boolean; cancelable: boolean; clipboardData: DomDataTransfer },
) => DomEvent;

declare const localStorage: {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

const ELEMENT_NODE = 1;

/** Where the app keeps Settings; the legacy key predates the current one. */
const APP_SETTINGS_KEYS = ["@paseo:app-settings", "@paseo:settings"];

/** Settings → Sending → Default send, as the composer reads it. */
function readSendBehavior(): SendBehavior {
  for (const key of APP_SETTINGS_KEYS) {
    try {
      const raw = localStorage.getItem(key);
      if (raw === null) continue;
      const value = (JSON.parse(raw) as { sendBehavior?: unknown }).sendBehavior;
      return value === "interrupt" || value === "queue" ? value : "steer";
    } catch {
      // Unreadable settings fall through to the app's own default.
    }
  }
  return "steer";
}

function readStoredLastAgentId(): string | null {
  try {
    const value = localStorage.getItem(LAST_AGENT_STORAGE_KEY);
    return value && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

function saveLastAgentId(agentId: string): void {
  const state = registry();
  state.lastAgentId = agentId;
  try {
    localStorage.setItem(LAST_AGENT_STORAGE_KEY, agentId);
  } catch {
    // Ignore storage errors (private mode, quota, etc.).
  }
}

// ---------------------------------------------------------------------------
// One bar for every installation on the page

interface QuoteRegistry {
  clients: PluginClientContext[];
  /** Removes the shared bar; null until the first installation creates it. */
  removeBar: (() => void) | null;
  lastOwner: { agentId: string; client: PluginClientContext } | null;
  /** Most recently interacted-with or targeted chat, for preselection. */
  lastAgentId: string | null;
}

/** On `window`: each installation evaluates its own copy of this module. */
function registry(): QuoteRegistry {
  window.__paseoQuote ??= {
    clients: [],
    removeBar: null,
    lastOwner: null,
    lastAgentId: readStoredLastAgentId(),
  };
  return window.__paseoQuote;
}

/**
 * The installation whose daemon knows `agentId`. A daemon that does not own the
 * agent answers null or throws. The last owner is asked first, so a repeated
 * action costs one refresh.
 */
async function findOwner(agentId: string): Promise<PluginClientContext> {
  const state = registry();
  const last = state.lastOwner?.agentId === agentId ? state.lastOwner.client : null;
  const ordered = last ? [last, ...state.clients.filter((client) => client !== last)] : state.clients;
  for (const candidate of ordered) {
    try {
      if ((await candidate.paseo.agents.ref(agentId).refresh())?.agent) {
        state.lastOwner = { agentId, client: candidate };
        return candidate;
      }
    } catch {
      // A daemon that cannot resolve the agent is not its owner.
    }
  }
  throw new Error(`Agent not found: ${agentId}`);
}

// ---------------------------------------------------------------------------
// Reading a selection (chat transcript or Markdown file)

interface Snapshot {
  kind: "chat" | "markdown";
  source: QuoteSource;
  /** Rendered text, for the preview. */
  preview: string;
  first: DomRect;
  last: DomRect;
  /** Where the selection's text is taken from; supplies the popup colors. */
  anchor: DomElement;
  /** Local composer textarea if the selection is inside a visible chat pane. */
  composer: DomTextArea | null;
  /** Chat we are selecting inside, if `kind === "chat"`. */
  sourceAgentId: string | null;
  /** Filename or path when `kind === "markdown"`. */
  filePath: string | null;
}

function elementOf(node: DomNode | null): DomElement | null {
  if (!node) return null;
  return node.nodeType === ELEMENT_NODE ? (node as DomElement) : node.parentElement;
}

function extractFileNameFromPane(filePane: DomElement): string | null {
  // Check the active tab in the owning split pane.
  const tab = nearestUnique(filePane, ANY_ACTIVE_TAB);
  const candidates = [
    tab?.getAttribute("title"),
    tab?.getAttribute("aria-label"),
    tab?.textContent,
  ];
  for (const raw of candidates) {
    const trimmed = raw?.trim();
    if (trimmed) return trimmed;
  }
  // Fallback: look for any visible element with a title/text ending in a Markdown extension inside the file pane.
  const titled = filePane.querySelectorAll("[title]");
  for (let i = 0; i < titled.length; i += 1) {
    const title = titled[i]!.getAttribute("title")?.trim();
    if (title && MARKDOWN_FILE_RE.test(title)) return title;
  }
  return null;
}

function isMarkdownFileName(name: string | null): boolean {
  return Boolean(name && MARKDOWN_FILE_RE.test(name.trim()));
}

/**
 * The live selection, or null unless it is non-empty and both of its ends sit
 * in the same chat transcript or Markdown file view.
 */
function readSnapshot(ignore: DomElement): Snapshot | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const preview = selection.toString().trim();
  if (!preview) return null;

  const range = selection.getRangeAt(0);
  const start = elementOf(range.startContainer);
  const end = elementOf(range.endContainer);
  if (!start || !end || ignore.contains(start)) return null;

  const rects = range.getClientRects();
  const bounds = range.getBoundingClientRect();
  const first = rects.length > 0 ? rects[0]! : bounds;
  const last = rects.length > 0 ? rects[rects.length - 1]! : bounds;
  if (first.width === 0 && first.height === 0) return null;

  // 1. Chat transcript
  const transcript = start.closest(CHAT_SCROLL);
  if (transcript && end.closest(CHAT_SCROLL) === transcript) {
    const sourceAgentId = agentIdOf(nearestUnique(transcript, ACTIVE_AGENT_TAB));
    return {
      kind: "chat",
      source: readSource(selection, range, start, null),
      preview,
      first,
      last,
      anchor: start,
      composer: usableComposer(nearestUnique(transcript, COMPOSER) as DomTextArea | null),
      sourceAgentId,
      filePath: null,
    };
  }

  // 2. Markdown preview inside a file pane (or standalone markdown preview frame)
  const mdPreview = start.closest(MARKDOWN_PREVIEW);
  if (mdPreview && end.closest(MARKDOWN_PREVIEW) === mdPreview) {
    const filePane = mdPreview.closest(FILE_PANE) ?? mdPreview;
    const filePath = extractFileNameFromPane(filePane);
    return {
      kind: "markdown",
      source: readSource(selection, range, start, filePath),
      preview,
      first,
      last,
      anchor: start,
      composer: null,
      sourceAgentId: null,
      filePath,
    };
  }

  // 3. Markdown source editor inside a file pane
  const sourceEditor = start.closest(FILE_SOURCE_EDITOR);
  if (sourceEditor && end.closest(FILE_SOURCE_EDITOR) === sourceEditor) {
    const filePane = sourceEditor.closest(FILE_PANE);
    if (filePane) {
      const hasPreview = Boolean(filePane.querySelector(MARKDOWN_PREVIEW));
      const filePath = extractFileNameFromPane(filePane);
      if (hasPreview || isMarkdownFileName(filePath)) {
        return {
          kind: "markdown",
          source: { text: selection.toString(), code: null, filePath },
          preview,
          first,
          last,
          anchor: start,
          composer: null,
          sourceAgentId: null,
          filePath,
        };
      }
    }
  }

  return null;
}

/**
 * The first visible match walking up from `from`, stopping at its pane. Two
 * visible matches at the same level mean two chats share it: no answer beats a
 * wrong one.
 */
function nearestUnique(from: DomElement, selector: string): DomElement | null {
  for (let node = from.parentElement; node; node = node.parentElement) {
    const visible = Array.from(node.querySelectorAll(selector)).filter(isVisible);
    if (visible.length === 1) return visible[0]!;
    if (visible.length > 1 || node.matches(PANE)) return null;
  }
  return null;
}

interface OpenAgentTab {
  agentId: string;
  title: string | null;
  active: boolean;
}

/** All visible open agent tabs in the current workspace (across split panes). */
function visibleOpenAgentTabs(): OpenAgentTab[] {
  const tabs = Array.from(document.querySelectorAll(AGENT_TAB)).filter(isVisible);
  const seen = new Set<string>();
  const result: OpenAgentTab[] = [];
  for (const tab of tabs) {
    const agentId = agentIdOf(tab);
    if (!agentId || seen.has(agentId)) continue;
    seen.add(agentId);
    const title = tab.getAttribute("title")?.trim() || tab.textContent?.trim() || null;
    result.push({
      agentId,
      title,
      active: tab.getAttribute("aria-selected") === "true",
    });
  }
  return result;
}

function visibleActiveAgentIds(): string[] {
  return visibleOpenAgentTabs()
    .filter((tab) => tab.active)
    .map((tab) => tab.agentId);
}

function agentIdFromEventTarget(target: DomNode | null): string | null {
  const el = elementOf(target);
  if (!el) return null;
  const tab = el.closest('[data-testid^="workspace-tab-agent_"]');
  if (tab) return agentIdOf(tab);
  const transcript = el.closest(CHAT_SCROLL);
  if (transcript) return agentIdOf(nearestUnique(transcript, ACTIVE_AGENT_TAB));
  const composer = el.closest(COMPOSER);
  if (composer) return agentIdOf(nearestUnique(composer, ACTIVE_AGENT_TAB));
  return null;
}

function isVisible(element: DomElement): boolean {
  return element.getClientRects().length > 0;
}

function usableComposer(input: DomTextArea | null): DomTextArea | null {
  return input && !input.readOnly && !input.disabled ? input : null;
}

function agentIdOf(tab: DomElement | null): string | null {
  const testId = tab?.getAttribute("data-testid");
  return testId?.startsWith(AGENT_TAB_PREFIX) ? testId.slice(AGENT_TAB_PREFIX.length) || null : null;
}

type Bounds = Pick<DomRange, "startContainer" | "startOffset" | "endContainer" | "endOffset">;

/** A copy of the range's ends: the selection's own range may be updated in place. */
function boundsOf(range: DomRange): Bounds {
  const { startContainer, startOffset, endContainer, endOffset } = range;
  return { startContainer, startOffset, endContainer, endOffset };
}

function sameRange(a: Bounds, b: DomRange | undefined): boolean {
  return (
    !!b &&
    a.startContainer === b.startContainer &&
    a.startOffset === b.startOffset &&
    a.endContainer === b.endContainer &&
    a.endOffset === b.endOffset
  );
}

function readSource(
  selection: DomSelection,
  range: DomRange,
  start: DomElement,
  filePath: string | null,
): QuoteSource {
  const common = elementOf(range.commonAncestorContainer);
  const block = common?.closest(CODE_BLOCK) ?? null;
  const inCode = Boolean(block || common?.closest(CODE_SPAN) || common?.closest(CODE_SURFACE));
  const code = inCode ? { language: block?.getAttribute(CODE_LANGUAGE_ATTRIBUTE) ?? null } : null;
  return { text: hostMarkdown(start) ?? selection.toString(), code, filePath };
}

/**
 * The selection as Markdown, from the host's own copy handler.
 *
 * Rendered Markdown carries a copy handler that turns the selection back into
 * Markdown: lists, tables, emphasis, and fences survive. A synthetic copy event
 * with a private DataTransfer runs that handler without touching the system
 * clipboard. Selections the handler does not own come back null.
 */
function hostMarkdown(target: DomElement): string | null {
  if (typeof ClipboardEvent === "undefined" || typeof DataTransfer === "undefined") return null;
  try {
    const clipboardData = new DataTransfer();
    const event = new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData });
    target.dispatchEvent(event);
    if (!event.defaultPrevented) return null;
    const text = clipboardData.getData("text/plain");
    return text.trim() ? text : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Writing into a composer (DOM for the current visible pane, SDK for any chat)

/**
 * Appends `snippet` as a new paragraph in a visible DOM textarea, leaves the
 * caret after it, and reports whether the composer took it.
 */
function appendToComposer(input: DomTextArea, snippet: string): boolean {
  if (!input.isConnected) return false;
  const before = input.value;
  const insert = joinParagraph(before, snippet);
  const next = before + insert;

  input.focus({ preventScroll: true });
  input.setSelectionRange(before.length, before.length);
  let landed = document.execCommand("insertText", false, insert) && input.value === next;
  if (!landed && input.value === before) {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
    setter?.call(input, next);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    landed = input.value === next;
  }
  if (!landed) return false;
  input.setSelectionRange(next.length, next.length);
  input.scrollTop = input.scrollHeight;
  return true;
}

/**
 * Appends `snippet` to any chat's composer using Paseo's `client.composers` API
 * (works whether or not that chat's tab is currently visible).
 */
function appendViaSdkComposer(owner: PluginClientContext, agentId: string, snippet: string): boolean {
  if (typeof owner.composers !== "function") return false;
  const [composer] = owner.composers({ agentId });
  if (!composer) return false;
  const before = composer.prompt ?? "";
  const next = before + joinParagraph(before, snippet);
  composer.setPrompt(next);
  return true;
}

// ---------------------------------------------------------------------------
// Colors, read from the page itself so the bar follows every theme

type Rgba = [number, number, number, number];

function parseColor(value: string): Rgba | null {
  const match = value.match(/rgba?\(([^)]+)\)/);
  if (!match) return null;
  const parts = match[1]!.split(/[\s,/]+/).filter(Boolean).map(Number);
  if (parts.length < 3 || parts.some((part) => Number.isNaN(part))) return null;
  return [parts[0]!, parts[1]!, parts[2]!, parts[3] ?? 1];
}

function css([r, g, b]: Rgba, alpha = 1): string {
  return `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${alpha})`;
}

function mix(a: Rgba, b: Rgba, amount: number): Rgba {
  return [
    a[0] + (b[0] - a[0]) * amount,
    a[1] + (b[1] - a[1]) * amount,
    a[2] + (b[2] - a[2]) * amount,
    1,
  ];
}

function luminance([r, g, b]: Rgba): number {
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

function applyPalette(host: DomElement, anchor: DomElement): void {
  const style = window.getComputedStyle(anchor);
  const foreground = parseColor(style.color) ?? [220, 220, 220, 1];
  let background: Rgba | null = null;
  for (let node: DomElement | null = anchor; node && !background; node = node.parentElement) {
    const color = parseColor(window.getComputedStyle(node).backgroundColor);
    if (color && color[3] > 0.95) background = color;
  }
  background ??= luminance(foreground) > 0.5 ? [24, 24, 27, 1] : [250, 250, 250, 1];
  const dark = luminance(background) < 0.5;
  const surface = mix(background, foreground, dark ? 0.07 : 0.025);

  const tokens: Array<[string, string]> = [
    ["--pq-fg", css(foreground)],
    ["--pq-muted", css(foreground, 0.62)],
    ["--pq-faint", css(foreground, 0.42)],
    ["--pq-border", css(foreground, dark ? 0.16 : 0.14)],
    ["--pq-hover", css(foreground, 0.09)],
    ["--pq-bg", css(surface)],
    ["--pq-field", css(background)],
    ["--pq-primary-fg", css(background)],
    ["--pq-danger", dark ? "#f87171" : "#dc2626"],
    ["--pq-shadow", dark ? "0 12px 32px rgba(0, 0, 0, 0.5)" : "0 12px 32px rgba(0, 0, 0, 0.16)"],
    ["--pq-font", style.fontFamily || "system-ui, sans-serif"],
  ];
  for (const [name, value] of tokens) host.style.setProperty(name, value);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ---------------------------------------------------------------------------
// The bar, target picker, and inline comment / side-chat card

const ICON = {
  quote:
    '<path d="M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z"/><path d="M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z"/>',
  comment:
    '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  side: '<path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z"/><path d="M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  ok: '<path d="M7 10v12"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/>',
  explain:
    '<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
} as const;

function svg(paths: string, size = 14): string {
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}

const STYLE = `
:host { all: initial; }
* { box-sizing: border-box; }
.panel {
  position: relative;
  font-family: var(--pq-font);
  font-size: 13px;
  line-height: 18px;
  color: var(--pq-fg);
  background: var(--pq-bg);
  border: 1px solid var(--pq-border);
  border-radius: 10px;
  box-shadow: var(--pq-shadow);
  user-select: none;
  -webkit-user-select: none;
}
.bar { display: flex; align-items: center; gap: 2px; padding: 3px; flex-wrap: nowrap; }
.card { display: none; flex-direction: column; gap: 8px; padding: 10px; width: min(460px, calc(100vw - 16px)); }
.panel[data-mode="card"] .bar { display: none; }
.panel[data-mode="card"] .card { display: flex; }
button {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 0 0 auto;
  margin: 0;
  padding: 5px 8px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}
button:hover:not(:disabled) { background: var(--pq-hover); }
button:disabled { opacity: 0.4; cursor: default; }
button[hidden] { display: none; }
.icon-only { padding: 5px 7px; }
.divider { width: 1px; align-self: stretch; margin: 4px 2px; background: var(--pq-border); }
.target-btn {
  max-width: 170px;
  color: var(--pq-muted);
  font-size: 12px;
  padding: 4px 7px;
  border: 1px solid var(--pq-border);
}
.target-btn .target-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.card-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--pq-muted);
  white-space: nowrap;
}
.file-badge {
  font-size: 11px;
  color: var(--pq-muted);
  background: var(--pq-hover);
  padding: 2px 6px;
  border-radius: 5px;
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.file-badge:empty { display: none; }
.menu {
  display: none;
  flex-direction: column;
  gap: 2px;
  max-height: 240px;
  overflow-y: auto;
  padding: 4px;
  margin-top: 4px;
  border-top: 1px solid var(--pq-border);
}
.panel[data-menu="open"] .menu { display: flex; }
.menu-item {
  width: 100%;
  justify-content: space-between;
  text-align: left;
  padding: 6px 8px;
  font-size: 12.5px;
  font-weight: 400;
}
.menu-item[data-selected="true"] {
  background: var(--pq-hover);
  font-weight: 600;
}
.menu-item-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.menu-item-meta {
  flex: 0 0 auto;
  font-size: 11px;
  color: var(--pq-faint);
}
.menu-sep {
  height: 1px;
  margin: 3px 4px;
  background: var(--pq-border);
}
.menu-empty {
  padding: 6px 8px;
  font-size: 12px;
  color: var(--pq-faint);
}
.quote {
  max-height: 54px;
  overflow: hidden;
  padding-left: 9px;
  border-left: 2px solid var(--pq-border);
  color: var(--pq-muted);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
}
.footer { display: flex; align-items: center; gap: 6px; }
.hint { flex: 1 1 auto; min-width: 0; color: var(--pq-faint); font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.error { flex: 1 1 auto; min-width: 0; color: var(--pq-danger); font-size: 12px; overflow-wrap: anywhere; }
.error:empty { display: none; }
.error:not(:empty) + .hint { display: none; }
.primary { background: var(--pq-fg); color: var(--pq-primary-fg); }
.primary:hover:not(:disabled) { background: var(--pq-fg); opacity: 0.88; }
`;

const MARKUP = `
<style>${STYLE}</style>
<div class="panel" data-mode="bar" data-menu="closed">
  <div class="bar" role="toolbar" aria-label="Selection">
    <button data-action="quote" title="Quote into the selected chat's message box">${svg(ICON.quote)}Quote</button>
    <button data-action="comment" title="Write an inline comment and send it">${svg(ICON.comment)}Comment</button>
    <button data-action="ok" title="Send the quote with “ok”">${svg(ICON.ok)}ok</button>
    <button data-action="explain" title="Send the quote with “explain”">${svg(ICON.explain)}explain</button>
    <button data-action="side" title="Ask about this in a side chat">${svg(ICON.side)}Side chat</button>
    <span class="divider"></span>
    <button data-action="toggle-target" class="target-btn" title="Choose target chat">
      <span class="target-label">Chat</span>${svg(ICON.chevron, 12)}
    </button>
    <button data-action="copy" class="icon-only" title="Copy as Markdown">${svg(ICON.copy)}</button>
  </div>
  <div class="card">
    <div class="card-header">
      <span class="card-title">Comment</span>
      <span class="file-badge"></span>
      <button data-action="toggle-target" class="target-btn" title="Choose target chat">
        <span class="target-label">Chat</span>${svg(ICON.chevron, 12)}
      </button>
    </div>
    <div class="quote"></div>
    <slot name="input"></slot>
    <div class="footer">
      <span class="error" role="alert"></span>
      <span class="hint"></span>
      <button data-action="cancel">Cancel</button>
      <button data-action="submit" class="primary">Send</button>
    </div>
  </div>
  <div class="menu" role="listbox" aria-label="Target chat"></div>
</div>
`;

type Mode = "hidden" | "bar" | "comment" | "side";

/** One-click replies: each sends the quote followed by its own label. */
const CANNED = ["ok", "explain"] as const;
type CannedReply = (typeof CANNED)[number];

const GAP = 8;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/**
 * Registers this installation with the page's selection bar, creating the bar
 * if it is the first. Returns cleanup; a no-op off the web.
 */
export function installSelectionBar(client: PluginClientContext): () => void {
  if (Platform.OS !== "web" || typeof document === "undefined") return () => {};

  const state = registry();
  state.clients.push(client);
  state.removeBar ??= createSelectionBar();
  return () => {
    state.clients = state.clients.filter((candidate) => candidate !== client);
    if (state.lastOwner?.client === client) state.lastOwner = null;
    if (state.clients.length === 0) {
      state.removeBar?.();
      state.removeBar = null;
    }
  };
}

function createSelectionBar(): () => void {
  const host = document.createElement("div");
  host.setAttribute("data-paseo-quote", "");
  for (const [property, value] of [
    ["position", "fixed"],
    ["top", "0"],
    ["left", "0"],
    ["z-index", "2147483000"],
    ["display", "none"],
    ["margin", "0"],
    ["padding", "0"],
  ] as const) {
    host.style.setProperty(property, value, "important");
  }
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = MARKUP;
  const panel = shadow.querySelector(".panel")!;
  const quotePreview = shadow.querySelector(".quote")!;
  const cardTitle = shadow.querySelector(".card-title")!;
  const fileBadge = shadow.querySelector(".file-badge")!;
  const hint = shadow.querySelector(".hint")!;
  const error = shadow.querySelector(".error")!;
  const menu = shadow.querySelector(".menu")!;
  const button = (action: string) =>
    shadow.querySelector(`[data-action="${action}"]`) as DomButton;
  const targetLabels = () => Array.from(panel.querySelectorAll(".target-label"));

  const field = document.createElement("textarea");
  field.setAttribute("slot", "input");
  field.setAttribute("spellcheck", "true");
  field.rows = 3;
  for (const [property, value] of [
    ["all", "unset"],
    ["display", "block"],
    ["box-sizing", "border-box"],
    ["width", "100%"],
    ["min-height", "62px"],
    ["max-height", "220px"],
    ["padding", "8px 10px"],
    ["border", "1px solid var(--pq-border)"],
    ["border-radius", "8px"],
    ["background", "var(--pq-field)"],
    ["color", "var(--pq-fg)"],
    ["font-family", "var(--pq-font)"],
    ["font-size", "13px"],
    ["line-height", "19px"],
    ["white-space", "pre-wrap"],
    ["overflow-wrap", "anywhere"],
    ["overflow-y", "auto"],
    ["resize", "vertical"],
    ["user-select", "text"],
    ["-webkit-user-select", "text"],
    ["cursor", "text"],
  ] as const) {
    field.style.setProperty(property, value, "important");
  }
  host.appendChild(field);
  document.body.appendChild(host);

  let mode: Mode = "hidden";
  let snapshot: Snapshot | null = null;
  let targetAgentId: string | null = null;
  /** In side-chat mode: either an open tab's agentId to fork, or `"new"` for a fresh chat. */
  let sideTarget: string | "new" = "new";
  let availableChats: TargetChat[] = [];
  let chatsLoading = false;
  let chatsRequestId = 0;
  let menuOpen = false;
  let busy = false;
  let pending = 0;
  let flashTimer = 0;
  // The selection an outside click dismissed the bar from. Clicks that leave the
  // selection in place (on buttons, on non-text areas) must not bring it back.
  let dismissed: Bounds | null = null;

  const setError = (message: string) => {
    error.textContent = message;
  };

  const setMenuOpen = (open: boolean) => {
    menuOpen = open;
    panel.setAttribute("data-menu", open ? "open" : "closed");
    if (open) renderMenu();
    if (snapshot && mode !== "hidden") {
      place(mode === "bar" ? snapshot.first : snapshot.last, mode === "bar" ? "above" : "below");
    }
  };

  const chatTitleFor = (agentId: string | null, fallbackTitle?: string | null): string => {
    if (!agentId) return chatsLoading ? "Loading…" : "Select chat";
    const found = availableChats.find((chat) => chat.agentId === agentId);
    if (found) return found.title;
    if (fallbackTitle) return fallbackTitle;
    const openTab = visibleOpenAgentTabs().find((tab) => tab.agentId === agentId);
    if (openTab?.title) return openTab.title;
    return agentId.slice(0, 12);
  };

  const updateTargetUi = () => {
    const label =
      mode === "side"
        ? sideTarget === "new"
          ? "New chat"
          : `Fork: ${chatTitleFor(sideTarget)}`
        : chatTitleFor(targetAgentId);
    for (const el of targetLabels()) {
      el.textContent = label;
    }
    const hasTarget = Boolean(targetAgentId);
    const canQuote = Boolean(
      (snapshot?.composer && targetAgentId === snapshot.sourceAgentId) || hasTarget,
    );
    button("quote").disabled = !canQuote;
    button("comment").disabled = !hasTarget;
    for (const reply of CANNED) {
      button(reply).disabled = !hasTarget;
    }
    button("side").disabled = registry().clients.length === 0;
    if (mode === "side") {
      cardTitle.textContent = sideTarget === "new" ? "New chat" : "Side chat";
      field.placeholder =
        sideTarget === "new" ? "Ask about this in a new chat…" : "Ask about this in a side chat…";
      button("submit").textContent = sideTarget === "new" ? "Send" : "Ask";
    }
    if (menuOpen) renderMenu();
  };

  const renderMenu = () => {
    const items: string[] = [];

    if (mode === "side") {
      items.push(
        `<button class="menu-item" role="option" data-select-side-target="new" data-selected="${sideTarget === "new" ? "true" : "false"}">` +
          `<span class="menu-item-label">${svg(ICON.plus, 12)} New chat</span>` +
          `<span class="menu-item-meta">fresh</span>` +
          `</button>`,
      );
      items.push(`<div class="menu-sep"></div>`);
      const openTabs = visibleOpenAgentTabs();
      if (openTabs.length === 0) {
        items.push(`<div class="menu-empty">No open chat tabs in this workspace</div>`);
      } else {
        for (const tab of openTabs) {
          const selected = sideTarget === tab.agentId;
          const title = chatTitleFor(tab.agentId, tab.title);
          const meta =
            tab.agentId === snapshot?.sourceAgentId ? "current" : tab.active ? "active" : "";
          items.push(
            `<button class="menu-item" role="option" data-select-side-target="${escapeHtml(tab.agentId)}" data-selected="${selected ? "true" : "false"}" title="${escapeHtml(title)}">` +
              `<span class="menu-item-label">Fork: ${escapeHtml(title)}</span>` +
              (meta ? `<span class="menu-item-meta">${escapeHtml(meta)}</span>` : "") +
              `</button>`,
          );
        }
      }
      menu.innerHTML = items.join("");
      return;
    }

    const openTabs = visibleOpenAgentTabs();
    const defaultForkTab =
      openTabs.find((tab) => tab.agentId === targetAgentId) ?? openTabs[0] ?? null;
    if (defaultForkTab) {
      items.push(
        `<button class="menu-item" role="option" data-action="new-side-from-menu">` +
          `<span class="menu-item-label">${svg(ICON.plus, 12)} Side chat (fork ${escapeHtml(chatTitleFor(defaultForkTab.agentId, defaultForkTab.title))})</span>` +
          `</button>`,
      );
    }
    items.push(
      `<button class="menu-item" role="option" data-action="new-fresh-from-menu">` +
        `<span class="menu-item-label">${svg(ICON.plus, 12)} New chat</span>` +
        `<span class="menu-item-meta">fresh</span>` +
        `</button>`,
    );
    items.push(`<div class="menu-sep"></div>`);

    if (chatsLoading && availableChats.length === 0) {
      items.push(`<div class="menu-empty">Loading chats…</div>`);
      menu.innerHTML = items.join("");
      return;
    }
    const currentWorkspaceId =
      availableChats.find((chat) => chat.agentId === targetAgentId)?.workspaceId ?? null;
    const ordered = [...availableChats].sort((a, b) => {
      // Pin current source chat, then same-workspace chats, then recency.
      const aSource = a.agentId === snapshot?.sourceAgentId ? 1 : 0;
      const bSource = b.agentId === snapshot?.sourceAgentId ? 1 : 0;
      if (aSource !== bSource) return bSource - aSource;
      const aWs = currentWorkspaceId && a.workspaceId === currentWorkspaceId ? 1 : 0;
      const bWs = currentWorkspaceId && b.workspaceId === currentWorkspaceId ? 1 : 0;
      if (aWs !== bWs) return bWs - aWs;
      return b.updatedAt - a.updatedAt;
    });

    if (ordered.length === 0) {
      items.push(`<div class="menu-empty">No active chats found</div>`);
    } else {
      for (const chat of ordered) {
        const selected = chat.agentId === targetAgentId;
        const meta =
          chat.agentId === snapshot?.sourceAgentId
            ? "current"
            : chat.status === "running"
              ? "running"
              : "";
        items.push(
          `<button class="menu-item" role="option" data-select-chat="${escapeHtml(chat.agentId)}" data-selected="${selected ? "true" : "false"}" title="${escapeHtml(chat.title)}">` +
            `<span class="menu-item-label">${escapeHtml(chat.title)}</span>` +
            (meta ? `<span class="menu-item-meta">${escapeHtml(meta)}</span>` : "") +
            `</button>`,
        );
      }
    }

    menu.innerHTML = items.join("");
  };

  const loadChats = (preferredId: string | null) => {
    const reqId = ++chatsRequestId;
    chatsLoading = true;
    updateTargetUi();
    void listTargetChats(registry().clients).then((chats) => {
      if (reqId !== chatsRequestId || mode === "hidden") return;
      chatsLoading = false;
      availableChats = chats;
      // Validate or fill targetAgentId: keep preferred if active, else pick visible or most recent.
      if (preferredId && chats.some((chat) => chat.agentId === preferredId)) {
        targetAgentId = preferredId;
      } else if (!targetAgentId || !chats.some((chat) => chat.agentId === targetAgentId)) {
        const visible = visibleActiveAgentIds().find((id) =>
          chats.some((chat) => chat.agentId === id),
        );
        targetAgentId = visible ?? chats[0]?.agentId ?? preferredId;
      }
      updateTargetUi();
    });
  };

  const place = (anchor: DomRect, prefer: "above" | "below") => {
    const width = panel.offsetWidth;
    const height = panel.offsetHeight;
    const left = clamp(
      anchor.left + anchor.width / 2 - width / 2,
      GAP,
      window.innerWidth - width - GAP,
    );
    const above = anchor.top - height - GAP;
    const below = anchor.bottom + GAP;
    const fitsAbove = above >= GAP;
    const fitsBelow = below + height <= window.innerHeight - GAP;
    const top =
      prefer === "above"
        ? fitsAbove || !fitsBelow
          ? above
          : below
        : fitsBelow || !fitsAbove
          ? below
          : above;
    host.style.setProperty("left", `${Math.round(left)}px`, "important");
    host.style.setProperty(
      "top",
      `${Math.round(clamp(top, GAP, window.innerHeight - height - GAP))}px`,
      "important",
    );
  };

  const setBusy = (value: boolean) => {
    busy = value;
    field.readOnly = value;
    for (const action of ["submit", "cancel"]) {
      button(action).disabled = value;
    }
  };

  const hide = () => {
    window.clearTimeout(flashTimer);
    mode = "hidden";
    snapshot = null;
    setMenuOpen(false);
    setBusy(false);
    field.value = "";
    setError("");
    panel.setAttribute("data-mode", "bar");
    host.style.setProperty("display", "none", "important");
  };

  const resolveInitialTarget = (next: Snapshot): string | null => {
    if (next.sourceAgentId) {
      saveLastAgentId(next.sourceAgentId);
      return next.sourceAgentId;
    }
    const state = registry();
    if (state.lastAgentId) return state.lastAgentId;
    return visibleActiveAgentIds()[0] ?? null;
  };

  const showBar = (next: Snapshot) => {
    snapshot = next;
    mode = "bar";
    setMenuOpen(false);
    panel.setAttribute("data-mode", "bar");
    button("quote").innerHTML = `${svg(ICON.quote)}Quote`;
    button("comment").innerHTML = `${svg(ICON.comment)}Comment`;
    for (const reply of CANNED) {
      button(reply).innerHTML = `${svg(ICON[reply])}${reply}`;
    }
    button("side").innerHTML = `${svg(ICON.side)}Side chat`;
    button("copy").innerHTML = svg(ICON.copy);

    targetAgentId = resolveInitialTarget(next);
    updateTargetUi();
    applyPalette(host, next.anchor);
    host.style.setProperty("display", "block", "important");
    place(next.first, "above");
    loadChats(targetAgentId);
  };

  const openCard = (nextMode: "comment" | "side", initialSideTarget?: string | "new") => {
    if (!snapshot) return;
    mode = nextMode;
    setMenuOpen(false);
    panel.setAttribute("data-mode", "card");
    quotePreview.textContent = snapshot.preview;
    fileBadge.textContent = snapshot.filePath ?? "";
    setError("");
    field.value = "";
    if (nextMode === "comment") {
      cardTitle.textContent = "Comment";
      field.placeholder = "Write a comment…";
      hint.textContent = "Enter — send · Shift+Enter — new line";
      button("submit").textContent = "Send";
    } else {
      const openTabs = visibleOpenAgentTabs();
      if (initialSideTarget) {
        sideTarget = initialSideTarget;
      } else if (targetAgentId && openTabs.some((tab) => tab.agentId === targetAgentId)) {
        sideTarget = targetAgentId;
      } else if (openTabs.length > 0) {
        sideTarget = openTabs[0]!.agentId;
      } else {
        sideTarget = "new";
      }
      hint.textContent = "Enter — ask · Shift+Enter — new line";
    }
    updateTargetUi();
    place(snapshot.last, "below");
    field.focus({ preventScroll: true });
  };

  const resolveOwner = async (agentId: string): Promise<PluginClientContext> => {
    const cached = availableChats.find((chat) => chat.agentId === agentId);
    if (cached) return cached.client;
    return findOwner(agentId);
  };

  const quote = () => {
    const current = snapshot;
    const agentId = targetAgentId;
    if (!current || !agentId || busy) return;
    saveLastAgentId(agentId);
    const snippet = `${formatQuote(current.source)}\n\n`;

    // Fast path: pasting into the currently visible chat we selected from.
    if (current.composer && agentId === current.sourceAgentId) {
      if (appendToComposer(current.composer, snippet)) {
        hide();
        return;
      }
    }

    const targetBtn = button("quote");
    busy = true;
    targetBtn.disabled = true;
    void (async () => {
      try {
        const owner = await resolveOwner(agentId);
        if (appendViaSdkComposer(owner, agentId, snippet)) {
          targetBtn.textContent = "Pasted";
          window.clearTimeout(flashTimer);
          flashTimer = window.setTimeout(hide, 900);
          return;
        }
        if (current.composer && appendToComposer(current.composer, snippet)) {
          hide();
          return;
        }
        targetBtn.textContent = "No composer";
        window.clearTimeout(flashTimer);
        flashTimer = window.setTimeout(hide, 1400);
      } catch (cause) {
        console.error("[quote] Could not paste quote", cause);
        targetBtn.textContent = "Failed";
        window.clearTimeout(flashTimer);
        flashTimer = window.setTimeout(hide, 1400);
      } finally {
        busy = false;
      }
    })();
  };

  /** Sends the quote with a canned reply to the target chat; its button reports the outcome. */
  const sendCanned = (reply: CannedReply) => {
    const current = snapshot;
    const agentId = targetAgentId;
    if (!current || !agentId || busy) return;
    saveLastAgentId(agentId);
    const text = formatReply(current.source, reply);
    const target = button(reply);
    const flash = (label: string, ms: number) => {
      target.textContent = label;
      window.clearTimeout(flashTimer);
      flashTimer = window.setTimeout(hide, ms);
    };
    busy = true;
    target.disabled = true;
    void (async () => {
      try {
        const owner = await resolveOwner(agentId);
        const outcome = await sendReply(owner.paseo, agentId, text, readSendBehavior());
        if (outcome === "queued") flash("Queued", 1400);
        else hide();
      } catch (cause) {
        console.error(`[quote] ${reply} was not sent`, cause);
        // Nothing is lost: fall back to pasting into the composer.
        if (current.composer && agentId === current.sourceAgentId && appendToComposer(current.composer, text)) {
          hide();
        } else {
          flash("Not sent", 2000);
        }
      }
    })();
  };

  const copy = () => {
    if (!snapshot) return;
    const target = button("copy");
    void copyText(snapshot.source.text.trim()).then(() => {
      target.innerHTML = svg(ICON.check);
      window.clearTimeout(flashTimer);
      flashTimer = window.setTimeout(hide, 700);
    });
  };

  /** Runs `work`, then closes; a returned note stays on screen for a moment first. */
  const run = async (work: () => Promise<string | void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const note = await work();
      if (!note) {
        hide();
        return;
      }
      hint.textContent = note;
      window.clearTimeout(flashTimer);
      flashTimer = window.setTimeout(hide, 1400);
    } catch (cause) {
      setBusy(false);
      setError(cause instanceof Error ? cause.message : String(cause));
      field.focus({ preventScroll: true });
    }
  };

  const submitCard = () => {
    const current = snapshot;
    if (!current || !field.value.trim()) return;

    if (mode === "comment") {
      const agentId = targetAgentId;
      if (!agentId) return;
      saveLastAgentId(agentId);
      const text = formatReply(current.source, field.value);
      void run(async () => {
        const owner = await resolveOwner(agentId);
        const outcome = await sendReply(owner.paseo, agentId, text, readSendBehavior());
        if (outcome === "queued") return "Queued behind the current turn.";
      });
      return;
    }

    if (mode === "side") {
      const question = field.value;
      const chosen = sideTarget;
      if (chosen === "new") {
        const refId =
          targetAgentId ?? visibleOpenAgentTabs()[0]?.agentId ?? availableChats[0]?.agentId ?? null;
        void run(async () => {
          const owner = refId ? await resolveOwner(refId) : registry().clients[0];
          if (!owner) throw new Error("No Paseo host is connected.");
          const created = await startFreshChat(owner.paseo, {
            referenceAgentId: refId,
            quote: formatQuote(current.source),
            question,
            filePath: current.filePath,
          });
          owner.openPanel("side-chat", {
            workspaceId: created.workspaceId,
            agentId: created.agentId,
            location: "explorer",
          });
        });
        return;
      }

      saveLastAgentId(chosen);
      void run(async () => {
        const owner = await resolveOwner(chosen);
        const side = await startSideChat(owner.paseo, {
          agentId: chosen,
          quote: formatQuote(current.source),
          question,
          filePath: current.filePath,
        });
        owner.openPanel("side-chat", {
          workspaceId: side.workspaceId,
          agentId: side.agentId,
          location: "explorer",
        });
      });
    }
  };

  const actions: Record<string, () => void> = {
    quote,
    comment: () => openCard("comment"),
    ok: () => sendCanned("ok"),
    explain: () => sendCanned("explain"),
    side: () => openCard("side"),
    "toggle-target": () => setMenuOpen(!menuOpen),
    "new-side-from-menu": () => openCard("side"),
    "new-fresh-from-menu": () => openCard("side", "new"),
    copy,
    cancel: hide,
    submit: submitCard,
  };

  // A press inside the panel must not move the caret, or the page selection is
  // gone by the time the click lands. The slotted field is exempt: it needs focus.
  const onPanelPointerDown: DomListener = (event) => {
    if (event.target !== field) event.preventDefault();
  };
  const onPanelClick: DomListener = (event) => {
    const el = elementOf(event.target);
    const selectSideBtn = el?.closest("button[data-select-side-target]") as DomButton | null;
    if (selectSideBtn) {
      const chosen = selectSideBtn.getAttribute("data-select-side-target");
      if (chosen) {
        sideTarget = chosen;
        if (chosen !== "new") saveLastAgentId(chosen);
        setMenuOpen(false);
        updateTargetUi();
      }
      return;
    }
    const selectChatBtn = el?.closest("button[data-select-chat]") as DomButton | null;
    if (selectChatBtn) {
      const chosen = selectChatBtn.getAttribute("data-select-chat");
      if (chosen) {
        targetAgentId = chosen;
        saveLastAgentId(chosen);
        setMenuOpen(false);
        updateTargetUi();
      }
      return;
    }
    const target = el?.closest("button[data-action]") as DomButton | null;
    const action = target?.getAttribute("data-action");
    if (action && !target!.disabled) actions[action]?.();
  };
  // On the panel, inside the shadow tree: a listener on the host would only ever
  // see the host as the target.
  panel.addEventListener("mousedown", onPanelPointerDown);
  panel.addEventListener("click", onPanelClick);

  const onFieldKeyDown: DomListener = (raw) => {
    const event = raw as DomKeyboardEvent;
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (menuOpen) setMenuOpen(false);
      else hide();
      return;
    }
    if (event.key !== "Enter" || event.shiftKey || event.altKey) return;
    event.preventDefault();
    submitCard();
  };
  field.addEventListener("keydown", onFieldKeyDown);

  const sync = () => {
    pending = 0;
    if (mode === "comment" || mode === "side") return;
    const next = readSnapshot(host);
    if (next && dismissed && sameRange(dismissed, window.getSelection()?.getRangeAt(0))) return;
    dismissed = null;
    if (next) showBar(next);
    else if (mode === "bar") hide();
  };
  const schedule = () => {
    if (pending === 0) pending = window.setTimeout(sync, 0);
  };

  const inside = (event: DomEvent) => event.target !== null && host.contains(event.target);

  const onPointerDown: DomListener = (event) => {
    // Remember which chat the user was interacting with so switching to a
    // Markdown file preselects the chat they just came from.
    const interactedAgentId = agentIdFromEventTarget(event.target);
    if (interactedAgentId) saveLastAgentId(interactedAgentId);

    if (inside(event) || mode === "hidden") return;
    // An unsent comment/question survives a stray click; Escape or Cancel discards it.
    if ((mode === "comment" || mode === "side") && field.value.trim()) {
      if (menuOpen) setMenuOpen(false);
      return;
    }
    const selection = window.getSelection();
    dismissed = selection && selection.rangeCount > 0 ? boundsOf(selection.getRangeAt(0)) : null;
    hide();
  };
  const onPointerUp: DomListener = (event) => {
    if (!inside(event)) schedule();
  };
  const onKeyUp: DomListener = (raw) => {
    const event = raw as DomKeyboardEvent;
    if (event.shiftKey && !inside(event)) schedule();
  };
  const onSelectionChange: DomListener = () => {
    // Show on release, not while dragging; hide as soon as the selection goes.
    if (mode !== "bar") return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) hide();
  };
  const onViewportChange: DomListener = () => {
    if (mode === "bar") schedule();
  };

  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("pointerup", onPointerUp, true);
  document.addEventListener("keyup", onKeyUp, true);
  document.addEventListener("selectionchange", onSelectionChange);
  window.addEventListener("scroll", onViewportChange, true);
  window.addEventListener("resize", onViewportChange);

  return () => {
    window.clearTimeout(pending);
    window.clearTimeout(flashTimer);
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("pointerup", onPointerUp, true);
    document.removeEventListener("keyup", onKeyUp, true);
    document.removeEventListener("selectionchange", onSelectionChange);
    window.removeEventListener("scroll", onViewportChange, true);
    window.removeEventListener("resize", onViewportChange);
    panel.removeEventListener("mousedown", onPanelPointerDown);
    panel.removeEventListener("click", onPanelClick);
    field.removeEventListener("keydown", onFieldKeyDown);
    host.remove();
  };
}
