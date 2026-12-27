/**
 * Sandboxed HTML prototype runtime, theme/token bridge, artboard manifest parser,
 * and cross-sandbox DOM inspection protocol for Continue's Agentic Design Canvas.
 */
import { invoke } from "@tauri-apps/api/core";

export const CANVAS_CHANNEL = "continue-canvas";
export const CANVAS_PROTOCOL_VERSION = 1;
export const MAX_INLINE_PROTOTYPE_BYTES = 512 * 1024;
export const MAX_FILE_PROTOTYPE_BYTES = 2 * 1024 * 1024;
export const MAX_CANVAS_MANIFEST_BYTES = 256 * 1024;
export const MAX_CANVAS_ARTBOARDS = 16;
export const OVERSIZED_BOARD_HTML_ERROR =
  "画板文件超过 2 MiB 上限，无法内联预览，请在右侧画布或源码中查看";

export const SANDBOX_DOCUMENT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";

export type PrototypeFenceKind = "prototype" | "canvas" | "html";

export interface PrototypeFenceMatch {
  kind: PrototypeFenceKind;
  autoPreview: boolean;
  title?: string;
}

export interface HostThemeSnapshot {
  theme: "dark" | "light";
  vars: Record<string, string>;
}

export interface CanvasTokenEntry {
  name: string;
  value: string;
  kind: "color" | "length" | "other";
}

export interface InspectedElementInfo {
  tag: string;
  id?: string;
  designId?: string;
  selector: string;
  text: string;
  htmlSnippet: string;
  rect: { x: number; y: number; width: number; height: number };
  styles: {
    fontFamily: string;
    fontSize: string;
    fontWeight: string;
    lineHeight: string;
    color: string;
    backgroundColor: string;
    borderRadius: string;
    padding: string;
    border: string;
  };
}

export interface ArtboardSpec {
  id: string;
  title: string;
  src?: string;
  html?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  theme?: "dark" | "light" | "inherit";
}

export interface DesignCanvasManifest {
  version: 1;
  title: string;
  designDoc?: string;
  tokens: Record<string, string>;
  artboards: ArtboardSpec[];
}

export type SandboxInboundMessage =
  | {
      channel: typeof CANVAS_CHANNEL;
      version: typeof CANVAS_PROTOCOL_VERSION;
      nonce: string;
      type: "ready";
      title?: string;
      height?: number;
      tokens?: Record<string, string>;
    }
  | {
      channel: typeof CANVAS_CHANNEL;
      version: typeof CANVAS_PROTOCOL_VERSION;
      nonce: string;
      type: "resize";
      height: number;
    }
  | {
      channel: typeof CANVAS_CHANNEL;
      version: typeof CANVAS_PROTOCOL_VERSION;
      nonce: string;
      type: "inspect-result";
      requestId: number;
      element: InspectedElementInfo | null;
    }
  | {
      channel: typeof CANVAS_CHANNEL;
      version: typeof CANVAS_PROTOCOL_VERSION;
      nonce: string;
      type: "runtime-error";
      message: string;
    }
  | {
      channel: typeof CANVAS_CHANNEL;
      version: typeof CANVAS_PROTOCOL_VERSION;
      nonce: string;
      type: "decision";
      text: string;
    }
  | {
      channel: typeof CANVAS_CHANNEL;
      version: typeof CANVAS_PROTOCOL_VERSION;
      nonce: string;
      type: "wheel";
      deltaX: number;
      deltaY: number;
      deltaMode: number;
      ctrlKey: boolean;
      metaKey: boolean;
      anchorX: number;
      anchorY: number;
    };

export type HostOutboundMessage =
  | {
      channel: typeof CANVAS_CHANNEL;
      version: typeof CANVAS_PROTOCOL_VERSION;
      nonce: string;
      type: "theme";
      theme: "dark" | "light";
      vars: Record<string, string>;
    }
  | {
      channel: typeof CANVAS_CHANNEL;
      version: typeof CANVAS_PROTOCOL_VERSION;
      nonce: string;
      type: "tokens";
      tokens: Record<string, string>;
    }
  | {
      channel: typeof CANVAS_CHANNEL;
      version: typeof CANVAS_PROTOCOL_VERSION;
      nonce: string;
      type: "inspect-at";
      requestId: number;
      x: number;
      y: number;
    }
  | {
      channel: typeof CANVAS_CHANNEL;
      version: typeof CANVAS_PROTOCOL_VERSION;
      nonce: string;
      type: "clear-inspect";
    };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

export type HostOutboundPayload = DistributiveOmit<
  HostOutboundMessage,
  "channel" | "version" | "nonce"
>;

const THEME_VAR_KEYS = [
  "--font-ui",
  "--font-content",
  "--font-code",
  "--weight-ui",
  "--weight-content",
  "--weight-content-emphasis",
  "--text-xs",
  "--text-sm",
  "--text-md",
  "--text-lg",
  "--text-body",
  "--leading-ui",
  "--leading-content",
  "--color-shell",
  "--color-canvas",
  "--color-sidebar",
  "--color-surface",
  "--color-card",
  "--color-elevated",
  "--color-well",
  "--color-control-bg",
  "--color-input",
  "--color-text",
  "--color-text-strong",
  "--color-text-secondary",
  "--color-text-muted",
  "--color-text-faint",
  "--color-border-subtle",
  "--color-border",
  "--color-border-strong",
  "--color-hover",
  "--color-selected",
  "--color-primary",
  "--color-on-primary",
  "--color-brand",
  "--color-brand-soft",
  "--color-brand-text",
  "--color-action",
  "--color-on-action",
  "--color-btn-bg",
  "--color-btn-hover",
  "--color-code-inline-bg",
  "--color-code-inline-fg",
  "--color-code-inline-border",
  "--color-success",
  "--color-warning",
  "--color-danger",
  "--radius-panel",
  "--radius-card",
  "--radius-control",
  "--radius-badge",
  "--radius-pill",
] as const;

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const LENGTH_VALUE_RE = /^-?\d+(?:\.\d+)?(?:px|rem|em|%)$/;

export function isPrototypeHtmlFile(path: string): boolean {
  return /\.(?:html?|xhtml)$/i.test(path.trim());
}

export function isDesignCanvasFile(path: string): boolean {
  return /\.canvas\.json$/i.test(path.trim());
}

export function isDesignDocFile(path: string): boolean {
  const base = path.trim().split("/").filter(Boolean).at(-1) ?? "";
  return /^design\.md$/i.test(base);
}

