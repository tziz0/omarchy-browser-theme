/* Omarchy page engine — per-document design-token bridge gate.
 * Repaint pages leave bridge ownership to the painter. Other pages opt in
 * only when their authored canvas matches the palette, with one load retry.
 */
(() => {
  "use strict";
  const DARK_MAX = 0.34;
  const LIGHT_MIN = 0.58;
  let ctx2d = null;
  const parseColor = (value) => {
    if (!value) return null;
    let r, g, b, alpha;
    if (value.startsWith("rgb")) {
      const n = value.slice(value.indexOf("(") + 1, -1).split(/[\s,/]+/).filter(Boolean);
      if (n.length < 3) return null;
      [r, g, b] = n.slice(0, 3).map((c) => parseFloat(c) * (c.endsWith("%") ? 2.55 : 1));
      alpha = n.length > 3 ? parseFloat(n[3]) / (n[3].endsWith("%") ? 100 : 1) : 1;
    } else {
      // Computed oklch()/color() values need conversion to sRGB, as in painter.js.
      try {
        ctx2d ??= Object.assign(document.createElement("canvas"), { width: 1, height: 1 })
          .getContext("2d", { willReadFrequently: true });
        ctx2d.clearRect(0, 0, 1, 1);
        ctx2d.fillStyle = value;
        ctx2d.fillRect(0, 0, 1, 1);
        const d = ctx2d.getImageData(0, 0, 1, 1).data;
        [r, g, b, alpha] = [d[0], d[1], d[2], d[3] / 255];
      } catch {
        return null;
      }
    }
    if (!(alpha > 0.5)) return null; // see-through: carries no signal
    const lin = (c) => {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  };

  const root = document.documentElement;
  const rerun = globalThis.__obBridgeRerun === true;
  delete globalThis.__obBridgeRerun;
  globalThis.__obBridgeRetry?.abort();
  const style = getComputedStyle(root);
  if (root.dataset.obTier === "repaint") return;
  const readScheme = () => style.getPropertyValue("--ob-scheme").trim();
  const scheme = readScheme();
  if (scheme !== "dark" && scheme !== "light") return;

  // A disabled early sheet hides its computed marker until enabled again.
  const early = root.hasAttribute("data-ob-nobridge") ||
    style.getPropertyValue("--ob-bridge-early").trim() === "1";

  const matches = (raw) => {
    if (raw) root.setAttribute("data-ob-raw", "all");
    let bodyBg, shellBg, htmlBg, declared;
    try {
      const body = document.body;
      bodyBg = body && getComputedStyle(body).backgroundColor;
      shellBg = body?.firstElementChild && getComputedStyle(body.firstElementChild).backgroundColor;
      htmlBg = style.backgroundColor;
      declared = (style.colorScheme || "normal").toLowerCase();
    } finally {
      if (raw) root.removeAttribute("data-ob-raw");
    }
    const luminance = (bodyBg && parseColor(bodyBg)) ??
      (shellBg && parseColor(shellBg)) ?? parseColor(htmlBg);
    return luminance === null ? declared.includes(scheme) :
      scheme === "dark" ? luminance <= DARK_MAX : luminance >= LIGHT_MIN;
  };

  const decide = (match) => {
    if (early) {
      root.removeAttribute("data-ob-bridge");
      root.toggleAttribute("data-ob-nobridge", !match);
    } else {
      root.toggleAttribute("data-ob-bridge", match);
    }
    // A rendered match can be the early tokens' own canvas. Only a raw
    // match renews a positive verdict's lifetime.
    if (early && match && !raw) return;
    try {
      chrome.runtime.sendMessage({ type: "ob-bridge", match, scheme,
        actualDark: matchMedia("(prefers-color-scheme: dark)").matches,
        document: performance.timeOrigin }).catch(() => {});
    } catch {
      /* Extension context torn down during navigation. */
    }
  };

  // The early tokens can paint a light page's canvas dark. A page that
  // declares only the other scheme gets a raw read before it keeps them.
  const declared = (style.colorScheme || "normal").toLowerCase();
  const doubt = early && !declared.includes(scheme) &&
    declared.includes(scheme === "dark" ? "light" : "dark");
  const raw = rerun || !early || doubt;
  const match = matches(raw);
  if (match || rerun || document.readyState === "complete") {
    decide(match);
  } else {
    const retry = globalThis.__obBridgeRetry = new AbortController();
    addEventListener("load", () => {
      delete globalThis.__obBridgeRetry;
      if (readScheme() === scheme && root.dataset.obTier !== "repaint")
        decide(matches(raw));
    }, { once: true, passive: true, signal: retry.signal });
  }
})();
