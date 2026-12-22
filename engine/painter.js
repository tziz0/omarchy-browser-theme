/* Omarchy page engine — repaint painter.
 *
 * Runs only where pages-repaint.css is live (it checks the sheet's --ob-tier
 * marker). It reads each element's *authored* colours, decides what the
 * element is, and marks it with a role attribute that the sheet maps to an
 * audited palette pair:
 *
 *   data-ob-bg  c | 1 2 3 | k | t-<hue> | s-<hue> | v | 0
 *               canvas, raised surfaces, sunken well, tinted panel, solid
 *               (button, badge), veiled photograph, transparent
 *   data-ob-fg  f | m | l | i-<hue> | o-<hue> | x
 *               text, muted, link, hue ink, on-solid, veil chip over a photo
 *   data-ob-bd  n | a        neutral / accent border
 *   data-ob-gi               drop a gradient or tiled pattern
 *   data-ob-tf               authored -webkit-text-fill-color follows color
 *   data-ob-native           a surface we could not repaint (author !important,
 *                            editable region): keeps its own colours, and its
 *                            inherited text takes the opposite-polarity ink
 *
 * Invariant: text only turns theme-coloured on a surface that actually did.
 * Every surface role is verified after it is written, and a failed pass
 * lifts the whole sheet (data-ob-fail) so the page is natively readable.
 *
 * Why a script at all: recolouring by tag in pure CSS cannot see what
 * sits behind an element. It turned a <td>'s text light while leaving the
 * td's inline white background, and made a white card transparent over a
 * photo it had been hiding. Both need the authored backdrop, which only
 * getComputedStyle can tell us.
 *
 * After the first paint, rescans inspect rendered styles for newly exposed
 * colours and rewalk only the affected subtrees. Local mutations still batch
 * authored-style reads and role writes before paint.
 */

