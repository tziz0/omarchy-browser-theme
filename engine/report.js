/* Execute in the same isolated top-frame world as painter.js. */
(() => {
  const attributes = Object.create(null);
  const roots = [document];
  for (const root of roots) {
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) roots.push(element.shadowRoot);
      for (const attr of element.attributes) {
        if (!attr.name.startsWith("data-ob-")) continue;
        const counts = attributes[attr.name] ??= Object.create(null);
        counts[attr.value] = (counts[attr.value] ?? 0) + 1;
      }
    }
  }

  const timing = performance.getEntriesByType("navigation")[0]?.toJSON() ?? null;
  if (timing) {
    delete timing.name; // It carries the unstripped document URL.
    for (const entry of timing.serverTiming ?? []) delete entry.description;
  }
  const longAnimationFrames = PerformanceObserver.supportedEntryTypes.includes("long-animation-frame")
    ? performance.getEntriesByType("long-animation-frame").map(({ startTime, duration, blockingDuration,
        renderStart, styleAndLayoutStart, firstUIEventTimestamp }) =>
        ({ startTime, duration, blockingDuration, renderStart, styleAndLayoutStart, firstUIEventTimestamp }))
    : null;
  const memory = performance.memory;
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const bridge = {
    "data-ob-bridge": root.hasAttribute("data-ob-bridge"),
    "data-ob-nobridge": root.hasAttribute("data-ob-nobridge"),
    "--ob-bridge-early": style.getPropertyValue("--ob-bridge-early").trim() || null,
  };
  const surfaces = ["bg", "surface-1", "surface-2", "surface-3", "overlay", "sunken"]
    .map((name) => style.getPropertyValue("--ob-" + name).trim());
  let quality = null;
  try {
    quality = globalThis.__obReportProbe?.(surfaces, style.getPropertyValue("--ob-scheme").trim()) ?? null;
  } catch (error) {
    quality = { error: error.message };
  }
  return { attributes, bridge, painter: globalThis.__obPainterStats ?? null, navigation: timing, longAnimationFrames,
    memory: memory ? { jsHeapSizeLimit: memory.jsHeapSizeLimit, totalJSHeapSize: memory.totalJSHeapSize,
      usedJSHeapSize: memory.usedJSHeapSize } : null, quality };
})();