export function isCanvasOpenableFile(path: string): boolean {
  return isPrototypeHtmlFile(path) || isDesignCanvasFile(path);
}

/** Human-friendly tab title fallback from a filename (`proto-15-subbar.html` -> `Proto 15 Subbar`). */
export function formatDesignTitleFromPath(path: string): string {
  const withoutSuffix = path.split(/[?#]/, 1)[0] ?? path;
  const base = withoutSuffix.split("/").filter(Boolean).at(-1) ?? withoutSuffix;
  const stem = base
    .replace(/\.canvas\.json$/i, "")
    .replace(/\.(?:html?|xhtml)$/i, "")
    .replace(/[-_]+/g, " ")
    .trim();
  if (!stem) return base || "设计画布";
  return stem
    .split(/\s+/)
    .map((word) =>
      /^[a-z]/.test(word) ? word[0].toUpperCase() + word.slice(1) : word,
    )
    .join(" ");
}

/** Parse optional `title="..."` or `title='...'` attribute from Markdown code fence meta. */
function parseFenceTitle(meta?: string): string | undefined {
  if (!meta) return undefined;
  const quoted = meta.match(/\btitle\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
  const raw = (quoted?.[1] ?? quoted?.[2])?.trim();
  if (!raw) return undefined;
  return raw.slice(0, 120);
}

/**
 * Identify interactive prototype and design canvas Markdown fenced code blocks.
 * Plain `html` fences keep normal source presentation with an opt-in preview toggle;
 * explicit `prototype`, `html preview`, `html prototype`, and `canvas` fences auto-preview.
 */
export function detectPrototypeFence(
  raw: string,
  language?: string,
  meta?: string,
): PrototypeFenceMatch | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lang = (language ?? "").trim().toLowerCase();
  const metaLower = (meta ?? "").trim().toLowerCase();
  const title = parseFenceTitle(meta);

  if (lang === "prototype" || lang === "preview" || lang === "html-preview") {
    return { kind: "prototype", autoPreview: true, title };
  }
  if (lang === "canvas" || lang === "design-canvas") {
    return { kind: "canvas", autoPreview: true, title };
  }
  if (lang === "html" || lang === "htm") {
    const metaTokens = metaLower.split(/\s+/).filter(Boolean);
    const autoPreview = metaTokens.some(
      (token) =>
        token === "preview" ||
        token === "prototype" ||
        token === "interactive" ||
        token === "canvas",
    );
    return { kind: autoPreview ? "prototype" : "html", autoPreview, title };
  }
  return null;
}

/** Heuristic guard so streaming fences do not thrash the sandbox iframe on every token. */
export function isPrototypeSourceLikelyComplete(
  raw: string,
  options?: { fenceClosed?: boolean },
): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const fenceClosed = options?.fenceClosed === true;
  const lower = trimmed.toLowerCase();

  let hasHtmlOpen = false;
  let hasHtmlClose = false;
  let hasBodyOpen = false;
  let hasBodyClose = false;

  const isTagBoundary = (ch: string | undefined) => !ch || /[\s/>]/.test(ch);

  let i = 0;
  while (i < lower.length) {
    const lt = lower.indexOf("<", i);
    if (lt === -1) break;

    if (lower.startsWith("<!--", lt)) {
      const commentEnd = lower.indexOf("-->", lt + 4);
      if (commentEnd === -1) {
        return fenceClosed;
      }
      i = commentEnd + 3;
      continue;
    }

    if (lower.startsWith("<script", lt) && isTagBoundary(lower[lt + 7])) {
      const openEnd = lower.indexOf(">", lt + 7);
      if (openEnd === -1) return false;
      const closeMatch = /<\/script\s*>/i.exec(lower.slice(openEnd + 1));
      if (!closeMatch) return false;
      i = openEnd + 1 + closeMatch.index + closeMatch[0].length;
      continue;
    }

    if (lower.startsWith("<style", lt) && isTagBoundary(lower[lt + 6])) {
      const openEnd = lower.indexOf(">", lt + 6);
      if (openEnd === -1) return false;
      const closeMatch = /<\/style\s*>/i.exec(lower.slice(openEnd + 1));
      if (!closeMatch) return false;
      i = openEnd + 1 + closeMatch.index + closeMatch[0].length;
      continue;
    }

    if (lower.startsWith("<html", lt) && isTagBoundary(lower[lt + 5])) {
      hasHtmlOpen = true;
    } else if (lower.startsWith("</html", lt) && isTagBoundary(lower[lt + 6])) {
      hasHtmlClose = true;
    } else if (lower.startsWith("<body", lt) && isTagBoundary(lower[lt + 5])) {
      hasBodyOpen = true;
    } else if (lower.startsWith("</body", lt) && isTagBoundary(lower[lt + 6])) {
      hasBodyClose = true;
    }

    i = lt + 1;
  }

  if (fenceClosed) {
    return true;
  }
  if (hasHtmlOpen && !hasHtmlClose) return false;
  if (hasBodyOpen && !hasBodyClose) return false;
  // While streaming an unclosed fence, require a closing tag at the end to avoid mid-tag thrash.
  return />\s*$/.test(trimmed);
}

/** Extract `<title>...</title>` from HTML source without executing scripts. */
export function extractHtmlTitle(html: string): string | undefined {
  const match = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (!match) return undefined;
  const cleaned = match[1]
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned ? cleaned.slice(0, 120) : undefined;
}

/** Classify a CSS custom property value so Token Studio renders ColorField vs Slider vs TextInput. */
export function classifyTokenValue(value: string): CanvasTokenEntry["kind"] {
  const trimmed = value.trim();
  if (HEX_COLOR_RE.test(trimmed)) return "color";
  if (LENGTH_VALUE_RE.test(trimmed)) return "length";
  return "other";
}

/** Normalize 3-digit hex (`#abc`) to 6-digit `#aabbcc` for ColorField compatibility. */
export function normalizeHexColor(value: string): string | null {
  const trimmed = value.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const [, r, g, b] = trimmed;
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  if (/^#[0-9a-fA-F]{8}$/.test(trimmed))
    return trimmed.slice(0, 7).toLowerCase();
  return null;
}

/** Extract author-declared CSS custom properties from `<style>` blocks in HTML source. */
export function extractCssCustomProperties(
  html: string,
): Record<string, string> {
  const tokens: Record<string, string> = {};
  const styleBlocks = html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi);
  for (const match of styleBlocks) {
    const css = match[1];
    for (const decl of css.matchAll(
      /(--[a-zA-Z0-9_-]{2,64})\s*:\s*([^;{}\n]{1,120});/g,
    )) {
      const name = decl[1].trim();
      const val = decl[2].trim();
      if (!val || val.includes("var(") || tokens[name] !== undefined) continue;
      tokens[name] = val;
      if (Object.keys(tokens).length >= 48) return tokens;
    }
  }
  return tokens;
}

/** Read current Continue theme variables from `document.documentElement`. */
export function readHostThemeSnapshot(): HostThemeSnapshot {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return { theme: "dark", vars: {} };
  }
  const root = document.documentElement;
  const theme = root.dataset.theme === "light" ? "light" : "dark";
  const computed = window.getComputedStyle(root);
  const vars: Record<string, string> = {};
  for (const key of THEME_VAR_KEYS) {
    const val = computed.getPropertyValue(key).trim();
    if (val) vars[key] = val;
  }
  return { theme, vars };
}

