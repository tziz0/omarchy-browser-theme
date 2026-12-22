globalThis.__obReportProbe = // A function expression evaluated in an
// isolated page world. Look at computed paint, without using engine roles.
((surfaceColors, scheme) => {
  const W = innerWidth, H = innerHeight;
  const whites = [255, 255, 255, 1], blacks = [0, 0, 0, 1];
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const cx = canvas.getContext("2d", { willReadFrequently: true });
  const memo = new Map();
  function rgba(css) {
    if (!memo.has(css)) {
      cx.clearRect(0, 0, 1, 1);
      cx.fillStyle = "#000";
      cx.fillStyle = css;
      cx.fillRect(0, 0, 1, 1);
      const d = cx.getImageData(0, 0, 1, 1).data;
      memo.set(css, [d[0], d[1], d[2], d[3] / 255]);
    }
    return memo.get(css);
  }
  const over = (top, bot) => {
    const a = top[3];
    return [0, 1, 2].map(i => top[i] * a + bot[i] * (1 - a)).concat(1);
  };
  const lin = c => (c /= 255, c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4);
  const lum = c => .2126 * lin(c[0]) + .7152 * lin(c[1]) + .0722 * lin(c[2]);
  const ratio = (a, b) => {
    const x = lum(a), y = lum(b);
    return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
  };
  function oklab(color) {
    const [r, g, b] = color.map(lin);
    const l = Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b);
    const m = Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b);
    const s = Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b);
    return [.2104542553 * l + .793617785 * m - .0040720468 * s,
      1.9779984951 * l - 2.428592205 * m + .4505937099 * s,
      .0259040371 * l + .7827717662 * m - .808675766 * s];
  }
  const palette = surfaceColors.map(color => oklab(rgba(color)));
  const wrong = c => scheme === "dark" ? lum(c) > .35 : lum(c) < .05;
  const media = e => /^(img|video|canvas|picture|iframe|embed|object|svg)$/i.test(e.localName);
  const colorsIn = s => s.match(/(?:rgba?|color|oklab|oklch|hsla?)\([^()]*\)|#[0-9a-f]{3,8}\b/gi) || [];
  const parent = e => e.assignedSlot || e.parentElement || e.getRootNode().host;
  function selector(e) {
    const parts = [];
    for (let n = e; n?.nodeType === 1 && parts.length < 4; n = parent(n)) {
      parts.unshift(n.localName + (n.id ? "#" + CSS.escape(n.id) : "") +
        [...n.classList].slice(0, 2).map(c => "." + CSS.escape(c)).join(""));
    }
    return parts.join(" > ").slice(0, 280);
  }

  const elements = [], roots = [document];
  for (const root of roots) {
    for (const e of root.querySelectorAll("*")) {
      elements.push(e);
      if (e.shadowRoot) roots.push(e.shadowRoot);
    }
  }
  const sheets = [];
  // Pointer-events:none boxes are still paint. Let hit testing see them while
  // the probe runs, including in open shadow trees. The PNG is taken first.
  const rule = "*{pointer-events:auto!important}";
  const initial = [scrollX, scrollY];
  const vis = e => e.checkVisibility?.({ opacityProperty: true, visibilityProperty: true,
    contentVisibilityAuto: true }) ?? true;
  const clip = r => [Math.max(0, r.left), Math.min(W, r.right), Math.max(0, r.top), Math.min(H, r.bottom)];
  const drawn = ([left, right, top, bottom]) => right - left >= 1 && bottom - top >= 1;
  let styles = new WeakMap();
  function style(e) {
    if (!styles.has(e)) styles.set(e, getComputedStyle(e));
    return styles.get(e);
  }

  function hitStack(x, y) {
    const seen = new Set(), stack = [];
    function hits(root) {
      for (const e of root.elementsFromPoint(x, y)) {
        if (e.getRootNode() !== root || seen.has(e)) continue;
        if (e.shadowRoot) hits(e.shadowRoot);
        seen.add(e);
        stack.push(e);
      }
    }
    hits(document);
    return stack;
  }

  function paint(stack, { contrast = false } = {}) {
    const layers = [];
    let kind = "canvas", candidates = null;
    scan: for (const element of stack) {
      if (!vis(element)) continue;
      const s = style(element);
      const alpha = Number(s.opacity);
      if (media(element) || /url\(/i.test(s.backgroundImage)) {
        kind = "image";
        candidates = contrast ? [blacks, whites] : [];
        break;
      }
      if (contrast && s.boxShadow !== "none") {
        for (const shadow of s.boxShadow.split(/,(?![^()]*\))/)) {
          if (/\binset\b/.test(shadow) && colorsIn(shadow).length) {
            layers.push(rgba(colorsIn(shadow)[0]));
          }
        }
      }
      if (s.backgroundImage !== "none" && s.backgroundClip !== "text") {
        const stops = colorsIn(s.backgroundImage).map(rgba);
        if (!contrast) return { kind: "unresolved", colors: [] };
        if (stops.length && stops.every(c => c[3] === 1) && alpha === 1) {
          kind = "gradient";
          candidates = stops;
          break scan;
        }
        if (stops.length) layers.push(stops[0]);
      }
      if (s.backgroundClip === "text") continue;
      const base = rgba(s.backgroundColor);
      if (base[3] === 1 && alpha === 1) {
        kind = "color";
        candidates = [base];
        break;
      }
      if (base[3] > 0) layers.push([base[0], base[1], base[2], base[3] * alpha]);
    }
    if (!candidates) {
      // The window's Canvas system color supplies otherwise transparent pages.
      candidates = [rgba(style(document.documentElement).colorScheme.includes("dark") && scheme === "dark"
        ? "rgb(18,18,18)" : "white")];
    }
    return { kind, colors: candidates.map(base => layers.reduceRight((below, top) => over(top, below), base)) };
  }

  function unionArea(rectangles) {
    const xs = [...new Set(rectangles.flatMap(([left, right]) => [left, right]))].sort((a, b) => a - b);
    let total = 0;
    for (let i = 1; i < xs.length; i++) {
      const left = xs[i - 1], right = xs[i];
      const spans = rectangles.filter(r => r[0] <= left && r[1] >= right).sort((a, b) => a[2] - b[2]);
      let ymax = 0, height = 0;
      for (const [, , top, bottom] of spans) {
        height += Math.max(0, bottom - Math.max(ymax, top));
        ymax = Math.max(ymax, bottom);
      }
      total += (right - left) * height;
    }
    return total;
  }

  function surfaces() {
    const islands = [];
    for (const e of elements) {
      if (media(e) || !vis(e)) continue;
      const r = clip(e.getBoundingClientRect());
      if (!drawn(r)) continue;
      const w = r[1] - r[0], h = r[3] - r[2];
      if (w * h < W * H / 100 && (w < 48 || h < 48)) continue;
      const css = style(e), bg = rgba(css.backgroundColor);
      if (bg[3] === 1 && Number(css.opacity) === 1 && !/url\(/i.test(css.backgroundImage)
          && css.backgroundClip !== "text" && wrong(bg)) islands.push(r);
    }
    let points = 0, wrongPoints = 0, offPalette = 0, mediaPoints = 0, unresolved = 0;
    for (let row = 0; row < 24; row++) for (let col = 0; col < 32; col++) {
      const stack = hitStack((col + .5) * W / 32, (row + .5) * H / 24);
      const result = paint(stack);
      if (!result.colors.length) {
        if (result.kind === "image") mediaPoints++;
        else unresolved++;
        continue;
      }
      points++;
      const bg = result.colors[0];
      if (wrong(bg)) wrongPoints++;
      const lab = oklab(bg);
      if (palette.every(color => Math.hypot(...color.map((v, i) => v - lab[i])) > .04)) offPalette++;
    }
    return { islands: { count: islands.length, area: unionArea(islands) / (W * H) },
      grid: { points, mediaPoints, unresolved, wrongPoints, offPalette,
        wrong: points ? wrongPoints / points : null,
        off: points && palette.length ? offPalette / points : null } };
  }

  const all = new Map(), first = new Map();
  let unmeasuredInk = 0;
  function contrast(destination) {
    const range = document.createRange();
    for (const e of elements) {
      if (/^(script|style|noscript|title|option|template|head)$/i.test(e.localName) || !vis(e)) continue;
      const cs = style(e);
      const control = /^(input|textarea)$/i.test(e.localName)
        && !/^(hidden|checkbox|radio|color|file|image|range|password)$/i.test(e.type);
      const nodes = control ? (e.value || e.placeholder ? [e] : [])
        : [...e.childNodes].filter(node => node.nodeType === 3 && node.data.trim());
      if (!nodes.length) continue;
      const ink = e.namespaceURI.endsWith("/svg") ? cs.fill
        : (control && !e.value ? getComputedStyle(e, "::placeholder").color : cs.webkitTextFillColor || cs.color);
      if (cs.mixBlendMode !== "normal" || cs.backgroundClip === "text" && cs.backgroundImage !== "none") {
        // The glyph color depends on a pixel operation not captured by CSS color.
        if (drawn(clip(e.getBoundingClientRect()))) unmeasuredInk += nodes.length;
        continue;
      }
      if (!ink || ink === "none" || /url\(/i.test(ink)) continue;
      const fg = [...rgba(ink)];
      for (let p = e; p; p = parent(p)) fg[3] *= Number(style(p).opacity);
      if (fg[3] <= .001) continue;
      const size = parseFloat(cs.fontSize), weight = parseFloat(cs.fontWeight);
      const need = size >= 24 || size >= 18.66 && weight >= 700 ? 3 : 4.5;
      for (const node of nodes) {
        if (node !== e) range.selectNodeContents(node);
        const rects = node === e ? [e.getBoundingClientRect()] : range.getClientRects();
        let worst;
        for (const rect of rects) {
          const bounds = clip(rect);
          if (!drawn(bounds) || scrollY + bounds[2] >= initial[1] + 3 * H) continue;
          const [left, right, top, bottom] = bounds;
          const stack = hitStack(left + Math.min((right - left) / 2, 20), (top + bottom) / 2);
          const i = stack.indexOf(e);
          if (i < 0) continue;
          const layer = paint(stack.slice(i), { contrast: true });
          for (const bg of layer.colors) {
            const q = ratio(over(fg, bg), bg);
            if (!worst || q < worst.ratio) worst = { ratio: q, bg, base: layer.kind };
          }
        }
        if (!worst || destination.get(node)?.ratio <= worst.ratio) continue;
        destination.set(node, { ...worst, need, fg: ink, element: e });
      }
    }
  }
  function tally(map) {
    const failures = [...map.values()].filter(r => r.ratio < r.need).sort((a, b) => a.ratio - b.ratio);
    return { checked: map.size, failures: failures.length,
      worst: failures.slice(0, 10).map(r => ({ selector: selector(r.element), ratio: +r.ratio.toFixed(4),
        need: r.need, fg: r.fg, bg: "rgb(" + r.bg.slice(0, 3).map(Math.round).join(", ") + ")", base: r.base })) };
  }

  try {
    for (const root of chrome.runtime.getURL("").startsWith("moz-extension:") ? [] : roots) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(rule);
      root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
      sheets.push([root, sheet]);
    }
    const surfaceMetrics = surfaces();
    contrast(first);
    for (const [node, result] of first) all.set(node, result);
    let prior = scrollY;
    return { viewport: tally(first), unmeasuredInk, ...surfaceMetrics };
  } finally {
    for (const [root, sheet] of sheets) root.adoptedStyleSheets = root.adoptedStyleSheets.filter(s => s !== sheet);
  }
})
;
