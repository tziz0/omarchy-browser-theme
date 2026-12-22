/* Omarchy page engine — one-shot tier classifier.
 *
 * Runs at most twice in the lifetime of an origin, then never again: once the
 * verdict is stored the service worker rewrites this script's excludeMatches
 * so the origin stops loading it entirely. Steady state on a known site is
 * zero JavaScript.
 *
 * Cost per run: two getComputedStyle reads on elements the engine has already
 * styled (so no extra layout is forced), no DOM traversal, no observers, no
 * timers, no per-node work.
 */

(() => {
  "use strict";

  const DARK_MAX = 0.34; // relative luminance below this reads as a dark canvas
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

  const classify = (want) => {
    const root = document.documentElement;
    const rootStyle = getComputedStyle(root);

    // body, then the app shell it usually wraps, then the root. Three O(1)
    // reads on elements that are already styled — no traversal, no extra
    // layout — because plenty of app shells leave body transparent and paint
    // their canvas on the first wrapper instead.
    //
    // These must be the page's own colours. On the settle read a provisional
    // repaint is already live: data-ob-raw lifts the repaint canvas off
    // html/body for the read, and the painter (same content-script world)
    // reports the shell's authored colour from under its role. Reading the
    // repainted values instead measured our own canvas and withdrew every
    // provisional repaint as "already dark".
    const shell = document.body?.firstElementChild;
    root.setAttribute("data-ob-raw", "all");
    const bodyBg = document.body && getComputedStyle(document.body).backgroundColor;
    const htmlBg = rootStyle.backgroundColor;
    const declared = (rootStyle.colorScheme || "normal").toLowerCase();
    const shellBg = shell && (window.__obAuthorBg?.(shell) ?? getComputedStyle(shell).backgroundColor);
    root.removeAttribute("data-ob-raw");
    const luminance =
      (bodyBg && parseColor(bodyBg)) ??
      (shellBg && parseColor(shellBg)) ??
      parseColor(htmlBg);

    if (luminance === null) {
      // Nothing opaque behind the content: the UA canvas decides, and that
      // follows the page's declared color-scheme.
      return declared.includes(want) ? "harmonize" : "repaint";
    }

    const rendersDark = luminance <= DARK_MAX;
    const rendersLight = luminance >= LIGHT_MIN;
    if (want === "dark") return rendersDark ? "harmonize" : "repaint";
    return rendersLight ? "harmonize" : "repaint";
  };

  const readScheme = () => getComputedStyle(document.documentElement).getPropertyValue("--ob-scheme").trim();
  const scheme = readScheme();
  if (scheme !== "dark" && scheme !== "light") return;
  if (window.__obClassification?.scheme === scheme && document.readyState !== "complete") {
    return window.__obClassification;
  }

  const first = classify(scheme);
  if (first === null) return;
  const run = globalThis.__obClassificationRun = (globalThis.__obClassificationRun ?? 0) + 1;
  const classification = window.__obClassification = { tier: first, scheme, run };

  const report = (tier, final, provisional) => {
    try {
      chrome.runtime.sendMessage({ type: "ob-tier", tier, final, provisional, scheme, run,
        actualDark: matchMedia("(prefers-color-scheme: dark)").matches,
        document: performance.timeOrigin }).catch(() => {});
    } catch {
      /* extension context torn down mid-navigation; nothing to do */
    }
  };

  if (document.readyState === "complete") {
    report(first, true);
    return { tier: first, scheme };
  }

  // Theme what the user is looking at now — a late repaint is a visible flash —
  // but do not commit the verdict yet. Client-rendered apps mount their shell
  // after document_end, so a page that measures light here may well be dark a
  // moment later; committing immediately pinned those to `repaint` for the full
  // 30-day TTL, and the repaint then masks the evidence needed to notice.
  if (first === "repaint") report("repaint", false);

  // One more read after load, which is the earliest an app-painted canvas is
  // measurable. First visit to an origin only: once a verdict is stored the
  // worker excludes this script from the origin entirely.
  const settle = () => {
    if (window.__obClassification === classification && readScheme() === scheme) {
      report(classify(scheme) ?? first, true, first);
    }
  };
  addEventListener("load", settle, { once: true, passive: true });
  return { tier: first, scheme };
})();