const DANGEROUS_CSS_VALUE_RE = /[{}<>;"\r\n]|\/\*|\*\/|url\s*\(|@import/i;

function hasUncommentedHtmlTag(html: string): boolean {
  return /<html\b/i.test(html.replace(/<!--[\s\S]*?-->/g, ""));
}

/**
 * Remove author tags that could weaken CSP, redirect the sandbox, or rewrite base URLs.
 * Prefers HTML5 `DOMParser` when available so quoted `>` inside attributes or HTML comments
 * cannot spoof tag boundaries; falls back to conservative regex stripping outside DOM environments.
 */
export function stripDangerousMetaTags(html: string): string {
  if (typeof DOMParser !== "undefined" && /<(?:meta|base)\b/i.test(html)) {
    try {
      const parsed = new DOMParser().parseFromString(html, "text/html");
      for (const meta of Array.from(
        parsed.querySelectorAll("meta[http-equiv]"),
      )) {
        const equiv = (meta.getAttribute("http-equiv") ?? "").toLowerCase();
        if (
          equiv.includes("content-security-policy") ||
          equiv.includes("refresh")
        ) {
          meta.remove();
        }
      }
      for (const base of Array.from(parsed.querySelectorAll("base"))) {
        base.remove();
      }
      if (hasUncommentedHtmlTag(html)) {
        return `<!doctype html>${parsed.documentElement.outerHTML}`;
      }
      const headHtml = parsed.head?.innerHTML ?? "";
      const bodyHtml = parsed.body?.innerHTML ?? "";
      return `${headHtml}${bodyHtml}`;
    } catch {
      // Fall through to regex sanitization below.
    }
  }
  return html
    .replace(
      /<meta\b(?:[^>"']|"[^"]*"|'[^']*')*http-equiv\s*=\s*(?:"[^"]*(?:content-security-policy|refresh)[^"]*"|'[^']*(?:content-security-policy|refresh)[^']*'|[^\s>]*?(?:content-security-policy|refresh)[^\s>]*)(?:[^>"']|"[^"]*"|'[^']*')*>/gi,
      "",
    )
    .replace(/<base\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, "");
}

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
}

function sanitizeTokenMap(
  vars: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!vars) return out;
  for (const [key, value] of Object.entries(vars)) {
    if (
      /^--[a-zA-Z0-9_-]{1,64}$/.test(key) &&
      typeof value === "string" &&
      value.trim().length > 0 &&
      value.length <= 256 &&
      !DANGEROUS_CSS_VALUE_RE.test(value)
    ) {
      out[key] = value.trim();
    }
  }
  return out;
}

function formatCssVarsBlock(vars: Record<string, string>): string {
  return Object.entries(sanitizeTokenMap(vars))
    .map(([key, value]) => `${key}:${value};`)
    .join("");
}

/**
 * Wrap raw HTML (full document or fragment) in Continue's strict sandbox shell:
 * - Forces strict offline CSP at the top of `<head>`
 * - Injects Continue's theme variables + optional token overrides
 * - Installs the nonce-authenticated `continue-canvas` bridge:
 *   - ResizeObserver auto-height reporting (inline cards)
 *   - Runtime error capture
 *   - Live theme & token updates
 *   - Cross-sandbox DOM element picking (`inspect-at` -> `inspect-result`)
 *   - Explicit `window.continuePreview.sendDecision(text)` draft staging
 */