(() => {
  "use strict";
  if (window.__obPainter) return;
  window.__obPainter = true;

  /* Report counters. Timings include the synchronous reads and writes. */
  const stats = globalThis.__obPainterStats = {
    passes: 0, full: 0, rescan: 0, incremental: 0, rescanCandidates: 0,
    totalMs: 0, maxMs: 0, lastFullMs: 0, roled: 0, observerCallbacks: 0,
  };
  const countPass = (kind, run) => {
    const start = performance.now();
    try {
      return run();
    } finally {
      const elapsed = performance.now() - start;
      stats.passes++;
      stats[kind]++;
      stats.totalMs += elapsed;
      stats.maxMs = Math.max(stats.maxMs, elapsed);
      if (kind === "full") stats.lastFullMs = elapsed;
    }
  };
  /* End report counters. */

  const SHADOW_CSS = "__OB_SHADOW_CSS__"; // build-engine.py inlines the sheet's shadow section
  const ROOT = document.documentElement;
  const HTML_NS = "http://www.w3.org/1999/xhtml";
  const ATTRS = [
    "data-ob-bg", "data-ob-fg", "data-ob-bd", "data-ob-bdt", "data-ob-bdr", "data-ob-bdb", "data-ob-bdl",
    "data-ob-gi", "data-ob-tf", "data-ob-native", "data-ob-opaque", "data-ob-blend",
    "data-ob-fade", "data-ob-pb", "data-ob-pa", "data-ob-mk", "data-ob-sf", "data-ob-ss", "data-ob-ic",
  ];
  const CLEANUP_ONLY = ["data-ob-hbg", "data-ob-nt", "data-ob-in"];
  const RESCAN_ROLES = "[data-ob-bg],[data-ob-fg],[data-ob-bd],[data-ob-bdt],[data-ob-bdr],[data-ob-bdb],[data-ob-bdl],[data-ob-gi],[data-ob-tf],[data-ob-fade],[data-ob-mk]";
  const NATIVE = "[data-ob-native],[contenteditable=''],[contenteditable='true' i],[contenteditable='plaintext-only' i]";
  const ROLE_SELECTOR = ATTRS.map((a) => `[${a}]`).join(",") + ",[data-ob-hbg]";
  const CLEANUP_SELECTOR = [...ATTRS, ...CLEANUP_ONLY].map((a) => `[${a}]`).join(",");
  const DARK_MAX = 0.34; // classifier.js thresholds: a surface that reads dark / light
  const LIGHT_MIN = 0.58;
  const SKIP = new Set(["SCRIPT", "STYLE", "LINK", "META", "TITLE", "HEAD", "NOSCRIPT", "TEMPLATE",
    "BR", "WBR", "SOURCE", "TRACK", "IFRAME", "EMBED", "OBJECT", "AUDIO", "TEXTAREA", "SELECT",
    "OPTION", "OPTGROUP", "DATALIST", "METER", "PROGRESS"]);
  const VIDEO_MEDIA = new Set(["VIDEO", "IFRAME", "EMBED", "OBJECT"]);
  const PHOTO_MEDIA = new Set(["IMG", "CANVAS", "PICTURE"]);
  const BORDER_SIDES = [["Top", "bdt"], ["Right", "bdr"], ["Bottom", "bdb"], ["Left", "bdl"]];
  const BUTTON_INPUTS = new Set(["button", "submit", "reset"]);
  const INTERACTIVE_ROLES = new Set(["button", "tab", "menuitem", "option", "switch", "link"]);
  const TRANS_PROPS = new Set(["background-color", "background-image", "color",
    "border-top-color", "border-right-color", "border-bottom-color", "border-left-color"]);
  const ICON_HOST = 'button,[role="button"],[role="menuitem"],[role="toolbar"],[role="tab"]';
  const PHOTO_EXT = /\.(?:jpe?g|webp|avif)(?:[?"')#]|$)/i;

  /* ── Colour ───────────────────────────────────────────────────────────── */

  const cache = new Map();
  let ctx2d = null;

  // [r, g, b, a] with r,g,b in 0..255, or null. Computed colours are almost
  // always rgb()/rgba(); anything else (oklch, color()) goes through a canvas.
  const parse = (str) => {
    let hit = cache.get(str);
    if (hit !== undefined) return hit;
    hit = null;
    if (str === "transparent") hit = [0, 0, 0, 0];
    else if (str.startsWith("rgb")) {
      const n = str.slice(str.indexOf("(") + 1, -1).split(/[\s,/]+/).filter(Boolean);
      if (n.length >= 3) {
        const a = n.length > 3 ? (n[3].endsWith("%") ? parseFloat(n[3]) / 100 : parseFloat(n[3])) : 1;
        hit = [+n[0], +n[1], +n[2], a];
      }
    } else if (str[0] === "#" && (str.length === 7 || str.length === 4)) {
      const h = str.length === 4 ? str.replace(/[0-9a-f]/gi, "$&$&").slice(1) : str.slice(1);
      hit = [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1];
    } else if (str) {
      try {
        ctx2d ??= Object.assign(document.createElement("canvas"), { width: 1, height: 1 })
          .getContext("2d", { willReadFrequently: true });
        ctx2d.clearRect(0, 0, 1, 1);
        ctx2d.fillStyle = str;
        ctx2d.fillRect(0, 0, 1, 1);
        const d = ctx2d.getImageData(0, 0, 1, 1).data;
        hit = [d[0], d[1], d[2], d[3] / 255];
      } catch {
        hit = null;
      }
    }
    if (cache.size > 4000) cache.clear();
    cache.set(str, hit);
    return hit;
  };

  const over = (top, below) => {
    const a = top[3];
    return [top[0] * a + below[0] * (1 - a), top[1] * a + below[1] * (1 - a), top[2] * a + below[2] * (1 - a), 1];
  };

  const lin = (c) => {
    c /= 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const luminance = (c) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
  const contrast = (a, b) => {
    const x = luminance(a), y = luminance(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };

  // Oklch lightness, chroma, hue (degrees).
  const oklch = (c) => {
    const r = lin(c[0]), g = lin(c[1]), b = lin(c[2]);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
    const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
    const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
    const h = (Math.atan2(B, A) * 180) / Math.PI;
    return [L, Math.hypot(A, B), h < 0 ? h + 360 : h];
  };

  const hueName = (h) =>
    h < 45 ? "red" : h < 85 ? "orange" : h < 125 ? "yellow" : h < 170 ? "green"
      : h < 225 ? "cyan" : h < 285 ? "blue" : h < 350 ? "magenta" : "red";

  // Pale washes carry hue at much lower chroma than mid-tone fills: #eef2ff
  // (indigo-50) is C 0.018 and reads as blue, #1e293b (slate-800) is C 0.037
  // and reads as grey.
  const bgChromatic = (lch) => lch[1] >= (lch[0] > 0.85 ? 0.012 : 0.05);
  const fgChromatic = (lch) => lch[1] >= 0.06;

  const key = (c) => `${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])}`;
  let paletteKeys = new Set();
  let dark = true;
  const readPalette = () => {
    const cs = getComputedStyle(ROOT);
    dark = cs.getPropertyValue("--ob-scheme").trim() !== "light";
    paletteKeys = new Set();
    for (const name of ["bg", "surface-1", "surface-2", "surface-3", "overlay", "sunken", "code-bg", "fg",
      "fg-muted", "fg-subtle", "accent", "on-accent", "link", "link-visited", "border", "border-strong"]) {
      const c = parse(cs.getPropertyValue(`--ob-${name}`).trim());
      if (c) paletteKeys.add(key(c));
    }
  };
  const isPalette = (c) => c[3] >= 0.99 && paletteKeys.has(key(c));
  // A rendered surface of the polarity the scheme is not: text in theme ink
  // would vanish on it.
  const wrongPolarity = (c) => {
    const l = luminance(c);
    return dark ? l >= LIGHT_MIN : l <= DARK_MAX;
  };

  /* ── Records ──────────────────────────────────────────────────────────── */

  // Per element: ab = authored backdrop (opaque rgb), lvl = surface level of the
  // themed backdrop, surf = its bg role, ctx = what text on it must be drawn
  // with ("" | "s-<hue>" | "v" | "x"), opq = nearest element we painted opaque.
  const recs = new WeakMap();
  const authorBg = new WeakMap(); // for classifier.js, which shares this world
  window.__obAuthorBg = (el) => authorBg.get(el);

  let canvasRec = null;
  const photos = new Map(); // element -> veiled
  const videos = new Set(); // big VIDEO / IFRAME / EMBED / OBJECT rects
  const pinnedEls = new Set(); // sticky / fixed elements checked on scroll
  const rectCache = new Map(); // per-pass cached rects for media overlap checks
  let probedInputs = new WeakMap(); // input -> "ok" | "nb" | "0" | "t"
  const pinnedSig = new WeakMap(); // pinned element -> last checked style signature
  let pendingInputs = [];
  let lifeAbort = new AbortController();
  const videoListeners = new WeakSet();
  let foundVeiled = false;
  let knownMedia = new WeakSet();
  const bigRect = (r) => r.width * r.height >= 40000 && r.width >= 160 && r.height >= 90;
  const shadowRoots = new Map(); // host -> adopted root
  const pendingHosts = new Set();
  let hostsAdded = false;

  const cachedRect = (el) => {
    let r = rectCache.get(el);
    if (!r) {
      r = el.getBoundingClientRect();
      rectCache.set(el, r);
    }
    return r;
  };
  const rectsOverlap = (r, q) =>
    r.width > 0 && r.height > 0 && q.width > 0 && q.height > 0
    && r.left < q.right && r.right > q.left && r.top < q.bottom && r.bottom > q.top;
  const overPhoto = (r) => {
    for (const el of photos.keys()) if (rectsOverlap(r, cachedRect(el))) return true;
    return false;
  };
  // Returns the matching VIDEO_MEDIA element overlapping `r` (ignoring ancestors that contain it).
  const overlappingVideo = (el, r) => {
    for (const v of videos) {
      if (el.contains(v)) continue;
      if (rectsOverlap(r, cachedRect(v))) return v;
    }
    return null;
  };
  // Checks whether `el` overlaps a sibling <img>/<picture>/<video> thumbnail (<40000px²).
  const overlapsNearbyMedia = (el, r) => {
    const scope = el.parentElement;
    if (!scope || scope === document.body || scope === ROOT) return false;
    for (let ch = scope.firstElementChild; ch; ch = ch.nextElementSibling) {
      if (ch === el) continue;
      const tag = ch.tagName;
      if (tag !== "IMG" && tag !== "PICTURE" && tag !== "VIDEO") continue;
      const q = cachedRect(ch);
      const area = q.width * q.height;
      if (area >= 4000 && area < 40000 && rectsOverlap(r, q)) return true;
    }
    return false;
  };
  const seedVideos = (root) => {
    for (const el of root.querySelectorAll("video,iframe,embed,object")) {
      if (videos.has(el)) continue;
      const r = el.getBoundingClientRect();
      if (bigRect(r)) {
        knownMedia.add(el);
        videos.add(el);
        rectCache.set(el, r);
      }
    }
  };
  const isCircular = (cs, r) =>
    r.width > 0 && Math.abs(r.width - r.height) <= 4 && parseFloat(cs.borderTopLeftRadius) >= r.width * 0.4;

  const cleanShadowRoots = (removed, editorRoots) => {
    for (const [host, sr] of shadowRoots) {
      if (removed && (!host.isConnected || host.ownerDocument !== document)) {
        // A detached host can come back (a cached SPA view): leave it clean.
        stripShadow(sr, true);
        if (sheet && sr.adoptedStyleSheets.includes(sheet)) sr.adoptedStyleSheets = sr.adoptedStyleSheets.filter((s) => s !== sheet);
        shadowFallbacks.get(sr)?.remove();
        shadowFallbacks.delete(sr);
        shadowRoots.delete(host);
        continue;
      }
      if (!editorRoots?.size) continue;
      for (let p = host; p; p = p.parentElement ?? p.getRootNode().host) {
        if (!editorRoots.has(p)) continue;
        stripShadow(sr, true);
        break;
      }
    }
  };

  const pruneDisconnectedNodes = () => {
    for (const host of pendingHosts) if (!host.isConnected || host.ownerDocument !== document) pendingHosts.delete(host);
    for (const el of photos.keys()) {
      if (el.isConnected && el.ownerDocument === document) continue;
      photos.delete(el);
      knownMedia.delete(el);
    }
    for (const el of videos) {
      if (el.isConnected && el.ownerDocument === document) continue;
      videos.delete(el);
      knownMedia.delete(el);
    }
    for (const el of pinnedEls) {
      if (!el.isConnected || el.ownerDocument !== document) pinnedEls.delete(el);
    }
    for (const queue of [added, changed]) {
      for (const el of queue) if (!el.isConnected || el.ownerDocument !== document) queue.delete(el);
    }
  };

  const pruneDisconnected = () => {
    cleanShadowRoots(true);
    pruneDisconnectedNodes();
  };

  const directText = (el) => {
    for (let n = el.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 3 && /\S/.test(n.data)) return n;
    }
    return null;
  };
  const anyText = (el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(), i = 0; n && i < 200; n = walker.nextNode(), i++) {
      if (/\S/.test(n.data)) return true;
    }
    return false;
  };
  const interactive = (el) => {
    const tag = el.tagName;
    if (tag === "BUTTON" || tag === "SUMMARY") return true;
    if (tag === "A") return el.hasAttribute("href");
    if (tag === "INPUT") return BUTTON_INPUTS.has(el.type);
    const role = el.getAttribute("role");
    return role !== null && INTERACTIVE_ROLES.has(role);
  };

  // Closed roots are looked up only on custom elements: the extension API
  // call is the single most expensive thing in a pass when made per element.
  const shadowOf = (el) => {
    if (el.shadowRoot) return el.shadowRoot;
    if (!el.localName.includes("-")) return null;
    try {
      if (globalThis.chrome?.dom?.openOrClosedShadowRoot) return chrome.dom.openOrClosedShadowRoot(el);
      return el.openOrClosedShadowRoot ?? null;
    } catch {
      return null;
    }
  };

  /* ── Helpers: gradients, icons, pseudos ───────────────────────────────── */

  const GRAD_STOP = /(?:rgba?|oklch|oklab|lab|lch|hsla?|color)\([^)]*\)|#[0-9a-f]{3,8}\b|\btransparent\b/gi;
  const hasTopLevelComma = (str) => {
    let depth = 0;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (ch === "(") depth++;
      else if (ch === ")") depth = Math.max(0, depth - 1);
      else if (ch === "," && depth === 0) return true;
    }
    return false;
  };
  const parseGradient = (image) => {
    const raw = image.match(GRAD_STOP);
    if (!raw || raw.length < 2) return null;
    const stops = [];
    const sum = [0, 0, 0, 0];
    const osum = [0, 0, 0, 0];
    let minA = 1, maxA = 0, on = 0;
    for (const s of raw) {
      const c = parse(s);
      if (!c) continue;
      stops.push(c);
      if (c[3] < minA) minA = c[3];
      if (c[3] > maxA) maxA = c[3];
      sum[0] += c[0] * c[3]; sum[1] += c[1] * c[3]; sum[2] += c[2] * c[3]; sum[3] += c[3];
      if (c[3] >= 0.1) {
        osum[0] += c[0] * c[3]; osum[1] += c[1] * c[3]; osum[2] += c[2] * c[3]; osum[3] += c[3];
        on++;
      }
    }
    if (stops.length < 2 || sum[3] <= 0) return null;
    const avg = [sum[0] / sum[3], sum[1] / sum[3], sum[2] / sum[3], sum[3] / stops.length];
    const opaqueAvg = on ? [osum[0] / osum[3], osum[1] / osum[3], osum[2] / osum[3], maxA] : avg;
    const trimmed = image.trim();
    const isLinear = /^(?:-webkit-)?linear-gradient\(/i.test(trimmed) && !hasTopLevelComma(trimmed);
    const isFade = isLinear && minA <= 0.05 && maxA >= 0.1;
    const isSymmetric = stops[0][3] <= 0.05 && stops[stops.length - 1][3] <= 0.05;
    return { stops, minA, maxA, avg, opaqueAvg, isLinear, isFade, isSymmetric };
  };

  const FLIP_DIR = { fr: "fl", fl: "fr", fb: "ft", ft: "fb", "0": "0" };
  const fadeDir = (image, stops) => {
    const trimmed = image.trim().toLowerCase();
    const webkit = trimmed.startsWith("-webkit-");
    const open = trimmed.indexOf("(");
    if (open < 0) return "0";
    // Extract first top-level argument before a comma.
    let depth = 0, comma = -1;
    for (let i = open + 1; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (ch === "(") depth++;
      else if (ch === ")") { if (depth === 0) break; depth--; }
      else if (ch === "," && depth === 0) { comma = i; break; }
    }
    const arg = comma > open ? trimmed.slice(open + 1, comma).trim() : "";
    let dir = null;
    if (webkit) {
      if (arg === "left") dir = "fr";
      else if (arg === "right") dir = "fl";
      else if (arg === "top") dir = "fb";
      else if (arg === "bottom") dir = "ft";
      else if (/^(?:left|right|top|bottom)\s+(?:left|right|top|bottom)$/.test(arg)) return "0";
      else {
        const m = arg.match(/^(-?[\d.]+)(deg|rad|turn|grad)$/);
        if (m) {
          let deg = parseFloat(m[1]);
          if (m[2] === "rad") deg = (deg * 180) / Math.PI;
          else if (m[2] === "turn") deg *= 360;
          else if (m[2] === "grad") deg *= 0.9;
          deg = (((90 - deg) % 360) + 360) % 360;
          if (deg <= 15 || deg >= 345) dir = "ft";
          else if (Math.abs(deg - 90) <= 15) dir = "fr";
          else if (Math.abs(deg - 180) <= 15) dir = "fb";
          else if (Math.abs(deg - 270) <= 15) dir = "fl";
          else return "0";
        } else {
          dir = "fb";
        }
      }
    } else if (arg === "to right") dir = "fr";
    else if (arg === "to left") dir = "fl";
    else if (arg === "to bottom") dir = "fb";
    else if (arg === "to top") dir = "ft";
    else if (arg.startsWith("to ")) return "0"; // diagonal keyword
    else {
      const m = arg.match(/^(-?[\d.]+)(deg|rad|turn|grad)$/);
      if (m) {
        let deg = parseFloat(m[1]);
        if (m[2] === "rad") deg = (deg * 180) / Math.PI;
        else if (m[2] === "turn") deg *= 360;
        else if (m[2] === "grad") deg *= 0.9;
        deg = ((deg % 360) + 360) % 360;
        if (deg <= 15 || deg >= 345) dir = "ft";
        else if (Math.abs(deg - 90) <= 15) dir = "fr";
        else if (Math.abs(deg - 180) <= 15) dir = "fb";
        else if (Math.abs(deg - 270) <= 15) dir = "fl";
        else return "0";
      } else {
        dir = "fb"; // default linear-gradient direction is to bottom
      }
    }
    if (stops[0][3] <= 0.05) return dir;
    if (stops[stops.length - 1][3] <= 0.05) return FLIP_DIR[dir];
    return "0";
  };

  const isMonochromeWrongSvg = (urlStr) => {
    const idx = urlStr.indexOf("data:image/svg+xml");
    if (idx < 0) return false;
    const prev = idx > 0 ? urlStr[idx - 1] : "";
    const close = prev === '"' || prev === "'" ? prev : ")";
    const end = urlStr.indexOf(close, idx);
    const uri = end > idx ? urlStr.slice(idx, end) : urlStr.slice(idx);
    const comma = uri.indexOf(",");
    if (comma < 0 || uri.length > 12000) return false;
    const meta = uri.slice(0, comma).toLowerCase();
    let svg;
    try {
      svg = meta.includes(";base64") ? atob(uri.slice(comma + 1).replace(/\s+/g, "")) : decodeURIComponent(uri.slice(comma + 1));
    } catch { return false; }
    if (!svg || svg.length > 8192 || /url\s*\(|<image\b/i.test(svg)) return false;
    const vals = [];
    for (const m of svg.matchAll(/(?:fill|stroke)\s*(?:=|:)\s*["']?([^"';\s>]+)/gi)) {
      const v = m[1].trim().toLowerCase();
      if (!v || v === "none" || v === "transparent" || v === "inherit") continue;
      vals.push(v === "currentcolor" ? "#000000" : v);
    }
    if (!vals.length) return dark; // default SVG fill is black
    let wrong = false;
    for (const v of vals) {
      const c = parse(v);
      if (!c || c[3] < 0.1) continue;
      if (oklch(c)[1] >= 0.08) return false;
      const lum = luminance(c);
      if (dark ? lum < 0.35 : lum > 0.65) wrong = true;
    }
    return wrong;
  };

  // Skip pseudo reads on static, unclipped, non-interactive text-bearing leaves.
  const pseudoEligible = (el, cs, act, leaf) =>
    cs.position !== "static" || cs.overflowX !== "visible" || cs.overflowY !== "visible" || act || leaf;

  const classifyPseudo = (el, cs, rec, pseudo, boxFn) => {
    if (rec.ctx === "v" || rec.ctx === "x") return null;
    const pcs = getComputedStyle(el, pseudo);
    const content = pcs.content;
    if (!content || content === "none" || content === "normal" || pcs.display === "none") return null;
    const pmask = pcs.maskImage && pcs.maskImage !== "none" ? pcs.maskImage : pcs.webkitMaskImage;
    if (pmask && pmask !== "none" && pmask.includes("url(")) {
      const pbg = parse(pcs.backgroundColor);
      if (pbg && pbg[3] >= 0.06 && !isPalette(pbg) && !bgChromatic(oklch(pbg))) {
        const lum = luminance(pbg);
        if (dark ? lum < 0.35 : lum > 0.65) return rec.ctx.startsWith("s-") ? "mo" : "mf";
      }
      return null;
    }
    const pbi = pcs.backgroundImage;
    const pw = parseFloat(pcs.width) || 0;
    const ph = parseFloat(pcs.height) || 0;
    const pop = Number(pcs.opacity);
    const nearMedia = () => {
      const r = boxFn();
      if (overlappingVideo(el, r) || overPhoto(r) || overlapsNearbyMedia(el, r)) return true;
      const elArea = r.width * r.height;
      if (elArea <= 0) return false;
      for (const m of el.querySelectorAll("video,img,picture")) {
        if (videos.has(m) || photos.has(m)) return true;
        const mr = cachedRect(m);
        if (mr.width * mr.height >= 0.25 * elArea) return true;
      }
      return false;
    };
    if (pbi && pbi !== "none" && pbi.includes("gradient(")) {
      const g = parseGradient(pbi);
      if (g) {
        if (g.isFade && !g.isSymmetric) {
          const glch = oklch(g.opaqueAvg);
          if (!bgChromatic(glch) && (wrongPolarity(g.opaqueAvg) || Math.abs(glch[0] - oklch(rec.ab)[0]) < 0.08)) {
            if (nearMedia()) return null;
            return fadeDir(pbi, g.stops);
          }
        } else if (!g.isFade && g.avg[3] >= 0.5 && pop >= 0.8 && (pw >= 64 || ph >= 64)
            && wrongPolarity(over(g.avg, rec.ab))) {
          if (nearMedia()) return null;
          return "s";
        }
      }
    }
    const pbg = parse(pcs.backgroundColor);
    if (pbg && pbg[3] >= 0.5 && pop >= 0.8 && !isPalette(pbg) && wrongPolarity(over(pbg, rec.ab))) {
      // Exclude toggle knobs, radio dots, ripples, and small indicators.
      const isControl = el.matches('[role="switch"],[type="checkbox"],[type="radio"]');
      const smallCircle = pw > 0 && ph > 0 && pw <= 24 && ph <= 24 && isCircular(pcs, { width: pw, height: ph });
      if (!isControl && !smallCircle && (pw >= 64 || ph >= 64)) {
        if (nearMedia()) return null;
        return "s";
      }
    }
    const pHasUrl = (pbi && pbi.includes("url(")) || content.includes("url(");
    if (pHasUrl && !rec.ic && !rec.ctx.startsWith("s-") && wrongPolarity(rec.ab)
        && (!pbg || pbg[3] < 0.06) && pw >= 8 && pw <= 48 && ph >= 8 && ph <= 48
        && !isCircular(pcs, { width: pw, height: ph })) {
      const urlSrc = pbi && pbi.includes("url(") ? pbi : content;
      if (urlSrc.includes("data:image/svg+xml")) {
        if (isMonochromeWrongSvg(urlSrc)) return "i";
      } else if (!PHOTO_EXT.test(urlSrc) && el.closest(ICON_HOST)) {
        return "i";
      }
    }
    if (content !== '""' && content !== "''" && !content.includes("url(") && pcs.color !== cs.color
        && !rec.ctx.startsWith("s-")) {
      const pc2 = parse(pcs.color);
      if (pc2 && pc2[3] >= 0.1 && !isPalette(pc2) && !fgChromatic(oklch(pc2))
          && (dark ? luminance(pc2) < 0.35 : luminance(pc2) > 0.65)) {
        return "f";
      }
    }
    return null;
  };

  /* ── Classification ───────────────────────────────────────────────────── */

  // Reads one element and returns its record plus the roles to write. Pure
  // reads: nothing here may touch the DOM, or every getComputedStyle call
  // after it would force a fresh style pass.
  const classify = (el, cs, pr, parentColor) => {
    const rec = { ab: pr.ab, lvl: pr.lvl, surf: pr.surf, ctx: pr.ctx, opq: pr.opq, fgr: pr.fgr, ic: pr.ic, tr: false };
    let bg = null, fg = null, bd = null, bds = null, gi = false, tf = false, ownSurface = false;
    let fade = null, mk = null, ic = false, pb = null, pa = null;
    // display:contents draws no box: its background paints nothing, so it
    // must not become the backdrop its children are classified against.
    const boxless = cs.display === "contents";

    const image = boxless ? "none" : cs.backgroundImage;
    const clipText = cs.backgroundClip === "text" || cs.webkitBackgroundClip === "text";
    const bgStr = cs.backgroundColor;
    authorBg.set(el, bgStr);
    let col = boxless ? null : parse(bgStr);
    let rect = null;
    const box = () => (rect ??= el.getBoundingClientRect());
    const act = interactive(el);
    const leaf = el.childElementCount === 0 && !directText(el);

    // CSS url() mask icon: background-color is foreground glyph ink, not a surface.
    const maskImg = !boxless && (cs.maskImage && cs.maskImage !== "none" ? cs.maskImage : cs.webkitMaskImage);
    if (maskImg && maskImg !== "none" && maskImg.includes("url(") && leaf && col && col[3] >= 0.06 && !isPalette(col)) {
      const r = box();
      if (r.width > 0 && r.height > 0 && r.width <= 48 && r.height <= 48) {
        const lch = oklch(col);
        if (rec.ctx.startsWith("s-")) mk = "o";
        else if (fgChromatic(lch)) mk = `i-${hueName(lch[2])}`;
        else mk = contrast(over(col, rec.ab), rec.ab) >= 7.5 ? "f" : "m";
        return { rec, mk };
      }
    }

    // Leaf element using CSS `content: url(...)` for a monochrome sprite icon (e.g. Docs in Chromium).
    if (!boxless && leaf && !pr.ic && !pr.ctx.startsWith("s-") && (!col || col[3] < 0.06)
        && cs.content && cs.content.includes("url(") && wrongPolarity(pr.ab) && !PHOTO_EXT.test(cs.content)) {
      const r = box();
      const par = el.parentElement;
      const prBox = par && par.getBoundingClientRect();
      const inSmallClip = prBox && prBox.width >= 8 && prBox.width <= 48 && prBox.height >= 8 && prBox.height <= 48
        && !isCircular(getComputedStyle(par), prBox);
      if (((r.width >= 8 && r.width <= 48 && r.height >= 8 && r.height <= 48 && !isCircular(cs, r)) || inSmallClip)
          && (cs.content.includes("data:image/svg+xml") ? isMonochromeWrongSvg(cs.content) : !!el.closest(ICON_HOST))) {
        ic = true;
        rec.ic = true;
      }
    }

    let keptVideoOverlay = false;
    let keptPhotoOverlay = false;

    if (!clipText && image !== "none") {
      if (image.includes("url(")) {
        const r = box();
        const large = bigRect(r);
        const tiled = !cs.backgroundRepeat.includes("no-repeat") && cs.backgroundSize.startsWith("auto");
        // Scaled to the box: a picture however small the box (a one-line
        // email banner), where an unscaled small image is an icon.
        const fitted = /cover|contain|%/.test(cs.backgroundSize) && r.width >= 160;
        if (large && tiled) {
          gi = true; // a texture, not a picture: flatten to its colour
        } else if (large || (fitted && anyText(el))) {
          const hasVideo = videos.size > 0 && (!!overlappingVideo(el, r) || !!el.querySelector("video"));
          const pos = cs.position === "fixed" || cs.position === "absolute";
          const cover = pos && r.width * r.height >= 0.4 * innerWidth * innerHeight;
          if (!hasVideo && (cover || anyText(el))) {
            bg = "v";
            rec.ctx = "v";
            rec.surf = "v";
            rec.opq = el;
            photos.set(el, true);
            foundVeiled = true;
          } else if (!hasVideo) {
            photos.set(el, false);
          }
          col = null;
        } else if (leaf && !pr.ic && !pr.ctx.startsWith("s-") && (!col || col[3] < 0.06)
            && wrongPolarity(pr.ab) && r.width >= 8 && r.width <= 48 && r.height >= 8 && r.height <= 48
            && !isCircular(cs, r)) {
          if (image.includes("data:image/svg+xml")) {
            if (isMonochromeWrongSvg(image)) { ic = true; rec.ic = true; }
          } else if (!PHOTO_EXT.test(image) && el.closest(ICON_HOST)) {
            ic = true;
            rec.ic = true;
          }
        }
      } else if (image.includes("gradient(")) {
        const g = parseGradient(image);
        if (g) {
          const r = box();
          const vid = videos.size > 0 ? overlappingVideo(el, r) : null;
          const onPhoto = !vid && ((photos.size > 0 && overPhoto(r)) || (g.isFade && overlapsNearbyMedia(el, r)));
          if (vid && (g.isFade || g.avg[3] < 0.9)) {
            const darkScrim = g.opaqueAvg[3] >= 0.15 && luminance(g.opaqueAvg) <= DARK_MAX;
            const posOverlay = cs.position === "absolute" || cs.position === "fixed" || cs.position === "sticky";
            const hasText = anyText(el);
            if (!hasText) {
              keptVideoOverlay = true;
              col = null;
            } else if (darkScrim && (dark || (posOverlay && (vid.tagName === "VIDEO" || g.opaqueAvg[3] >= 0.35)))) {
              // Keep video player scrims/gradients untouched so video frames stay unshaded.
              if (!dark) return { rec, native: true };
              rec.ab = over(g.opaqueAvg, [0, 0, 0, 1]);
              keptVideoOverlay = true;
              col = null;
            }
          } else if (onPhoto && g.isFade && (!anyText(el) || (dark && luminance(g.opaqueAvg) <= DARK_MAX))) {
            keptPhotoOverlay = true;
            col = null;
          } else if (!vid && !onPhoto && g.isFade && !g.isSymmetric && (!col || col[3] < 0.06)
              && (!anyText(el) || cs.position === "absolute" || cs.position === "fixed")) {
            const glch = oklch(g.opaqueAvg);
            if (!bgChromatic(glch) && (wrongPolarity(g.opaqueAvg) || Math.abs(glch[0] - oklch(pr.ab)[0]) < 0.08)) {
              fade = fadeDir(image, g.stops);
              col = null;
            }
          }
          if (!keptVideoOverlay && !keptPhotoOverlay && !fade && g.avg[3] >= 0.06) {
            col = col && col[3] > 0 ? over(g.avg, over(col, pr.ab)) : g.avg;
            gi = true;
          }
        }
      }
    }

    // Check border visibility once so flat-button detection and border repainting agree.
    let drawnBorders = null;
    let hasVisibleBorder = false;
    if (!boxless) {
      for (const [side, attr] of BORDER_SIDES) {
        const w = parseFloat(cs[`border${side}Width`]);
        if (!w) continue;
        const st = cs[`border${side}Style`];
        if (st === "none" || st === "hidden") continue;
        const bc = parse(cs[`border${side}Color`]);
        const vis = !!bc && bc[3] > 0.05;
        if (vis) hasVisibleBorder = true;
        (drawnBorders ??= []).push({ attr, w, c: bc, vis });
      }
    }

    if (!bg && !fade && !clipText && col && col[3] >= 0.06) {
      const eff = col[3] < 1 ? over(col, pr.ab) : col;
      const r = box();
      const vid = col[3] < 0.9 && videos.size > 0 ? overlappingVideo(el, r) : null;
      if (vid) {
        const darkScrim = col[3] >= 0.15 && luminance(col) <= DARK_MAX;
        const posOverlay = cs.position === "absolute" || cs.position === "fixed" || cs.position === "sticky";
        const hasText = anyText(el);
        if (!hasText) {
          keptVideoOverlay = true;
        } else if (darkScrim && (dark || (posOverlay && (vid.tagName === "VIDEO" || col[3] >= 0.35)))) {
          if (!dark) return { rec, native: true };
          rec.ab = over(col, [0, 0, 0, 1]);
          keptVideoOverlay = true;
        }
      }
      if (!keptVideoOverlay) {
        if (isPalette(eff)) {
          // Already a palette surface, but still a surface: whatever context a
          // solid or photo above set ends here.
          rec.ab = eff;
          rec.ctx = "";
          rec.opq = el;
          ownSurface = true;
        } else {
          const lch = oklch(eff);
          const sliver = (r.width > 0 && r.width < 14) || (r.height > 0 && r.height < 14);
          // Empty decorative layers may sit behind sibling text. They cannot
          // carry on-solid ink to that sibling, so use a normal surface/tint.
          const small = !sliver && r.height <= 64 && r.width <= 520 && (act || el.childElementCount > 0 || directText(el));
          const posOverPhoto = col[3] < 0.9 && (cs.position === "absolute" || cs.position === "fixed")
            && photos.size > 0 && overPhoto(r);
          if (posOverPhoto) {
            if (!anyText(el)) {
              keptPhotoOverlay = true;
            } else {
              bg = "v";
              rec.ctx = "v";
              rec.surf = "v";
            }
          } else if (bgChromatic(lch)) {
            if (sliver && !anyText(el)) {
              // Keep thin chromatic indicators (progress bars, active tab underlines) authored.
            } else {
              let hue = hueName(lch[2]);
              if (small && lch[0] >= 0.35 && lch[0] <= 0.82 && lch[1] >= 0.08) {
                if (act && hue !== "red" && hue !== "green") hue = "accent";
                bg = `s-${hue}`;
                rec.ctx = bg;
              } else {
                bg = `t-${hue}`;
                rec.ctx = "";
              }
              rec.surf = bg;
            }
          } else {
            const dL = lch[0] - oklch(pr.ab)[0];
            const flat = Math.abs(dL) < 0.012 && !hasVisibleBorder && cs.boxShadow === "none";
            if (flat) {
              // Same colour as its backdrop with no border/shadow (e.g. flat toolbar
              // buttons): stay seamless rather than elevating to a raised box.
              bg = pr.surf === "v" ? "0" : pr.surf;
            } else if (act) {
              rec.lvl = Math.min(3, Math.max(pr.lvl + 1, 2));
              bg = String(rec.lvl);
            } else if (Math.abs(dL) < 0.012) {
              // Same colour as its backdrop. Painted, not made transparent: an
              // authored opaque box may be hiding something behind it.
              bg = pr.surf === "v" ? "0" : pr.surf;
            } else if (sliver && Math.abs(dL) >= 0.35 && !anyText(el)) {
              bg = "2";
            } else if (small && Math.abs(dL) >= 0.35) {
              bg = "s-accent"; // inverse chip or button: the page's emphasis colour
              rec.ctx = bg;
            } else if (dL > 0) {
              rec.lvl = Math.min(3, pr.lvl + 1);
              bg = String(rec.lvl);
            } else {
              bg = "k";
              rec.lvl = 0;
            }
            if (bg && !bg.startsWith("s-")) rec.ctx = "";
            if (bg) rec.surf = bg;
          }
          if (bg) {
            rec.ab = eff;
            if (bg !== "0" && bg !== "v") rec.opq = el;
          }
        }
      }
    }

    // Text. "Own" colour means the author set one here rather than inheriting.
    const colorStr = cs.color;
    const own = colorStr !== parentColor;
    const c = own ? parse(colorStr) : null;
    const link = el.tagName === "A" && el.hasAttribute("href");
    if (clipText || (c && c[3] === 0)) {
      // Transparent text without a clipped background may be decorative.
      // Clipped glyphs are paired below because their authored gradient may
      // have been chosen for the opposite canvas.
    } else if (bg?.startsWith("s-") || bg === "v") {
      // the solid's and the veil's rules carry the colour their pair guarantees
    } else if (rec.ctx.startsWith("s-") && (own || link) && !bg?.startsWith("s-")) {
      fg = `o-${rec.ctx.slice(2)}`;
    } else if ((rec.ctx === "v" || rec.ctx === "x") && (own || link) && bg !== "v") {
      fg = "f";
    } else if ((bg || ownSurface) && !bg?.startsWith("s-") && (pr.ctx.startsWith("s-") || pr.ctx === "v" || pr.ctx === "x")) {
      fg = "f"; // a new surface inside a solid or photo: its inherited colour belongs to that
    } else if (c && !isPalette(c)) {
      const lch = oklch(c);
      if (link && fgChromatic(lch)) fg = "l";
      else if (fgChromatic(lch)) fg = `i-${hueName(lch[2])}`;
      else if (bg && act) fg = "f"; // UA buttontext reads as muted by ratio alone
      else {
        const ratio = contrast(over(c, rec.ab), rec.ab);
        fg = ratio < 1.6 ? "x" : ratio >= 7.5 ? "f" : "m";
      }
    } else if (link && !own) {
      const lc = parse(colorStr);
      if (lc && fgChromatic(oklch(lc)) && !isPalette(lc)) fg = "l";
    }
    if (fg === "x") rec.ctx = "x";

    // A repainted surface states its text colour rather than inheriting it,
    // so the site's own state rules on the element (:focus, :hover) cannot
    // put their light-page ink on our dark surface.
    // A palette surface colour can also be authored ink. Repainting its
    // backdrop still requires a paired foreground.
    if (!fg && bg && bg !== "0" && bg !== "v" && !bg.startsWith("s-") && !clipText && !(c && c[3] === 0)) {
      fg = rec.fgr && rec.fgr !== "x" ? rec.fgr : "f";
    }

    // An authored text fill paints over `color`, whichever role it gets.
    const fill = cs.webkitTextFillColor;
    if (fill && fill !== colorStr && !clipText) {
      const f = parse(fill);
      tf = !!f && f[3] > 0;
    }

    // An author colour identical to the parent's reads as inherited, but may
    // be declared here and so survive the parent's repaint (td{color:#fff}
    // inside a repainted panel of the same colour). Text that would keep it
    // takes the role the parent's text now has.
    if (!fg && !own && rec.fgr && !bg?.startsWith("s-") && directText(el)) fg = rec.fgr;
    if (bg?.startsWith("s-")) rec.fgr = `o-${bg.slice(2)}`;
    else if (bg === "v") rec.fgr = "f";
    else if (fg) rec.fgr = fg === "x" ? "f" : fg;
    else if (own) rec.fgr = null;

    // Borders only where one is drawn; use per-side rules when some drawn sides
    // are transparent (CSS triangles, 1-sided tabs) so transparent sides stay clear.
    if (!bg?.startsWith("s-") && drawnBorders) {
      const vis = drawnBorders.filter((d) => d.vis);
      const trans = drawnBorders.length - vis.length;
      if (vis.length) {
        if (trans === 0) {
          const b = vis[0].c;
          if (!isPalette(b)) bd = oklch(b)[1] >= 0.08 ? "a" : "n";
        } else {
          const isTri = vis.length === 1 && trans >= 2 && vis[0].w >= 3 && leaf
            && cs.display !== "inline" && el.clientWidth <= 2 && el.clientHeight <= 2;
          if (isTri) {
            if (!isPalette(vis[0].c)) bds = { [vis[0].attr]: rec.ctx.startsWith("s-") ? "o" : "t" };
          } else {
            for (const d of vis) {
              if (!isPalette(d.c)) (bds ??= {})[d.attr] = oklch(d.c)[1] >= 0.08 ? "a" : "n";
            }
          }
        }
      }
    }

    if (clipText) {
      // Replace the glyph image and transparent fill together. Keeping a dark
      // authored gradient while changing its canvas can erase the entire label.
      gi = true;
      tf = true;
      fg = rec.ctx.startsWith("s-") ? `o-${rec.ctx.slice(2)}` : "f";
      rec.fgr = fg;
    }

    // Pseudo-elements (fade-out strips, opaque sticky backdrops, pseudo icons).
    if (!boxless && !keptVideoOverlay && !keptPhotoOverlay && pseudoEligible(el, cs, act, leaf)) {
      pb = classifyPseudo(el, cs, rec, "::before", box);
      pa = classifyPseudo(el, cs, rec, "::after", box);
    }

    // Group opacity and blending run after glyph/background pairing. They can
    // erase a valid pair, so text-bearing groups use normal compositing. A pair
    // survives opacity down to about 0.6. Below 0.2 the author means hidden, and
    // a fade in motion or a disabled control must keep its dimming.
    const alpha = Number(cs.opacity);
    const moving = cs.animationName !== "none" || el.hasAttribute("data-ob-nt") || (/[1-9]/.test(cs.transitionDuration) && /opacity|all/.test(cs.transitionProperty));
    const faded = alpha >= 0.2 && alpha < 0.6 && !moving && !el.matches(':disabled,[aria-disabled="true"]');
    const blended = cs.mixBlendMode !== "normal";
    const text = (faded || blended) && anyText(el);
    return { rec, bg, fg, bd, bds, gi, tf, fade, mk, ic, pb, pa, opaque: faded && text, blend: blended && text };
  };

  /* ── Passes ───────────────────────────────────────────────────────────── */

  const writes = new Map();

  const classifySvgIcon = (el, p, pc) => {
    if (p.ic) return;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || r.width > 48 || r.height > 48) return;
    const svgCs = getComputedStyle(el);
    if (svgCs.display === "none") return;
    // If the SVG itself sets an authored dark/wrong color for currentColor shapes, fix color too.
    const svgCol = svgCs.color !== pc ? parse(svgCs.color) : null;
    if (svgCol && !isPalette(svgCol) && !fgChromatic(oklch(svgCol))) {
      const lum = luminance(svgCol);
      if (dark ? lum < 0.35 : lum > 0.65) {
        writes.set(el, { fg: p.ctx.startsWith("s-") ? `o-${p.ctx.slice(2)}` : "f" });
      }
    }
    const allShapes = el.querySelectorAll("path,circle,ellipse,rect,polygon,polyline,line");
    if (!allShapes.length || allShapes.length > 32) return;
    const fillMarks = [];
    const strokeMarks = [];
    let minLum = 1, maxLum = 0, paintedCount = 0;
    for (const s of allShapes) {
      if (s.closest("defs,symbol,mask,clipPath,pattern")) continue;
      const scs = getComputedStyle(s);
      if (scs.display === "none" || scs.visibility === "hidden" || Number(scs.opacity) === 0) continue;
      const rawFill = scs.fill;
      const rawStroke = scs.stroke;
      if ((rawFill && rawFill.includes("url(")) || (rawStroke && rawStroke.includes("url("))) return;
      const checkPaint = (raw, attrName, marks) => {
        if (!raw || raw === "none") return true;
        if (s.getAttribute(attrName)?.trim().toLowerCase() === "currentcolor") return true;
        const c = parse(raw);
        if (!c || c[3] < 0.1) return true;
        if (oklch(c)[1] >= 0.08) return false; // chromatic logo/illustration: leave untouched
        const lum = luminance(c);
        if (lum < minLum) minLum = lum;
        if (lum > maxLum) maxLum = lum;
        paintedCount++;
        const wrong = p.ctx.startsWith("s-") || (dark ? lum < 0.35 : lum > 0.65);
        if (wrong && !isPalette(c)) marks.push(s);
        return true;
      };
      if (!checkPaint(rawFill, "fill", fillMarks) || !checkPaint(rawStroke, "stroke", strokeMarks)) return;
    }
    if (!paintedCount) return;
    if (maxLum - minLum > 0.35) {
      // Two-tone achromatic icon (e.g. dark icon + white cutout): invert preserves contrast.
      const svgBg = parse(svgCs.backgroundColor);
      if (!p.ctx.startsWith("s-") && wrongPolarity(p.ab) && (!svgBg || svgBg[3] < 0.06)) {
        writes.set(el, { ...(writes.get(el) || {}), ic: true });
      }
      return;
    }
    const role = p.ctx.startsWith("s-") ? "o" : "f";
    for (const s of fillMarks) {
      const entry = writes.get(s) || {};
      entry.sf = role;
      writes.set(s, entry);
    }
    for (const s of strokeMarks) {
      const entry = writes.get(s) || {};
      entry.ss = role;
      writes.set(s, entry);
    }
  };

  // Walks a subtree (shadow roots included), classifying top-down.
  const walk = (start, pr, parentColor, texts) => {
    const stack = [[start, pr, parentColor]];
    while (stack.length) {
      const [el, p, pc] = stack.pop();
      if (photos.delete(el)) knownMedia.delete(el);
      if (videos.delete(el)) knownMedia.delete(el);
      pinnedEls.delete(el);
      if (el.namespaceURI === "http://www.w3.org/2000/svg") {
        // A drawing's labels sit on its own shapes, which stay unpainted: only
        // the <svg> takes page ink, for text drawn in currentColor. Small
        // monochrome icons without <text> get explicit fill/stroke repair.
        if (el.localName === "svg" && el.querySelector("rect,circle,ellipse,polygon,line,polyline,path")) {
          if (el.getElementsByTagName("text").length) {
            const out = classify(el, getComputedStyle(el), p, pc);
            if (out.fg) writes.set(el, { fg: out.fg });
          } else {
            classifySvgIcon(el, p, pc);
          }
          continue;
        }
        // SVG glyphs use fill, not color.
        if (el.localName === "text" || el.localName === "tspan") {
          const cs = getComputedStyle(el);
          const out = classify(el, cs, p, pc);
          writes.set(el, { fg: out.fg || p.fgr || "f", tf: true });
        }
        for (let ch = el.lastElementChild; ch; ch = ch.previousElementSibling) stack.push([ch, p, pc]);
        continue;
      }
      if (el.namespaceURI !== HTML_NS) continue;
      if (VIDEO_MEDIA.has(el.tagName)) {
        const cs = getComputedStyle(el);
        if (cs.display === "none") continue;
        const r = el.getBoundingClientRect();
        if (bigRect(r)) {
          knownMedia.add(el);
          videos.add(el);
          rectCache.set(el, r);
        } else if (el.tagName === "VIDEO" && !videoListeners.has(el)) {
          videoListeners.add(el);
          el.addEventListener("loadedmetadata", () => {
            if (!stopped && el.isConnected) recheckMedia();
          }, { once: true, signal: lifeAbort.signal });
        }
        continue;
      }
      if (SKIP.has(el.tagName)) continue;
      if (el.tagName === "INPUT" && !BUTTON_INPUTS.has(el.type)) {
        if (!el.isContentEditable) {
          const prev = probedInputs.get(el);
          if (!prev || (prev !== "ok" && !el.hasAttribute("data-ob-in"))) pendingInputs.push(el);
        }
        continue;
      }
      if (el.isContentEditable) {
        // Our attributes would be saved with the user's text, so nothing
        // inside is painted. The editable root itself still inherits our ink:
        // if it paints its own light page, it keeps that page's pairing.
        if (!el.parentElement?.isContentEditable) {
          const c = parse(getComputedStyle(el).backgroundColor);
          if (c && c[3] >= 0.5 && wrongPolarity(c)) writes.set(el, { native: true });
        }
        continue;
      }
      const cs = getComputedStyle(el);
      if (cs.display === "none") continue;

      if (PHOTO_MEDIA.has(el.tagName)) {
        const r = el.getBoundingClientRect();
        // Check clipped sprite <img> BEFORE bigRect(): sprite sheets (e.g. Docs)
        // are physically large images clipped inside a tiny 16-40px icon box.
        if (el.tagName === "IMG") {
          const par = el.parentElement;
          const pcs = par && getComputedStyle(par);
          const clipped = pcs && (pcs.overflowX === "hidden" || pcs.overflowX === "clip"
            || pcs.overflowY === "hidden" || pcs.overflowY === "clip");
          const prBox = clipped && par.getBoundingClientRect();
          if (prBox && prBox.width >= 10 && prBox.width <= 44 && prBox.height >= 10 && prBox.height <= 44
              && (r.width > prBox.width * 1.5 || r.height > prBox.height * 1.5)) {
            knownMedia.add(el);
            const src = el.currentSrc || el.src || "";
            if (!p.ic && !p.ctx.startsWith("s-") && wrongPolarity(p.ab)
                && !isCircular(pcs, prBox) && !isCircular(cs, prBox)
                && !el.hasAttribute("srcset") && !PHOTO_EXT.test(src)
                && (src.startsWith("data:image/svg+xml") ? isMonochromeWrongSvg(src) : !!el.closest(ICON_HOST))) {
              writes.set(el, { ic: true });
            }
            continue;
          }
        }
        if (bigRect(r)) {
          knownMedia.add(el);
          photos.set(el, false);
          rectCache.set(el, r);
        } else if (el.tagName === "IMG" && !p.ic && !p.ctx.startsWith("s-") && wrongPolarity(p.ab)
            && !isCircular(cs, r) && el.src?.startsWith("data:image/svg+xml")
            && r.width > 0 && r.width <= 48 && r.height > 0 && r.height <= 48
            && isMonochromeWrongSvg(el.src)) {
          writes.set(el, { ic: true });
        }
        continue;
      }

      if (cs.position === "sticky" || cs.position === "fixed") pinnedEls.add(el);

      const out = classify(el, cs, p, pc);
      // Record transitions unconditionally so incremental() snaps newly
      // transitioning elements (e.g. sticky bars on scroll) before reading.
      out.rec.tr = el.hasAttribute("data-ob-nt") || /[1-9]/.test(cs.transitionDuration);
      recs.set(el, out.rec);
      if (out.native) {
        writes.set(el, out);
        continue;
      }
      if (out.bg || out.fg || out.bd || out.bds || out.gi || out.tf || out.fade || out.mk || out.ic
          || out.pb || out.pa || out.opaque || out.blend) {
        writes.set(el, out);
      }
      if (directText(el)) texts.push(el);

      const color = cs.color;
      const children = [];
      const sr = shadowOf(el);
      if (sr) {
        adopt(sr);
        seedVideos(sr);
        for (let ch = sr.lastElementChild; ch; ch = ch.previousElementSibling) children.push([ch, out.rec, color]);
      } else if (el.tagName.includes("-") && !pendingHosts.has(el)) {
        pendingHosts.add(el); // custom element not upgraded yet
        hostsAdded = true;
      }
      // Light children after shadow children: pop order is LIFO, so push them first.
      for (let ch = el.lastElementChild; ch; ch = ch.previousElementSibling) stack.push([ch, out.rec, color]);
      for (const item of children) stack.push(item);
    }
  };

  // Text laid over a photograph it does not own. A veiled photo already
  // guarantees fg; a raw one needs a chip under the glyphs.
  const photoPass = (batchTexts) => {
    if (!photos.size) return;
    const rects = Array.from(photos, ([el, veiled]) => [el, veiled, el.getBoundingClientRect()]);
    const range = document.createRange();
    for (const el of batchTexts) {
      const rec = recs.get(el);
      if (!rec || rec.ctx === "v" || rec.ctx === "x" || rec.ctx.startsWith("s-")) continue;
      const scope = rec.opq ?? ROOT;
      let lines = null;
      for (const [photo, veiled, q] of rects) {
        if (!scope.contains(photo) || photo.contains(el)) continue;
        if (!lines) {
          const t = directText(el);
          if (!t) break;
          range.selectNodeContents(t);
          lines = range.getClientRects();
        }
        let hit = false;
        for (const r of lines) {
          if (r.width && r.left < q.right && r.right > q.left && r.top < q.bottom && r.bottom > q.top) {
            hit = true;
            break;
          }
        }
        if (!hit) continue;
        const role = veiled ? "f" : "x";
        const entry = writes.get(el);
        if (entry) entry.fg = role;
        else writes.set(el, { fg: role });
        rec.ctx = role === "x" ? "x" : "v";
        break;
      }
    }
  };

  const collectPhotoTexts = (root, batch) => {
    for (const el of root.getElementsByTagName("*")) {
      if (!recs.has(el) || !directText(el) || el.isContentEditable) continue;
      if (!el.closest(NATIVE)) batch.push(el);
    }
  };

  const probePendingInputs = () => {
    if (!pendingInputs.length) return;
    const batch = pendingInputs.filter((el) => el.isConnected && !el.isContentEditable && !el.closest(NATIVE));
    pendingInputs = [];
    if (!batch.length) return;
    for (const el of batch) el.setAttribute("data-ob-in", "?");
    const decided = [];
    for (const el of batch) {
      const cs = getComputedStyle(el);
      const fg = parse(cs.color);
      const tfc = parse(cs.webkitTextFillColor);
      const bg = parse(cs.backgroundColor);
      const glyph = tfc ?? fg;
      const transText = !!glyph && glyph[3] === 0;
      let hasVisBorder = false;
      for (const [side] of BORDER_SIDES) {
        const w = parseFloat(cs[`border${side}Width`]);
        if (!w) continue;
        const st = cs[`border${side}Style`];
        if (st === "none" || st === "hidden") continue;
        const bc = parse(cs[`border${side}Color`]);
        if (bc && bc[3] > 0.05) { hasVisBorder = true; break; }
      }
      const transBg = !bg || bg[3] < 0.06;
      const val = transText ? "t" : (!hasVisBorder && transBg) ? "0" : !hasVisBorder ? "nb" : "ok";
      decided.push([el, val]);
    }
    for (const [el, val] of decided) {
      probedInputs.set(el, val);
      if (val === "ok") el.removeAttribute("data-ob-in");
      else el.setAttribute("data-ob-in", val);
    }
  };

  const nt = [];
  const flushWrites = () => {
    stats.roled += writes.size; // report counter: role writes, including revisits
    const painted = [];
    for (const [el, out] of writes) {
      if (out.native) {
        el.setAttribute("data-ob-native", "");
        continue;
      }
      if (out.bg) el.setAttribute("data-ob-bg", out.bg);
      if (out.fg) el.setAttribute("data-ob-fg", out.fg);
      if (out.bd) el.setAttribute("data-ob-bd", out.bd);
      if (out.bds) for (const [attr, val] of Object.entries(out.bds)) el.setAttribute(`data-ob-${attr}`, val);
      if (out.gi) el.setAttribute("data-ob-gi", "");
      if (out.tf) el.setAttribute("data-ob-tf", "");
      if (out.fade) el.setAttribute("data-ob-fade", out.fade);
      if (out.pb) el.setAttribute("data-ob-pb", out.pb);
      if (out.pa) el.setAttribute("data-ob-pa", out.pa);
      if (out.mk) el.setAttribute("data-ob-mk", out.mk);
      if (out.sf) el.setAttribute("data-ob-sf", out.sf);
      if (out.ss) el.setAttribute("data-ob-ss", out.ss);
      if (out.ic) el.setAttribute("data-ob-ic", "1");
      if (out.opaque) el.setAttribute("data-ob-opaque", "");
      if (out.blend) el.setAttribute("data-ob-blend", "");
      if ((out.bg && out.bg !== "0" && out.bg !== "v") || out.fg?.startsWith("o-")) painted.push(el);
      if (recs.get(el)?.tr) {
        el.setAttribute("data-ob-nt", "");
        nt.push(el);
      }
    }
    writes.clear();
    probePendingInputs();
    verify(painted);
    if (hostsAdded) {
      hostsAdded = false;
      recheckHosts(100);
    }
    if (nt.length) {
      // Held for one rendered frame so the change from the site's colours to
      // ours is not animated by the site's own transitions.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        for (const el of nt.splice(0)) el.removeAttribute("data-ob-nt");
      }));
    }
  };

  // A role is a request, not a result: a site's own `!important` (inline, or
  // more specific than ours) can keep its background or its text colour.
  // Read back what actually rendered, in one batch after all writes so it
  // costs a single style pass, and repair the pairs that lost.
  //  - a surface still painting the opposite polarity becomes a native
  //    island: its subtree keeps the site's own colours, and inherited text
  //    takes the opposite-polarity ink (pages-repaint.css);
  //  - a solid whose text kept the site's colour at under 3:1 drops to its
  //    tint, which the site's (usually light) text reads on.
  const verify = (painted) => {
    if (!painted.length) return;
    const islands = [];
    const demote = new Set();
    let tints = null;
    for (const el of painted) {
      if (!el.isConnected) continue;
      const role = el.getAttribute("data-ob-bg");
      const cs = getComputedStyle(el);
      if (role && !role.startsWith("s-")) {
        const c = parse(cs.backgroundColor);
        if (c && c[3] >= 0.5 && wrongPolarity(c)) islands.push(el);
        continue;
      }
      // A solid itself (its rule carries the on-colour), or on-solid ink.
      const solid = role ? el : recs.get(el)?.opq;
      const sr = solid?.getAttribute?.("data-ob-bg");
      if (!sr?.startsWith("s-") || demote.has(solid)) continue;
      if (role && !directText(el)) continue;
      const sb = parse(getComputedStyle(solid).backgroundColor);
      const tc = parse(cs.color);
      if (!sb || !tc || sb[3] < 0.5) continue;
      const back = sb[3] < 1 ? over(sb, canvasRec?.ab ?? [0, 0, 0, 1]) : sb;
      if (contrast(over(tc, back), back) >= 3) continue;
      // Only if the tint is actually better for the site's colour.
      tints ??= getComputedStyle(ROOT);
      const hue = sr.slice(2);
      const tint = parse(tints.getPropertyValue(`--ob-tint-${hue}`).trim());
      const base = parse(tints.getPropertyValue("--ob-bg").trim());
      if (!tint || !base) continue;
      const tb = tint[3] < 1 ? over(tint, base) : tint;
      if (contrast(over(tc, tb), tb) >= 4.5) demote.add(solid);
    }
    for (const el of islands) {
      if (el.parentElement?.closest("[data-ob-native]")) continue;
      strip(el);
      el.setAttribute("data-ob-native", "");
    }
    for (const el of demote) {
      const hue = el.getAttribute("data-ob-bg").slice(2);
      el.setAttribute("data-ob-bg", `t-${hue}`);
      if (!el.hasAttribute("data-ob-fg")) el.setAttribute("data-ob-fg", "f");
      for (const d of el.querySelectorAll(`[data-ob-fg="o-${hue}"]`)) d.setAttribute("data-ob-fg", "f");
      const rec = recs.get(el);
      if (rec) {
        rec.ctx = "";
        rec.surf = `t-${hue}`;
        rec.fgr = "f";
      }
    }
  };

  // Only elements that declare a transition get data-ob-nt: toggling an
  // attribute on every painted element costs a whole-page style pass.
  const unpaint = (el, final = false) => {
    for (const a of ATTRS) el.removeAttribute(a);
    if (final) {
      for (const a of CLEANUP_ONLY) el.removeAttribute(a);
    } else if (recs.get(el)?.tr && !el.isContentEditable && !el.closest(NATIVE)) {
      el.setAttribute("data-ob-nt", "");
      nt.push(el);
    }
  };
  const strip = (el, final = false) => {
    unpaint(el, final);
    for (const d of el.querySelectorAll(final ? CLEANUP_SELECTOR : ROLE_SELECTOR)) unpaint(d, final);
  };
  const stripShadow = (sr, final = false) => {
    for (const el of sr.querySelectorAll(final ? CLEANUP_SELECTOR : ROLE_SELECTOR)) unpaint(el, final);
  };

  const readCanvas = () => {
    // fullPass holds raw mode through all authored-colour reads.
    const html = parse(getComputedStyle(ROOT).backgroundColor);
    const body = document.body && parse(getComputedStyle(document.body).backgroundColor);
    const scheme = getComputedStyle(ROOT).getPropertyValue("--ob-scheme").trim();
    // No authored canvas: the page was designed on the UA default, which is
    // the opposite of the scheme the classifier found it failing.
    let ab = scheme === "light" ? [18, 18, 18, 1] : [255, 255, 255, 1];
    if (html && html[3] >= 0.06) ab = over(html, ab);
    if (body && body[3] >= 0.06) ab = over(body, ab);
    canvasRec = { ab, lvl: 0, surf: "c", ctx: "", opq: null, fgr: null, ic: false };
  };

  const fullPass = () => {
    pruneDisconnected();
    readPalette();
    strip(ROOT);
    for (const sr of shadowRoots.values()) for (const el of sr.querySelectorAll(ROLE_SELECTOR)) {
      for (const a of ATTRS) el.removeAttribute(a);
    }
    photos.clear();
    videos.clear();
    pinnedEls.clear();
    rectCache.clear();
    pendingInputs = [];
    knownMedia = new WeakSet();
    const body = document.body;
    if (!body) return;
    // Lift both the bridge and repaint canvas for the whole synchronous read phase.
    ROOT.setAttribute("data-ob-raw", "");
    try {
      readCanvas();
      recs.set(body, canvasRec);
      recs.set(ROOT, canvasRec);
      const color = getComputedStyle(body).color;
      const texts = [];
      if (!body.isContentEditable && !ROOT.isContentEditable) {
        // Seed big video/embed rects before walking so overlays preceding <video>
        // in DOM order still detect overlap on the first pass.
        seedVideos(body);
        for (const sr of shadowRoots.values()) seedVideos(sr);
        for (let ch = body.firstElementChild; ch; ch = ch.nextElementSibling) walk(ch, canvasRec, color, texts);
      }
      photoPass(texts);
    } finally {
      ROOT.removeAttribute("data-ob-raw");
    }
    // Roles and the token bridge land in one synchronous batch, so no frame
    // shows one without the other and the read-back in flushWrites checks
    // the final page in a single style pass.
    if (!ROOT.hasAttribute("data-ob-bridge")) ROOT.setAttribute("data-ob-bridge", "");
    flushWrites();
    // html/body are not walked as role surfaces. Verify their actual pair too:
    // inline !important can defeat the canvas while theme ink still lands.
    const hs = getComputedStyle(ROOT), bs = getComputedStyle(body);
    const back = over(parse(bs.backgroundColor), over(parse(hs.backgroundColor), [255,255,255,1]));
    const ink = parse(bs.webkitTextFillColor || bs.color);
    if (ink && contrast(over(ink, back), back) < 4.5) throw new Error("unreadable repaint canvas");
  };

  // Nearest ancestor we have a record for, crossing shadow boundaries.
  const parentOf = (el) => el.assignedSlot ?? el.parentElement ?? el.getRootNode().host ?? null;
  const context = (el) => {
    for (let p = parentOf(el); p; p = parentOf(p)) {
      const rec = recs.get(p);
      if (rec) return [rec, getComputedStyle(p).color];
      if (p === document.body || p === ROOT) break;
    }
    return null;
  };

  // Scan the current paint without disturbing existing pairs or the canvas.
  const rescan = () => {
    pruneDisconnected();
    rectCache.clear();
    const body = document.body;
    if (body.isContentEditable || ROOT.isContentEditable || body.hasAttribute("data-ob-native") || ROOT.hasAttribute("data-ob-native")) return;
    if (!body.checkVisibility?.() && (getComputedStyle(body).display === "none" || getComputedStyle(ROOT).display === "none")) return;
    const parentColors = new WeakMap();
    const parentColor = (el) => {
      const parent = parentOf(el);
      let color = parentColors.get(parent);
      if (color === undefined) {
        color = getComputedStyle(parent).color;
        parentColors.set(parent, color);
      }
      return color;
    };
    const stack = [];
    const pushChildren = (root, rec) => {
      for (let el = root.lastElementChild; el; el = el.previousElementSibling) stack.push([el, rec]);
    };
    const queueCandidate = (el) => {
      if (!changed.has(el)) stats.rescanCandidates++;
      changed.add(el);
    };
    pushChildren(body, recs.get(body));
    while (stack.length) {
      const [el, ancestor] = stack.pop();
      const tag = el.tagName;
      if (el.namespaceURI !== HTML_NS) continue;
      if (VIDEO_MEDIA.has(tag)) {
        const parent = el.parentElement;
        if (parent && !knownMedia.has(el) && recs.has(parent) && bigRect(el.getBoundingClientRect())) {
          knownMedia.add(el);
          videos.add(el);
          queueCandidate(parent.parentElement ?? parent);
        }
        continue;
      }
      if (SKIP.has(tag) || (tag === "INPUT" && !BUTTON_INPUTS.has(el.type))) continue;
      if (el.isContentEditable || el.hasAttribute("data-ob-native")) continue;
      if (PHOTO_MEDIA.has(tag)) {
        const parent = el.parentElement;
        if (parent && !knownMedia.has(el) && recs.has(parent) && bigRect(el.getBoundingClientRect())) {
          knownMedia.add(el);
          photos.set(el, false);
          queueCandidate(parent);
        }
        continue;
      }

      const rec = recs.get(el);
      const sr = shadowRoots.get(el);
      const bgRole = el.getAttribute("data-ob-bg");
      if (bgRole && bgRole !== "0") {
        if (!el.firstElementChild && !sr) continue;
        // A box confirms display isn't none. Check the display property for
        // boxless elements so display:contents still reaches its children.
        if (!el.checkVisibility?.() && getComputedStyle(el).display === "none") continue;
      } else {
        const cs = getComputedStyle(el);
        if (cs.display === "none") continue;
        const bg = rec && parse(cs.backgroundColor);
        if (!rec || (bg && bg[3] >= 0.06 && !isPalette(over(bg, ancestor.ab)))
            || (!el.hasAttribute("data-ob-fade") && cs.backgroundImage.includes("gradient("))) {
          queueCandidate(el);
          continue;
        }
        const leaf = el.childElementCount === 0 && !directText(el);
        if (!el.hasAttribute("data-ob-pb") && !el.hasAttribute("data-ob-pa") && pseudoEligible(el, cs, interactive(el), leaf)) {
          let r = null;
          const box = () => (r ??= el.getBoundingClientRect());
          if (classifyPseudo(el, cs, rec, "::before", box) || classifyPseudo(el, cs, rec, "::after", box)) {
            queueCandidate(el);
            continue;
          }
        }
        if (!el.matches(RESCAN_ROLES) && directText(el)) {
          const fg = parse(cs.color);
          if (fg && !isPalette(fg) && cs.color !== parentColor(el)) {
            queueCandidate(el);
            continue;
          }
        }
      }
      pushChildren(el, rec ?? ancestor);
      if (sr) pushChildren(sr, rec ?? ancestor);
    }
  };

  /* ── Scheduling ───────────────────────────────────────────────────────── */

  const added = new Set();
  const changed = new Set();
  let full = true;
  let fullTimer = 0;
  let rescanPending = false;
  let rescanTimer = 0;
  let frame = 0;
  let stopped = false;
  const styleSig = new WeakMap();

  const active = () => getComputedStyle(ROOT).getPropertyValue("--ob-tier").trim() === "repaint";

  const schedule = () => {
    if (frame || stopped) return;
    frame = requestAnimationFrame(flush);
  };
  const cancelRescan = () => {
    clearTimeout(rescanTimer);
    rescanTimer = 0;
    rescanPending = false;
  };
  const scheduleFull = (delay) => {
    cancelRescan();
    clearTimeout(fullTimer);
    fullTimer = setTimeout(() => {
      fullTimer = 0;
      full = true;
      schedule();
    }, delay);
  };
  const scheduleRescan = (delay) => {
    if (stopped || full || fullTimer || retryTimer || !recs.has(document.body)) return;
    clearTimeout(rescanTimer);
    rescanPending = false;
    rescanTimer = setTimeout(() => {
      rescanTimer = 0;
      rescanPending = true;
      schedule();
    }, delay);
  };

  // A pass that throws must not leave the sheet's theme ink over surfaces it
  // never painted. data-ob-fail lifts the canvas and the forced text colour,
  // so the page shows its own, readable colours while we retry.
  const RETRY = [250, 1000, 4000];
  let failures = 0;
  let retryTimer = 0;
  const fail = (error) => {
    writes.clear();
    pendingInputs = [];
    probedInputs = new WeakMap();
    for (const sr of shadowRoots.values()) stripShadow(sr, true);
    strip(ROOT, true);
    ROOT.removeAttribute("data-ob-bridge");
    ROOT.setAttribute("data-ob-fail", "");
    if (failures++ === 0) console.warn("omarchy painter: pass failed, page left in its own colours", error);
    if (failures > RETRY.length) return stop(true, true);
    retryTimer = setTimeout(() => {
      retryTimer = 0;
      full = true;
      schedule();
    }, RETRY[failures - 1]);
  };

  let waited = 0;
  const flush = () => {
    frame = 0;
    if (stopped) return;
    if (!document.body) return schedule();
    if (!active()) {
      // The sheet can arrive a moment after this script, and the worker
      // removes it again if a provisional repaint verdict is withdrawn.
      if (recs.has(document.body)) return stop();
      if (++waited < 120) schedule();
      return;
    }
    if (retryTimer) return;
    if (full) {
      cancelRescan();
      added.clear();
      changed.clear();
      try {
        // Retry must validate the enabled sheet, not the temporary native view.
        ROOT.removeAttribute("data-ob-fail");
        countPass("full", fullPass);
      } catch (error) {
        return fail(error);
      }
      full = false;
      if (failures) {
        failures = 0;
        ROOT.removeAttribute("data-ob-fail");
      }
      return;
    }
    try {
      if (rescanPending) {
        rescanPending = false;
        if (recs.has(document.body)) countPass("rescan", rescan);
      }
      if (added.size || changed.size) countPass("incremental", incremental);
    } catch (error) {
      // Partial writes are discarded; the next full pass repaints from scratch.
      writes.clear();
      scheduleFull(0);
    }
  };

  const incremental = () => {
    const body = document.body;
    const rootMedia = changed.has(body) && recs.has(body);
    const roots = new Set();
    for (const el of changed) if (el.isConnected) roots.add(el);
    for (const el of added) if (el.isConnected) roots.add(el);
    added.clear();
    changed.clear();
    for (const el of [body, ROOT]) {
      if (!roots.delete(el)) continue;
      if (!recs.has(el)) {
        scheduleFull(0);
        return;
      }
      if (!rootMedia) scheduleRescan(0);
    }
    // Drop roots already covered by an ancestor root.
    for (const el of roots) {
      for (let p = parentOf(el); p; p = parentOf(p)) {
        if (roots.has(p) || p.isContentEditable || p.hasAttribute("data-ob-native")) {
          roots.delete(el);
          break;
        }
      }
    }

    // Walked however large: an incremental walk costs what the insertion
    // did, where a full pass costs the whole document again.
    const jobs = new Map();
    for (const el of roots) {
      if (el.closest?.("[data-ob-native]")) continue; // an island keeps the site's colours
      const ctx = context(el);
      if (!ctx) {
        // Nothing recorded above it: only a pass that never completed.
        scheduleFull(0);
        return;
      }
      jobs.set(el, ctx);
    }
    readPalette();
    rectCache.clear();
    pendingInputs = [];
    for (const el of jobs.keys()) strip(el);
    for (const [host, sr] of shadowRoots) {
      for (let el = host; el; el = el.parentElement ?? el.getRootNode().host) {
        if (jobs.has(el)) {
          stripShadow(sr);
          break;
        }
      }
    }
    // Snap newly transitioning roots (e.g. a transparent toolbar gaining a
    // white background + transition on scroll) so walk() reads the target colour.
    for (const el of jobs.keys()) {
      if (el.hasAttribute("data-ob-nt") || el.isContentEditable || el.closest(NATIVE)) continue;
      if (/[1-9]/.test(getComputedStyle(el).transitionDuration)) {
        el.setAttribute("data-ob-nt", "");
        nt.push(el);
      }
    }
    foundVeiled = false;
    const batchTexts = [];
    for (const el of jobs.keys()) seedVideos(el);
    for (const [el, [rec, color]] of jobs) walk(el, rec, color, batchTexts);
    // A new full-viewport photo layer can sit behind text we did not revisit.
    if (foundVeiled) scheduleFull(50);
    // Media immediately under body can overlap text across siblings.
    if (rootMedia) collectPhotoTexts(body, batchTexts);
    photoPass(batchTexts);
    flushWrites();
  };

  // Custom properties count only when they hold a colour: pages that drive
  // animation through them (--mouse-x, --progress) would otherwise re-walk a
  // subtree every frame.
  const COLORISH = /#|rgb|hsl|lab|lch|color/i;
  const inlineSig = (el) => {
    const s = el.style;
    let sig = `${s.color}|${s.background}|${s.backgroundColor}|${s.backgroundImage}|${s.borderColor}|${s.display}|${s.visibility}`;
    for (let i = 0; i < s.length; i++) {
      if (s[i].startsWith("--")) {
        const v = s.getPropertyValue(s[i]);
        if (COLORISH.test(v)) sig += `|${s[i]}:${v}`;
      }
    }
    return sig;
  };

  // A stylesheet arriving or changing restyles elements already walked, which
  // no childList record on those elements will report.
  const isSheet = (n) => n.nodeType === 1 && (n.tagName === "STYLE"
    || (n.tagName === "LINK" && /stylesheet/i.test(n.rel)));

  const insideEditor = (el) => {
    // Noneditable chips and SVG elements can still be saved with the editor.
    for (let p = el; p; p = parentOf(p)) {
      if (p.isContentEditable) return true;
    }
    return false;
  };

  const onMutations = (records) => {
    stats.observerCallbacks++; // report counter
    let sheets = false;
    let removed = false;
    const editorRoots = new Set();
    for (const r of records) {
      if (!r.target.isConnected || r.target.ownerDocument && r.target.ownerDocument !== document) continue;
      if (r.type === "childList") {
        if (r.target.nodeName === "STYLE") {
          sheets = true;
          continue;
        }
        for (const n of r.addedNodes) {
          if (isSheet(n)) sheets = true;
          else if (n.nodeType === 1) {
            // Clean a moved subtree at delivery, before the frame skips it.
            if (insideEditor(n)) editorRoots.add(n);
            else added.add(n);
          } else if (n.nodeType === 3 && r.target.nodeType === 1 && !recs.has(r.target)) added.add(r.target);
        }
        for (const n of r.removedNodes) {
          if (n.nodeType !== 1) continue;
          removed = true;
          if (isSheet(n)) sheets = true;
        }
      } else if (r.type === "attributes") {
        const el = r.target;
        if (r.attributeName === "contenteditable") {
          if (el.isContentEditable) {
            editorRoots.add(el);
          } else if (el.hasAttribute("data-ob-native")) {
            el.removeAttribute("data-ob-native");
          }
          if (el === document.body || el === ROOT) full = true;
          else changed.add(el);
          continue;
        }
        if (r.attributeName === "style") {
          const sig = inlineSig(el);
          if (styleSig.get(el) === sig) continue;
          styleSig.set(el, sig);
          if (!recs.has(el) && sig === "||||||") continue;
        }
        if (el.tagName === "INPUT" && !BUTTON_INPUTS.has(el.type) && probedInputs.has(el)) {
          probedInputs.delete(el);
        }
        if ((el === document.body || el === ROOT) && recs.has(el)) scheduleRescan(0);
        else changed.add(el);
      }
    }
    for (const el of editorRoots) strip(el, true);
    if (removed || editorRoots.size) cleanShadowRoots(removed, editorRoots);
    if (removed) pruneDisconnectedNodes();
    // A hidden tab can keep receiving records while its animation frame waits.
    if (document.hidden && added.size + changed.size > 1000) {
      added.clear();
      changed.clear();
      full = true;
    }
    if (sheets) scheduleRescan(100);
    if (full || added.size || changed.size) schedule();
  };

  const observer = new MutationObserver(onMutations);
  // Attributes that sites style state on: a white panel shown by removing
  // `hidden` or setting data-state="open" is new to us as surely as an insert.
  const OBSERVE = {
    childList: true, subtree: true, attributes: true,
    attributeFilter: ["class", "style", "hidden", "open", "disabled", "data-state", "data-theme",
      "data-bs-theme", "data-mode", "aria-expanded", "aria-selected", "aria-current", "aria-checked",
      "aria-pressed", "contenteditable"],
  };

  /* ── Shadow roots ─────────────────────────────────────────────────────── */

  let sheet = null;
  const shadowFallbacks = new WeakMap(); // explicit stop removes any fallback sheet
  const seenShadows = new WeakSet();
  const adopt = (sr) => {
    const host = sr.host;
    if (shadowRoots.has(host)) return;
    shadowRoots.set(host, sr);
    pendingHosts.delete(host);
    if (seenShadows.has(sr)) stripShadow(sr); // a cached view reattached
    else seenShadows.add(sr);
    if (SHADOW_CSS) try {
      sheet ??= (() => {
        const s = new CSSStyleSheet();
        s.replaceSync(SHADOW_CSS);
        return s;
      })();
      if (!sr.adoptedStyleSheets.includes(sheet)) sr.adoptedStyleSheets = [...sr.adoptedStyleSheets, sheet];
    } catch {
      if (shadowFallbacks.get(sr)?.parentNode !== sr) {
        const style = document.createElement("style");
        style.textContent = SHADOW_CSS;
        sr.append(style);
        shadowFallbacks.set(sr, style);
      }
    }
    observer.observe(sr, OBSERVE);
    sr.addEventListener("scroll", onScroll, { capture: true, passive: true, signal: lifeAbort.signal });
    sr.addEventListener("transitionend", onTransitionEnd, { capture: true, passive: true, signal: lifeAbort.signal });
  };

  // Custom elements usually attach their shadow root on upgrade, after we have
  // already walked them, and attachShadow fires no mutation.
  let hostTimer = 0;
  const recheckHosts = (delay) => {
    clearTimeout(hostTimer);
    hostTimer = setTimeout(() => {
      if (stopped) return;
      pruneDisconnected();
      for (const el of pendingHosts) {
        if (shadowOf(el)) {
          pendingHosts.delete(el);
          changed.add(el);
        }
      }
      if (changed.size) schedule();
      if (pendingHosts.size && delay < 4000) recheckHosts(delay * 2);
    }, delay);
  };

  // An <img>/<video> without dimensions is 0x0 until it loads, so the pass that
  // met it could not tell it was media. Recheck nearby text over newly sized
  // photos and un-veil overlays over newly sized videos.
  const recheckMedia = () => {
    if (stopped || !recs.has(document.body)) return;
    const freshPhotos = [];
    const freshVideos = [];
    for (const tag of ["IMG", "CANVAS"]) {
      for (const el of document.getElementsByTagName(tag)) {
        if (knownMedia.has(el) || !el.parentElement || !recs.has(el.parentElement)) continue;
        if (!bigRect(el.getBoundingClientRect())) continue;
        knownMedia.add(el);
        photos.set(el, false);
        freshPhotos.push(el);
      }
    }
    for (const tag of ["VIDEO", "IFRAME", "EMBED", "OBJECT"]) {
      for (const el of document.getElementsByTagName(tag)) {
        if (knownMedia.has(el) || !el.parentElement || !recs.has(el.parentElement)) continue;
        if (!bigRect(el.getBoundingClientRect())) continue;
        knownMedia.add(el);
        videos.add(el);
        freshVideos.push(el);
      }
    }
    if (freshPhotos.length) {
      const scopes = new Set(freshPhotos.map((el) => el.parentElement.parentElement ?? el.parentElement));
      const batch = [];
      for (const c of scopes) collectPhotoTexts(c, batch);
      photoPass(batch);
      flushWrites();
    }
    if (freshVideos.length) {
      for (const el of freshVideos) {
        const scope = el.parentElement.parentElement ?? el.parentElement;
        if (scope && scope !== document.body && scope !== ROOT) changed.add(scope);
      }
      if (changed.size) schedule();
    }
  };

  /* ── Scroll & Transitions ─────────────────────────────────────────────── */

  const scrolledState = new WeakMap();
  let scrollTimer = 0;

  // Check only sticky/fixed elements plus immediate scroll-container headers
  // (e.g. Gmail's inbox toolbar) so scrolling never triggers a full-body walk.
  const checkPinned = (extras) => {
    if (stopped || !recs.has(document.body)) return;
    rectCache.clear();
    const targets = new Set(pinnedEls);
    if (extras) for (const el of extras) if (el?.isConnected) targets.add(el);
    let queued = false;
    for (const el of targets) {
      if (!el.isConnected || el.isContentEditable || el.closest(NATIVE)) continue;
      const bgRole = el.getAttribute("data-ob-bg");
      const cs = getComputedStyle(el);
      if (cs.display === "none") continue;
      const rec = recs.get(el) ?? canvasRec;
      let r = null;
      const box = () => (r ??= el.getBoundingClientRect());
      const leaf = el.childElementCount === 0 && !directText(el);
      const elig = !el.hasAttribute("data-ob-pb") && !el.hasAttribute("data-ob-pa") && pseudoEligible(el, cs, interactive(el), leaf);
      const pb = elig ? classifyPseudo(el, cs, rec, "::before", box) : null;
      const pa = elig ? classifyPseudo(el, cs, rec, "::after", box) : null;
      const sig = `${bgRole ?? ""}|${cs.backgroundColor}|${cs.backgroundImage}|${pb ?? ""}|${pa ?? ""}`;
      if (pinnedSig.get(el) === sig) continue;
      pinnedSig.set(el, sig);
      if (!bgRole || bgRole === "0") {
        const bg = parse(cs.backgroundColor);
        if ((bg && bg[3] >= 0.06 && !isPalette(over(bg, rec.ab)))
            || (!el.hasAttribute("data-ob-fade") && cs.backgroundImage.includes("gradient("))) {
          changed.add(el);
          queued = true;
          continue;
        }
      }
      if (pb || pa) {
        changed.add(el);
        queued = true;
      }
    }
    if (queued) schedule();
  };

  const onScroll = (event) => {
    if (stopped) return;
    const t = event.target;
    if (!t) return;
    const top = t === document ? (document.scrollingElement?.scrollTop ?? scrollY) : t.scrollTop;
    if (typeof top !== "number") return;
    const down = top > 0;
    if (scrolledState.get(t) === down) return;
    scrolledState.set(t, down);
    const extras = [];
    if (t.nodeType === 1) {
      if (t.previousElementSibling) extras.push(t.previousElementSibling);
      if (t.parentElement?.firstElementChild && t.parentElement.firstElementChild !== t) extras.push(t.parentElement.firstElementChild);
    }
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      scrollTimer = 0;
      checkPinned(extras);
    }, 120);
  };

  const onScrollEnd = () => {
    if (!stopped && pinnedEls.size) checkPinned();
  };

  const onTransitionEnd = (event) => {
    if (stopped || !TRANS_PROPS.has(event.propertyName)) return;
    const el = event.target;
    if (!el || el.nodeType !== 1 || el.namespaceURI !== HTML_NS || !el.isConnected) return;
    if (el === ROOT || el === document.body || el.isContentEditable || el.closest(NATIVE)) return;
    // Never lock transient pointer/focus hover states in as permanent roles.
    if (el.hasAttribute("data-ob-hbg")) return;
    if (!pinnedEls.has(el) && el.matches(":hover, :active, :focus-within")) return;
    const role = el.getAttribute("data-ob-bg");
    const cs = getComputedStyle(el);
    if (!role || role === "0") {
      const bg = parse(cs.backgroundColor);
      if ((bg && bg[3] >= 0.06 && !isPalette(bg)) || (!el.hasAttribute("data-ob-fade") && cs.backgroundImage.includes("gradient("))) {
        changed.add(el);
        schedule();
        return;
      }
    }
    if (event.propertyName === "color" && !el.hasAttribute("data-ob-fg") && directText(el)) {
      const fg = parse(cs.color);
      if (fg && fg[3] >= 0.1 && !isPalette(fg)) {
        changed.add(el);
        schedule();
      }
    }
  };

  /* ── Hover ────────────────────────────────────────────────────────────── */

  // A role masks the site's own hover colour, but an element with no role keeps
  // it — and a light-page row hover (#f5f5f5) under theme-light text is the
  // one state change that would make text vanish. Checked once per element,
  // while it is actually hovered.
  const hoverSeen = new WeakSet();
  const onHover = (event) => {
    if (stopped) return;
    const path = event.composedPath();
    if (path.some((el) => el.nodeType === 1 && (el.isContentEditable || el.matches(NATIVE)))) return;
    for (let i = 0; i < path.length && i < 6; i++) {
      const el = path[i];
      if (el.nodeType !== 1 || hoverSeen.has(el) || el === document.body || el === ROOT) continue;
      if (el.namespaceURI !== HTML_NS) continue;
      const role = el.getAttribute("data-ob-bg");
      if (role && role !== "0") continue;
      if (!el.matches(":hover")) continue;
      hoverSeen.add(el);
      const c = parse(getComputedStyle(el).backgroundColor);
      if (c && c[3] >= 0.06 && !isPalette(c)) el.setAttribute("data-ob-hbg", "");
    }
  };

  /* ── Lifecycle ────────────────────────────────────────────────────────── */

  // The sheet is gone (a provisional verdict withdrawn, or a reinstall):
  // remove every trace, shadow roots included, and release the guard so a
  // later injection starts a fresh painter rather than finding a dead one.
  /* Explicit stop and restart. The existing provisional lifecycle also uses stop(). */
  const stop = (explicit = false, failed = false) => {
    stopped = true;
    if (!failed) chrome.runtime.onMessage.removeListener(onStop);
    observer.disconnect();
    cancelAnimationFrame(frame);
    clearTimeout(fullTimer);
    cancelRescan();
    clearTimeout(retryTimer);
    clearTimeout(hostTimer);
    clearTimeout(scrollTimer);
    lifeAbort.abort();
    removeEventListener("mouseover", onHover, true);
    removeEventListener("resize", onResize);
    document.removeEventListener("load", onStylesheetLoad, true);
    removeEventListener("load", onWindowLoad);
    strip(ROOT, true);
    sheet?.replaceSync(""); // a disconnected cached root may still hold this sheet
    for (const sr of shadowRoots.values()) {
      stripShadow(sr, true);
      if (sheet && sr.adoptedStyleSheets.includes(sheet)) sr.adoptedStyleSheets = sr.adoptedStyleSheets.filter((s) => s !== sheet);
      shadowFallbacks.get(sr)?.remove();
      shadowFallbacks.delete(sr);
    }
    shadowRoots.clear();
    pendingHosts.clear();
    photos.clear();
    videos.clear();
    pinnedEls.clear();
    rectCache.clear();
    pendingInputs = [];
    probedInputs = new WeakMap();
    added.clear();
    changed.clear();
    for (const el of nt.splice(0)) el.removeAttribute("data-ob-nt");
    delete ROOT.dataset.obTier; // a dead painter must not leave the repaint rules live
    if (failed) return; // keep the fail gate and the listener for a later switch
    ROOT.removeAttribute("data-ob-bridge"); // relinquish the painter's bridge ownership
    ROOT.removeAttribute("data-ob-fail");
    ROOT.removeAttribute("data-ob-raw");
    window.__obPainter = false;
    if (explicit) return;
    // Withdrawn because the page turned out to match the scheme: then it is
    // one bridge.js would have bridged.
    const own = [document.body, document.body?.firstElementChild, ROOT]
      .map((el) => el && parse(getComputedStyle(el).backgroundColor)).find((c) => c && c[3] > 0.5);
    if (own && (dark ? luminance(own) <= DARK_MAX : luminance(own) >= LIGHT_MIN)) {
      ROOT.setAttribute("data-ob-bridge", "");
    }
  };

  const onStop = (message, _sender, respond) => {
    if (message?.type !== "ob-stop") return;
    stop(true);
    respond(true);
  };
  const onStylesheetLoad = (event) => {
    const node = event.target;
    if (node && isSheet(node)) scheduleRescan(100);
  };
  const onWindowLoad = () => requestAnimationFrame(recheckMedia);
  chrome.runtime.onMessage.addListener(onStop);
  /* End explicit stop and restart. */

  // Media queries re-style on width; height alone rarely moves a breakpoint.
  let lastWidth = innerWidth;
  const onResize = () => {
    if (innerWidth === lastWidth || stopped) return;
    lastWidth = innerWidth;
    scheduleRescan(250);
  };

  ROOT.dataset.obTier = "repaint";
  observer.observe(document, OBSERVE);
  addEventListener("mouseover", onHover, { capture: true, passive: true });
  addEventListener("resize", onResize, { passive: true });
  document.addEventListener("scroll", onScroll, { capture: true, passive: true, signal: lifeAbort.signal });
  document.addEventListener("scrollend", onScrollEnd, { capture: true, passive: true, signal: lifeAbort.signal });
  document.addEventListener("transitionend", onTransitionEnd, { capture: true, passive: true, signal: lifeAbort.signal });
  // Late stylesheets change authored colours wholesale; re-read once they land.
  document.addEventListener("load", onStylesheetLoad, true);
  addEventListener("load", onWindowLoad, { once: true });
  schedule();
})();