export function buildSandboxedPrototypeDocument(options: {
  html: string;
  nonce: string;
  theme: HostThemeSnapshot;
  mode: "inline" | "workspace";
  tokenOverrides?: Record<string, string>;
  forcedTheme?: "dark" | "light";
  forwardWheel?: boolean;
  initialSearch?: string;
  initialHash?: string;
}): string {
  const sanitized = stripDangerousMetaTags(options.html);
  const effectiveTheme = options.forcedTheme ?? options.theme.theme;
  const hostVarsCss = formatCssVarsBlock(options.theme.vars);
  const initialOverrides = sanitizeTokenMap(options.tokenOverrides);
  const overrideVarsCss = formatCssVarsBlock(initialOverrides);
  const isInline = options.mode === "inline";
  const safeInitialSearch = sanitizeUrlSearch(options.initialSearch);
  const safeInitialHash = sanitizeUrlHash(options.initialHash);

  const baseCss = [
    `:root{color-scheme:${effectiveTheme};${hostVarsCss}}`,
    overrideVarsCss ? `:root{${overrideVarsCss}}` : "",
    isInline
      ? "html,body{margin:0;height:auto !important;min-height:0 !important;overflow-x:hidden;background:transparent;}"
      : "html,body{margin:0;min-height:100%;}",
    isInline
      ? `body{color:var(--color-text,inherit);background:transparent;font-family:var(--font-ui,-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif);font-size:var(--text-body,14px);line-height:var(--leading-content,1.65);}`
      : `body{color:var(--color-text,inherit);background:var(--color-canvas,transparent);font-family:var(--font-ui,-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif);}`,
  ]
    .filter(Boolean)
    .join("");

  const bridgeScript = `(function(){
var CH=${escapeScriptJson(CANVAS_CHANNEL)};
var VER=${CANVAS_PROTOCOL_VERSION};
var NONCE=${escapeScriptJson(options.nonce)};
var IS_INLINE=${isInline ? "true" : "false"};
var FORWARD_WHEEL=${options.forwardWheel === true ? "true" : "false"};
var INIT_TOKENS=${escapeScriptJson(initialOverrides)};
var INIT_SEARCH=${escapeScriptJson(safeInitialSearch)};
var INIT_HASH=${escapeScriptJson(safeInitialHash)};
var parentPost=window.parent&&typeof window.parent.postMessage==="function"?window.parent.postMessage.bind(window.parent):null;
if(document.currentScript&&document.currentScript.parentNode){try{document.currentScript.parentNode.removeChild(document.currentScript);}catch(_){}}
var lastH=0,resizeTicks=0,tickStart=Date.now(),raf=0;
function post(msg){
  try{if(!parentPost)return;msg.channel=CH;msg.version=VER;msg.nonce=NONCE;parentPost(msg,"*");}catch(_){}
}
function measureHeight(){
  var b=document.body,d=document.documentElement;
  if(!b||!d)return 0;
  var cs=window.getComputedStyle(b);
  var pb=parseFloat(cs.paddingBottom)||0;
  var mb=parseFloat(cs.marginBottom)||0;
  var maxBottom=0;
  var children=b.children;
  for(var i=0;i<children.length;i++){
    var el=children[i];
    if(el.tagName==="SCRIPT"||el.tagName==="STYLE")continue;
    var r=el.getBoundingClientRect();
    if(r.height>0&&r.bottom>maxBottom)maxBottom=r.bottom;
  }
  if(maxBottom>0){
    return Math.max(0,Math.ceil(maxBottom+pb+mb));
  }
  return Math.max(0,Math.ceil(Math.max(b.scrollHeight,b.offsetHeight,d.scrollHeight)));
}
function emitResize(){
  if(!IS_INLINE)return;
  var now=Date.now();
  if(now-tickStart>1000){tickStart=now;resizeTicks=0;}
  if(resizeTicks>24)return;
  var h=measureHeight();
  if(h>0&&Math.abs(h-lastH)>2){lastH=h;resizeTicks++;post({type:"resize",height:h});}
}
function scheduleResize(){
  if(!IS_INLINE||raf)return;
  raf=requestAnimationFrame(function(){raf=0;emitResize();});
}
function collectTokens(){
  var out={},count=0;
  try{
    var sheets=document.styleSheets||[];
    for(var s=0;s<sheets.length;s++){
      var owner=sheets[s].ownerNode;
      if(owner&&owner.id==="__continue_theme__")continue;
      var rules;try{rules=sheets[s].cssRules;}catch(_){continue;}
      if(!rules)continue;
      for(var r=0;r<rules.length;r++){
        var rule=rules[r];
        if(!rule||!rule.style)continue;
        for(var p=0;p<rule.style.length;p++){
          var prop=rule.style[p];
          if(prop&&prop.indexOf("--")===0&&out[prop]===undefined){
            var v=rule.style.getPropertyValue(prop).trim();
            if(v&&v.indexOf("var(")===-1){out[prop]=v;count++;if(count>=48)return out;}
          }
        }
      }
    }
  }catch(_){}
  return out;
}
function buildSelector(el){
  if(!el||el.nodeType!==1)return "";
  if(el.getAttribute("data-design-id"))return '[data-design-id="'+el.getAttribute("data-design-id").replace(/"/g,'\\"')+'"]';
  if(el.id)return "#"+el.id;
  var parts=[],cur=el,depth=0;
  while(cur&&cur.nodeType===1&&cur!==document.body&&cur!==document.documentElement&&depth<4){
    var seg=cur.tagName.toLowerCase();
    if(cur.id){parts.unshift("#"+cur.id);break;}
    var cls=(typeof cur.className==="string"?cur.className:"").trim().split(/\\s+/).filter(Boolean).slice(0,2);
    if(cls.length)seg+="."+cls.join(".");
    else if(cur.parentElement){
      var same=0,idx=1,sibs=cur.parentElement.children;
      for(var i=0;i<sibs.length;i++){
        if(sibs[i].tagName===cur.tagName){same++;if(sibs[i]===cur)idx=same;}
      }
      if(same>1)seg+=":nth-of-type("+idx+")";
    }
    parts.unshift(seg);
    cur=cur.parentElement;depth++;
  }
  return parts.join(" > ")||el.tagName.toLowerCase();
}
function inspectAt(x,y){
  var el=document.elementFromPoint(x,y);
  if(!el||el===document.documentElement||el===document.body)return null;
  var rect=el.getBoundingClientRect();
  var cs=window.getComputedStyle(el);
  var rawText=(el.innerText||el.textContent||"").replace(/\\s+/g," ").trim().slice(0,140);
  var snippet=(el.outerHTML||"").replace(/\\s+/g," ").trim().slice(0,260);
  return {
    tag:el.tagName.toLowerCase(),
    id:el.id||undefined,
    designId:el.getAttribute("data-design-id")||undefined,
    selector:buildSelector(el),
    text:rawText,
    htmlSnippet:snippet,
    rect:{x:Math.round(rect.left),y:Math.round(rect.top),width:Math.round(rect.width),height:Math.round(rect.height)},
    styles:{
      fontFamily:(cs.fontFamily||"").slice(0,80),
      fontSize:cs.fontSize||"",
      fontWeight:cs.fontWeight||"",
      lineHeight:cs.lineHeight||"",
      color:cs.color||"",
      backgroundColor:cs.backgroundColor||"",
      borderRadius:cs.borderRadius||"",
      padding:cs.padding||"",
      border:cs.border||""
    }
  };
}
if(!window.location.hash&&INIT_HASH){try{window.location.hash=INIT_HASH;}catch(_){}}
var effectiveSearch=window.location.search||INIT_SEARCH;
var effectiveHash=window.location.hash||INIT_HASH;
var parsedParams={};
if(effectiveSearch&&typeof URLSearchParams!=="undefined"){
  try{new URLSearchParams(effectiveSearch).forEach(function(v,k){if(parsedParams[k]===undefined)parsedParams[k]=v;});}catch(_){}
}
window.continuePreview={
  sendDecision:function(text){
    if(typeof text==="string"&&text.trim()){post({type:"decision",text:text.trim().slice(0,4000)});}
  },
  search:effectiveSearch,
  hash:effectiveHash,
  params:parsedParams
};
window.addEventListener("error",function(e){
  post({type:"runtime-error",message:String((e&&e.message)||"Prototype script error").slice(0,512)});
});
window.addEventListener("unhandledrejection",function(e){
  var reason=e&&e.reason?(e.reason.message||String(e.reason)):"Unhandled rejection";
  post({type:"runtime-error",message:String(reason).slice(0,512)});
});
if(FORWARD_WHEEL){
  function canScrollInDirection(node,axis,delta,isRoot){
    if(!node||delta===0)return false;
    var vertical=axis==="y";
    if(!isRoot){
      var style=window.getComputedStyle(node);
      var overflow=vertical?style.overflowY:style.overflowX;
      if(!/auto|scroll/.test(overflow))return false;
    }
    var size=vertical?node.clientHeight:node.clientWidth;
    var scrollSize=vertical?node.scrollHeight:node.scrollWidth;
    var offset=vertical?node.scrollTop:node.scrollLeft;
    if(scrollSize<=size+1)return false;
    var atStart=offset<=0;
    var atEnd=offset+size>=scrollSize-1;
    return delta<0?!atStart:!atEnd;
  }
  function canScrollWheel(target,deltaX,deltaY){
    var node=target&&target.nodeType===1?target:target&&target.parentElement;
    while(node&&node!==document.documentElement){
      if(canScrollInDirection(node,"y",deltaY,false)||canScrollInDirection(node,"x",deltaX,false))return true;
      node=node.parentElement;
    }
    var root=document.scrollingElement||document.documentElement;
    return canScrollInDirection(root,"y",deltaY,true)||canScrollInDirection(root,"x",deltaX,true);
  }
  window.addEventListener("wheel",function(e){
    if(!e||e.defaultPrevented||(!e.deltaY&&!e.deltaX))return;
    if(!e.ctrlKey&&!e.metaKey&&canScrollWheel(e.target,e.deltaX,e.deltaY))return;
    e.preventDefault();
    post({
      type:"wheel",
      deltaX:e.deltaX||0,
      deltaY:e.deltaY||0,
      deltaMode:e.deltaMode||0,
      ctrlKey:!!e.ctrlKey,
      metaKey:!!e.metaKey,
      anchorX:Math.max(0,Math.min(1,e.clientX/(window.innerWidth||1))),
      anchorY:Math.max(0,Math.min(1,e.clientY/(window.innerHeight||1)))
    });
  },{passive:false});
}
  var appliedTokens={};
  function applyTokenOverrides(nextTokens){
    var prevKeys=Object.keys(appliedTokens);
    for(var pk=0;pk<prevKeys.length;pk++){
      var prevName=prevKeys[pk];
      if(!nextTokens||nextTokens[prevName]===undefined){
        document.documentElement.style.removeProperty(prevName);
        delete appliedTokens[prevName];
      }
    }
    if(!nextTokens||typeof nextTokens!=="object")return;
    var tk=Object.keys(nextTokens);
    for(var j=0;j<tk.length;j++){
      var name=tk[j];
      if(/^--[a-zA-Z0-9_-]{1,64}$/.test(name)&&typeof nextTokens[name]==="string"){
        if(nextTokens[name]===""){document.documentElement.style.removeProperty(name);delete appliedTokens[name];}
        else{document.documentElement.style.setProperty(name,nextTokens[name]);appliedTokens[name]=nextTokens[name];}
      }
    }
  }
  applyTokenOverrides(INIT_TOKENS);
  window.addEventListener("message",function(e){
  var d=e&&e.data;
  if(!d||d.channel!==CH||d.version!==VER||d.nonce!==NONCE)return;
  if(d.type==="theme"){
    if(d.theme==="dark"||d.theme==="light"){
      document.documentElement.dataset.theme=d.theme;
      document.documentElement.style.colorScheme=d.theme;
    }
    if(d.vars&&typeof d.vars==="object"){
      var keys=Object.keys(d.vars);
      for(var i=0;i<keys.length;i++){
        var k=keys[i];
        if(/^--[a-zA-Z0-9_-]{1,64}$/.test(k)&&typeof d.vars[k]==="string"){
          document.documentElement.style.setProperty(k,d.vars[k]);
        }
      }
    }
    scheduleResize();
  }else if(d.type==="tokens"&&d.tokens&&typeof d.tokens==="object"){
    applyTokenOverrides(d.tokens);
    scheduleResize();
  }else if(d.type==="inspect-at"&&typeof d.x==="number"&&typeof d.y==="number"){
    post({type:"inspect-result",requestId:d.requestId||0,element:inspectAt(d.x,d.y)});
  }
});
function onReady(){
  post({type:"ready",title:(document.title||"").trim().slice(0,120)||undefined,height:measureHeight(),tokens:collectTokens()});
  emitResize();
  if(IS_INLINE&&typeof ResizeObserver!=="undefined"&&document.body){
    var ro=new ResizeObserver(scheduleResize);
    ro.observe(document.body);
    ro.observe(document.documentElement);
  }
  if(IS_INLINE&&typeof MutationObserver!=="undefined"&&document.body){
    var mo=new MutationObserver(scheduleResize);
    mo.observe(document.body,{childList:true,subtree:true,attributes:true});
  }
}
if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",onReady,{once:true});}
else{onReady();}
window.addEventListener("load",function(){emitResize();});
})();`;

  const headInject = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${SANDBOX_DOCUMENT_CSP}"><meta name="viewport" content="width=device-width, initial-scale=1"><style id="__continue_theme__">${baseCss}</style><script id="__continue_bridge__">${bridgeScript}</script>`;

  // Full HTML document path: prefer HTML5 DOMParser so HTML comments like `<!-- <head> -->`
  // cannot spoof head injection; use replacer functions (never raw `$`-expanded replacement strings).
  if (hasUncommentedHtmlTag(sanitized)) {
    if (typeof DOMParser !== "undefined") {
      try {
        const parsed = new DOMParser().parseFromString(sanitized, "text/html");
        if (!parsed.documentElement.hasAttribute("data-theme")) {
          parsed.documentElement.setAttribute("data-theme", effectiveTheme);
        }
        const head =
          parsed.head ??
          parsed.documentElement.insertBefore(
            parsed.createElement("head"),
            parsed.documentElement.firstChild,
          );
        const template = parsed.createElement("template");
        template.innerHTML = headInject;
        head.insertBefore(template.content, head.firstChild);
        return `<!doctype html>${parsed.documentElement.outerHTML}`;
      } catch {
        // Fall through to safe replacer-function injection below.
      }
    }
    // Strip leading HTML comments so `<!-- <head> -->` cannot hijack injection outside DOM environments.
    let doc = sanitized.replace(/<!--[\s\S]*?-->/g, "");
    if (!/\bdata-theme\s*=/i.test(doc.match(/<html\b[^>]*>/i)?.[0] ?? "")) {
      doc = doc.replace(
        /<html\b([^>]*)>/i,
        (_m, attrs: string) => `<html${attrs} data-theme="${effectiveTheme}">`,
      );
    }
    if (/<head\b[^>]*>/i.test(doc)) {
      return doc.replace(
        /<head\b([^>]*)>/i,
        (_m, attrs: string) => `<head${attrs}>${headInject}`,
      );
    }
    if (/<body\b[^>]*>/i.test(doc)) {
      return doc.replace(/<body\b/i, () => `<head>${headInject}</head><body`);
    }
    return doc.replace(
      /<html\b([^>]*)>/i,
      (_m, attrs: string) => `<html${attrs}><head>${headInject}</head>`,
    );
  }

  return `<!doctype html><html data-theme="${effectiveTheme}"><head>${headInject}</head><body>${sanitized}</body></html>`;
}

function sanitizeInspectedElement(raw: unknown): InspectedElementInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const el = raw as Record<string, unknown>;
  if (typeof el.tag !== "string" || typeof el.selector !== "string")
    return null;
  const rect = el.rect as Record<string, unknown> | null | undefined;
  if (
    !rect ||
    typeof rect !== "object" ||
    typeof rect.x !== "number" ||
    !Number.isFinite(rect.x) ||
    typeof rect.y !== "number" ||
    !Number.isFinite(rect.y) ||
    typeof rect.width !== "number" ||
    !Number.isFinite(rect.width) ||
    typeof rect.height !== "number" ||
    !Number.isFinite(rect.height)
  ) {
    return null;
  }
  const styles =
    el.styles && typeof el.styles === "object"
      ? (el.styles as Record<string, unknown>)
      : {};
  const str = (v: unknown, max: number) =>
    typeof v === "string" ? v.slice(0, max) : "";
  return {
    tag: el.tag.slice(0, 64),
    id: typeof el.id === "string" ? el.id.slice(0, 120) : undefined,
    designId:
      typeof el.designId === "string" ? el.designId.slice(0, 120) : undefined,
    selector: el.selector.slice(0, 240),
    text: str(el.text, 200),
    htmlSnippet: str(el.htmlSnippet, 320),
    rect: {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.max(0, Math.round(rect.width)),
      height: Math.max(0, Math.round(rect.height)),
    },
    styles: {
      fontFamily: str(styles.fontFamily, 80),
      fontSize: str(styles.fontSize, 32),
      fontWeight: str(styles.fontWeight, 32),
      lineHeight: str(styles.lineHeight, 32),
      color: str(styles.color, 64),
      backgroundColor: str(styles.backgroundColor, 64),
      borderRadius: str(styles.borderRadius, 48),
      padding: str(styles.padding, 64),
      border: str(styles.border, 80),
    },
  };
}

/** Verify an inbound postMessage envelope came from the expected sandbox iframe + nonce. */
export function parseSandboxMessage(
  event: MessageEvent,
  expectedSource: Window | null | undefined,
  expectedNonce: string,
): SandboxInboundMessage | null {
  if (!expectedSource || event.source !== expectedSource) return null;
  const data = event.data as Record<string, unknown> | null | undefined;
  if (!data || typeof data !== "object") return null;
  if (
    data.channel !== CANVAS_CHANNEL ||
    data.version !== CANVAS_PROTOCOL_VERSION ||
    data.nonce !== expectedNonce ||
    typeof data.type !== "string"
  ) {
    return null;
  }
  switch (data.type) {
    case "ready": {
      const tokens: Record<string, string> = {};
      if (data.tokens && typeof data.tokens === "object") {
        for (const [k, v] of Object.entries(
          data.tokens as Record<string, unknown>,
        )) {
          if (
            /^--[a-zA-Z0-9_-]{1,64}$/.test(k) &&
            typeof v === "string" &&
            v.length <= 120
          ) {
            tokens[k] = v;
          }
        }
      }
      return {
        channel: CANVAS_CHANNEL,
        version: CANVAS_PROTOCOL_VERSION,
        nonce: expectedNonce,
        type: "ready",
        title:
          typeof data.title === "string" ? data.title.slice(0, 120) : undefined,
        height:
          typeof data.height === "number" && Number.isFinite(data.height)
            ? data.height
            : undefined,
        tokens,
      };
    }
    case "resize":
      if (typeof data.height !== "number" || !Number.isFinite(data.height))
        return null;
      return {
        channel: CANVAS_CHANNEL,
        version: CANVAS_PROTOCOL_VERSION,
        nonce: expectedNonce,
        type: "resize",
        height: data.height,
      };
    case "inspect-result":
      return {
        channel: CANVAS_CHANNEL,
        version: CANVAS_PROTOCOL_VERSION,
        nonce: expectedNonce,
        type: "inspect-result",
        requestId: typeof data.requestId === "number" ? data.requestId : 0,
        element: sanitizeInspectedElement(data.element),
      };
    case "runtime-error":
      return {
        channel: CANVAS_CHANNEL,
        version: CANVAS_PROTOCOL_VERSION,
        nonce: expectedNonce,
        type: "runtime-error",
        message:
          typeof data.message === "string"
            ? data.message.slice(0, 512)
            : "原型运行出错",
      };
    case "decision":
      if (typeof data.text !== "string" || !data.text.trim()) return null;
      return {
        channel: CANVAS_CHANNEL,
        version: CANVAS_PROTOCOL_VERSION,
        nonce: expectedNonce,
        type: "decision",
        text: data.text.trim().slice(0, 4000),
      };
    case "wheel": {
      if (
        typeof data.deltaX !== "number" ||
        !Number.isFinite(data.deltaX) ||
        typeof data.deltaY !== "number" ||
        !Number.isFinite(data.deltaY) ||
        typeof data.deltaMode !== "number" ||
        !Number.isFinite(data.deltaMode) ||
        typeof data.anchorX !== "number" ||
        !Number.isFinite(data.anchorX) ||
        typeof data.anchorY !== "number" ||
        !Number.isFinite(data.anchorY) ||
        typeof data.ctrlKey !== "boolean" ||
        typeof data.metaKey !== "boolean"
      ) {
        return null;
      }
      return {
        channel: CANVAS_CHANNEL,
        version: CANVAS_PROTOCOL_VERSION,
        nonce: expectedNonce,
        type: "wheel",
        deltaX: Math.max(-1000, Math.min(1000, data.deltaX)),
        deltaY: Math.max(-1000, Math.min(1000, data.deltaY)),
        deltaMode:
          data.deltaMode === 1 || data.deltaMode === 2 ? data.deltaMode : 0,
        ctrlKey: data.ctrlKey,
        metaKey: data.metaKey,
        anchorX: Math.max(0, Math.min(1, data.anchorX)),
        anchorY: Math.max(0, Math.min(1, data.anchorY)),
      };
    }
    default:
      return null;
  }
}

function clampArtboardDimension(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.round(Math.min(max, Math.max(min, value)));
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export interface ParsedManifestSrcTarget {
  /** Normalized project-relative file path without `?query` or `#hash`. */
  path: string;
  /** Leading `?query` string (or empty string if absent). */
  search: string;
  /** Leading `#hash` fragment (or empty string if absent). */
  hash: string;
}

function sanitizeUrlSearch(value?: string): string {
  if (!value) return "";
  const trimmed = value.trim();
  if (
    !trimmed.startsWith("?") ||
    trimmed.length <= 1 ||
    trimmed.length > 512 ||
    trimmed.includes("#") ||
    CONTROL_CHAR_RE.test(trimmed)
  ) {
    return "";
  }
  return trimmed;
}

function sanitizeUrlHash(value?: string): string {
  if (!value) return "";
  const trimmed = value.trim();
  if (
    !trimmed.startsWith("#") ||
    trimmed.length <= 1 ||
    trimmed.length > 512 ||
    CONTROL_CHAR_RE.test(trimmed)
  ) {
    return "";
  }
  return trimmed;
}

/**
 * Resolve a manifest-relative `src` target into a safe project-relative file path plus optional
 * `?query` and `#hash` view parameters (rejects `..` escape, absolute paths, URI schemes, and
 * control characters).
 */
export function parseManifestSrcTarget(
  manifestPath: string | undefined,
  rawTarget: string,
): ParsedManifestSrcTarget | null {
  const trimmed = rawTarget.trim();
  if (!trimmed || trimmed.length > 1024 || CONTROL_CHAR_RE.test(trimmed)) {
    return null;
  }
  const hashIdx = trimmed.indexOf("#");
  const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const rawHash = hashIdx >= 0 ? trimmed.slice(hashIdx) : "";
  const queryIdx = beforeHash.indexOf("?");
  const rawPath = (queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash)
    .trim()
    .replace(/\\/g, "/");
  const rawSearch = queryIdx >= 0 ? beforeHash.slice(queryIdx) : "";
  if (
    !rawPath ||
    rawPath.startsWith("/") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawPath) ||
    rawPath.length > 512 ||
    rawSearch.length > 512 ||
    rawHash.length > 512
  ) {
    return null;
  }
  const baseParts = manifestPath
    ? manifestPath
        .replace(/^\/+|\/+$/g, "")
        .split("/")
        .slice(0, -1)
    : [];
  const out = [...baseParts];
  for (const seg of rawPath.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(seg);
  }
  if (out.length === 0) return null;
  return {
    path: out.join("/"),
    search: rawSearch.length > 1 ? rawSearch : "",
    hash: rawHash.length > 1 ? rawHash : "",
  };
}

/** Resolve a manifest-relative path safely within the project root (rejects `..` escape and absolute paths). */
export function resolveManifestRelativePath(
  manifestPath: string | undefined,
  rawTarget: string,
): string | null {
  return parseManifestSrcTarget(manifestPath, rawTarget)?.path ?? null;
}

/** Validate and normalize a `*.canvas.json` or inline ```canvas manifest. */
export function parseDesignCanvasManifest(
  rawJson: string,
  fallbackTitle = "设计画布",
  options?: { requireExplicitVersion?: boolean },
): { manifest?: DesignCanvasManifest; error?: string } {
  if (new TextEncoder().encode(rawJson).length > MAX_CANVAS_MANIFEST_BYTES) {
    return { error: "画布清单超出 256 KiB 上限" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (cause) {
    return {
      error: `画布 JSON 解析失败：${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: "画布清单格式无效：根节点必须是对象" };
  }
  const obj = parsed as Record<string, unknown>;
  if (options?.requireExplicitVersion) {
    if (obj.version !== 1) {
      return { error: `不支持的画布清单版本：${String(obj.version)}` };
    }
  } else if (obj.version !== undefined && obj.version !== 1) {
    return { error: `不支持的画布清单版本：${String(obj.version)}` };
  }
  if (!Array.isArray(obj.artboards) || obj.artboards.length === 0) {
    return { error: "画布清单缺少有效画板（artboards）" };
  }
  const tokens: Record<string, string> = {};
  if (
    obj.tokens &&
    typeof obj.tokens === "object" &&
    !Array.isArray(obj.tokens)
  ) {
    for (const [k, v] of Object.entries(
      obj.tokens as Record<string, unknown>,
    )) {
      if (
        /^--[a-zA-Z0-9_-]{1,64}$/.test(k) &&
        typeof v === "string" &&
        v.length <= 120
      ) {
        tokens[k] = v.trim();
      }
    }
  }
  const artboards: ArtboardSpec[] = [];
  const seenIds = new Set<string>();
  let cursorX = 0;
  for (
    let i = 0;
    i < Math.min(obj.artboards.length, MAX_CANVAS_ARTBOARDS);
    i++
  ) {
    const item = obj.artboards[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rawBoard = item as Record<string, unknown>;
    const src =
      typeof rawBoard.src === "string" && rawBoard.src.trim()
        ? rawBoard.src.trim()
        : undefined;
    const html =
      typeof rawBoard.html === "string" && rawBoard.html.trim()
        ? rawBoard.html
        : undefined;
    if (!src && !html) continue;
    let id =
      typeof rawBoard.id === "string" && rawBoard.id.trim()
        ? rawBoard.id.trim().slice(0, 64)
        : `board-${i + 1}`;
    while (seenIds.has(id)) id = `${id}-${i + 1}`;
    seenIds.add(id);
    const width = clampArtboardDimension(rawBoard.width, 480, 240, 2400);
    const height = clampArtboardDimension(rawBoard.height, 420, 160, 2400);
    const x =
      typeof rawBoard.x === "number" && Number.isFinite(rawBoard.x)
        ? Math.round(rawBoard.x)
        : cursorX;
    const y =
      typeof rawBoard.y === "number" && Number.isFinite(rawBoard.y)
        ? Math.round(rawBoard.y)
        : 0;
    cursorX = Math.max(cursorX, x + width + 48);
    const title =
      typeof rawBoard.title === "string" && rawBoard.title.trim()
        ? rawBoard.title.trim().slice(0, 120)
        : src
          ? formatDesignTitleFromPath(src)
          : `画板 ${i + 1}`;
    const theme =
      rawBoard.theme === "dark" ||
      rawBoard.theme === "light" ||
      rawBoard.theme === "inherit"
        ? rawBoard.theme
        : undefined;
    artboards.push({ id, title, src, html, x, y, width, height, theme });
  }
  if (artboards.length === 0) {
    return { error: "画布清单中没有包含 src 或 html 的有效画板" };
  }
  const title =
    typeof obj.title === "string" && obj.title.trim()
      ? obj.title.trim().slice(0, 120)
      : fallbackTitle;
  const rawDesignDoc =
    typeof obj.designDoc === "string" ? obj.designDoc.trim() : "";
  if (rawDesignDoc.length > 4096) {
    return { error: "画布清单中的 designDoc 路径过长" };
  }
  const designDoc = rawDesignDoc || undefined;
  return {
    manifest: {
      version: 1,
      title,
      designDoc,
      tokens,
      artboards,
    },
  };
}

/**
 * Detect 2+ `<section data-artboard="...">` (or any element with `data-artboard`) inside
 * a single standalone HTML file and split them into side-by-side artboard specs while
 * preserving shared `<head>` styles and `<script>` blocks.
 */
export function splitHtmlArtboards(
  html: string,
  fallbackTitle: string,
): ArtboardSpec[] | null {
  if (
    !/\bdata-artboard(?:-title)?\s*=/i.test(html) ||
    typeof DOMParser === "undefined"
  ) {
    return null;
  }
  const doc = new DOMParser().parseFromString(html, "text/html");
  const nodes = Array.from(
    doc.body.querySelectorAll<HTMLElement>(
      "[data-artboard], [data-artboard-title]",
    ),
  ).filter((el) => {
    // Keep only top-level artboard containers (ignore nested data-artboard markers).
    let parent = el.parentElement;
    while (parent && parent !== doc.body) {
      if (
        parent.hasAttribute("data-artboard") ||
        parent.hasAttribute("data-artboard-title")
      ) {
        return false;
      }
      parent = parent.parentElement;
    }
    return true;
  });
  if (nodes.length < 2) return null;

  const sharedHead = doc.head?.innerHTML ?? "";
  const sharedBodyScripts = Array.from(doc.body.querySelectorAll("script"))
    .filter((script) => !nodes.some((node) => node.contains(script)))
    .map((script) => script.outerHTML)
    .join("\n");

  const specs: ArtboardSpec[] = [];
  let cursorX = 0;
  for (let i = 0; i < Math.min(nodes.length, MAX_CANVAS_ARTBOARDS); i++) {
    const el = nodes[i];
    const title = (
      el.getAttribute("data-artboard-title") ||
      el.getAttribute("data-artboard") ||
      `${fallbackTitle} #${i + 1}`
    )
      .trim()
      .slice(0, 120);
    const rawWidth = el.getAttribute("data-width")?.trim();
    const rawHeight = el.getAttribute("data-height")?.trim();
    const width = clampArtboardDimension(
      rawWidth ? Number(rawWidth) : undefined,
      480,
      240,
      2400,
    );
    const height = clampArtboardDimension(
      rawHeight ? Number(rawHeight) : undefined,
      440,
      160,
      2400,
    );
    const rawTheme = el.getAttribute("data-theme");
    const theme =
      rawTheme === "dark" || rawTheme === "light" ? rawTheme : undefined;
    const boardHtml = `<!doctype html><html><head>${sharedHead}</head><body>${el.outerHTML}${sharedBodyScripts}</body></html>`;
    specs.push({
      id: el.id || `artboard-${i + 1}`,
      title,
      html: boardHtml,
      x: cursorX,
      y: 0,
      width,
      height,
      theme,
    });
    cursorX += width + 44;
  }
  return specs;
}

export interface SandboxDocumentHandle {
  url: string;
  release: () => void;
}

/**
 * Mount a prepared sandbox HTML document into an isolated frame URL.
 *
 * Inside the Tauri desktop shell, registers the document with the native `continue-sandbox`
 * custom URI scheme so the iframe receives its own standalone offline CSP response header
 * instead of inheriting the main WebView's strict `script-src 'self'` CSP (W3C CSP3 inheritance
 * blocks inline/bridge scripts in `blob:` and `srcdoc` frames under production desktop CSP).
 * Outside Tauri (browser dev / Playwright / jsdom), falls back to an ephemeral Blob URL or
 * empty string (caller renders `srcDoc`).
 */
export async function mountSandboxDocument(
  documentHtml: string,
  options?: { search?: string; hash?: string },
): Promise<SandboxDocumentHandle> {
  if (!documentHtml) {
    return { url: "", release: () => undefined };
  }
  const safeSearch = sanitizeUrlSearch(options?.search);
  const safeHash = sanitizeUrlHash(options?.hash);
  const hasTauri =
    typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  if (hasTauri) {
    try {
      const registered = await invoke<{ id: string; url: string }>(
        "prototype_sandbox_register",
        { html: documentHtml },
      );
      if (registered?.url && registered?.id) {
        let released = false;
        return {
          url: `${registered.url}${safeSearch}${safeHash}`,
          release: () => {
            if (released) return;
            released = true;
            void invoke("prototype_sandbox_release", {
              id: registered.id,
            }).catch(() => undefined);
          },
        };
      }
    } catch {
      // Browser-only mocks (e.g. Playwright MockWorkbenchHost) may not handle
      // prototype_sandbox_register; fall back cleanly to Blob URL / srcDoc.
    }
  }
  if (
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function" &&
    typeof Blob !== "undefined"
  ) {
    const blobUrl = URL.createObjectURL(
      new Blob([documentHtml], { type: "text/html;charset=utf-8" }),
    );
    let released = false;
    return {
      // Blob URLs cannot resolve with a `?query` suffix, so only attach `#hash`;
      // query params remain accessible via `window.continuePreview.{search,params}`.
      url: `${blobUrl}${safeHash}`,
      release: () => {
        if (released) return;
        released = true;
        if (typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(blobUrl);
        }
      },
    };
  }
  return { url: "", release: () => undefined };
}
