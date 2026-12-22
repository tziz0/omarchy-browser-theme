/* Omarchy browser theme engine. Native messaging is the palette source. */
const api = typeof browser === "undefined" ? chrome : browser;
const gecko = api.runtime.getURL("").startsWith("moz-extension:");
const HOST = "omarchy_browser_theme";
const WEB = ["http://*/*", "https://*/*"];
const LEARNED = "ob-repaint-learned";
const EARLY_TOKENS = "ob-tokens-early";
const CLASSIFIER = "ob-classifier";
const PALETTE = "ob-palette-";
const TTL = 30 * 24 * 60 * 60 * 1000;
const SCHEMES = ["dark", "light"];
const PIN_TIERS = ["off", "media", "harmonize", "repaint"];
const ORIGIN = gecko ? { origin: "USER" } : {};
const TAB_DEADLINE_MS = 2_000;
const TIER_WAIT_MS = 10_000;
const TAB_DEADLINE = Symbol("tab operation timed out");
const readRoutes = () => fetch(api.runtime.getURL("routes.json"), { cache: "no-store" })
  .then((response) => response.json());
const routes = readRoutes();
const targetFor = (tabId) => ({ tabId, frameIds: [0] });
const hostForms = (host) => /[a-z]/i.test(host) && !host.startsWith("[") ? [host, host + "."] : [host];
const patterns = (hosts) => hosts.flatMap((host) => hostForms(host).map((form) => `*://*.${form}/*`));
const exactPatterns = (hosts) => hosts.flatMap((host) => hostForms(host).map((form) => `*://${form}/*`));
const routingHost = (url) => url.hostname.replace(/\.$/, "");
const urlOf = (value) => {
  try {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") return url;
  } catch {}
  return null;
};

let palette;
let mode = "everywhere";
let renderGeneration = 0;
let pendingPalettes = [];
let registeredScheme;
let bridgeExpiryTimer;
let appliedRev;
let port;
let hostError = "";
let retry;
let delay = 250;
let badgeTimer;
let reporting = false;
let switching;
const reports = new Map();
let queue = Promise.resolve();

function enqueue(task) {
  const result = queue.then(task);
  queue = result.catch((error) => console.warn("omarchy:", error));
  return result;
}

function matchesHost(host, domain) {
  return host === domain || host.endsWith("." + domain);
}

function pin(route, host) {
  // The same suffix match is used by the manifest's match patterns.
  for (const tier of PIN_TIERS) {
    const match = route[tier].find((domain) => matchesHost(host, domain));
    if (!match) continue;
    return { tier, source: route.userPins[match] === tier ? "user pin" : "curated pin", pin: match };
  }
  return null;
}

function userHarmonize(route) {
  return route.harmonize.filter((domain) => route.userPins[domain] === "harmonize");
}

function pruneLearned(entries, route, now) {
  let changed = false;
  for (const [host, entry] of Object.entries(entries)) {
    for (const scheme of SCHEMES) {
      if (entry[scheme] && (entry[scheme].at < route.forget?.[host] || now - entry[scheme].at >= TTL)) {
        delete entry[scheme];
        changed = true;
      }
    }
    if (!entry.dark && !entry.light) {
      delete entries[host];
      changed = true;
    }
  }
  return capLearned(entries) || changed;
}

function capLearned(entries) {
  const all = Object.entries(entries);
  if (all.length <= 600) return false;
  const latest = (entry) => Math.max(entry.dark?.at ?? 0, entry.light?.at ?? 0);
  all.sort(([, a], [, b]) => latest(b) - latest(a));
  for (const [host] of all.slice(600)) delete entries[host];
  return true;
}

async function loadLearned(route, selected = mode) {
  if (selected === "everywhere") return { tiers: {}, bridges: {} };
  const stored = await api.storage.local.get(["tiers", "bridges", "engine"]);
  const reset = stored.engine !== route.version;
  const tiers = reset ? {} : stored.tiers ?? {};
  const bridges = reset ? {} : stored.bridges ?? {};
  const now = Date.now();
  const tiersChanged = pruneLearned(tiers, route, now);
  const bridgesChanged = pruneLearned(bridges, route, now);
  if (reset || tiersChanged || bridgesChanged) {
    await api.storage.local.set({ tiers, bridges, engine: route.version });
  }
  return { tiers, bridges };
}

function saveVerdict(entries, host, scheme, value) {
  const now = Date.now();
  Object.defineProperty(entries, host, { value: {
    ...(Object.hasOwn(entries, host) ? entries[host] : {}), [scheme]: { ...value, at: now },
  }, writable: true, enumerable: true, configurable: true });
  capLearned(entries);
}

function bridgeEligible(route, tiers, host, scheme, selected = mode) {
  const { tier } = verdict(route, tiers, host, scheme, selected);
  return tier === "harmonize" || tier === null;
}

function verdict(route, tiers, host, scheme, selected = mode) {
  const pinned = pin(route, host);
  if (selected === "everywhere") {
    if (pinned?.tier === "off" || pinned?.tier === "media") return pinned;
    const userPin = userHarmonize(route).find((domain) => matchesHost(host, domain));
    if (userPin) return { tier: "harmonize", source: "user pin", pin: userPin };
    if (pinned?.tier === "repaint") return pinned;
    return { tier: "repaint", source: "everywhere" };
  }
  if (pinned) return pinned;
  const learned = Object.hasOwn(tiers, host) && tiers[host][scheme];
  return learned ? { tier: learned.tier, source: "learned", scheme, learnedAt: learned.at, ageMs: Date.now() - learned.at }
    : { tier: null, source: "classifier pending", scheme };
}

async function syncRegistrations(route, { tiers, bridges }, scheme, selected = mode) {
  const everywhere = selected === "everywhere";
  const known = everywhere ? [] : Object.keys(tiers).filter((host) => tiers[host][scheme] && !pin(route, host));
  const repaint = known.filter((host) => tiers[host][scheme].tier === "repaint");
  const early = everywhere ? [] : Object.keys(bridges).filter((host) =>
    bridges[host][scheme]?.match && bridgeEligible(route, tiers, host, scheme, selected));
  const staticRepaint = route.staticRepaint ?? route.repaint;
  const dynamicRepaint = route.repaint.filter((host) => !staticRepaint.includes(host));
  const pinned = PIN_TIERS.flatMap((tier) => patterns(route[tier]));
  const start = {
    runAt: "document_start", allFrames: false, persistAcrossSessions: true,
    ...(gecko ? { cssOrigin: "user" } : {}),
  };
  const scripts = everywhere ? [{
    ...start, id: LEARNED, css: ["pages-repaint.css"], js: ["painter.js"],
    matches: WEB, excludeMatches: patterns([...route.off, ...route.media, ...userHarmonize(route), ...staticRepaint]),
  }] : [{
    id: CLASSIFIER, js: ["classifier.js"], matches: WEB,
    excludeMatches: [...pinned, ...exactPatterns(known)],
    runAt: "document_end", allFrames: false, persistAcrossSessions: true,
  }];
  if (repaint.length) scripts.push({
    ...start, id: LEARNED, css: ["pages-repaint.css"], js: ["painter.js"],
    matches: exactPatterns(repaint), excludeMatches: pinned,
  });
  if (!everywhere && dynamicRepaint.length) scripts.push({
    ...start, id: "ob-repaint-pinned", css: ["pages-repaint.css"], js: ["painter.js"],
    matches: patterns(dynamicRepaint), excludeMatches: patterns([...route.off, ...route.media, ...route.harmonize]),
  });
  if (early.length) scripts.push({
    ...start, id: EARLY_TOKENS, css: ["pages-tokens-early.css"], matches: exactPatterns(early),
    excludeMatches: exactPatterns(repaint),
  });

  const existing = new Map((await api.scripting.getRegisteredContentScripts()).map((script) => [script.id, script]));
  const same = (before, after) => Object.entries(after).every(([key, value]) =>
    Array.isArray(value) ? JSON.stringify(before[key] ?? []) === JSON.stringify(value) : before[key] === value);
  for (const script of scripts) {
    const previous = existing.get(script.id);
    if (!previous) await api.scripting.registerContentScripts([script]);
    else if (!same(previous, script)) await api.scripting.updateContentScripts([script]);
  }
  const old = [CLASSIFIER, LEARNED, EARLY_TOKENS, "ob-repaint-pinned"].filter((id) =>
    existing.has(id) && !scripts.some((script) => script.id === id));
  if (old.length) await api.scripting.unregisterContentScripts({ ids: old });
  registeredScheme = scheme;

  // Expire early registrations even when matching documents send no messages.
  // Worker startup also prunes the map if this timer is suspended with it.
  clearTimeout(bridgeExpiryTimer);
  const expiry = Math.min(...early.map((host) => bridges[host][scheme].at + TTL));
  if (Number.isFinite(expiry)) {
    bridgeExpiryTimer = setTimeout(() => void enqueue(async () =>
      syncRegistrations(route, await loadLearned(route), palette.scheme)),
    Math.min(2 ** 31 - 1, Math.max(1, expiry - Date.now())));
  }
}

async function registerPalette(next) {
  const id = PALETTE + next.rev;
  const anyPalette = (script) => script.id.startsWith(PALETTE);
  const existing = (await api.scripting.getRegisteredContentScripts()).filter(anyPalette);
  if (!existing.some((script) => script.id === id)) {
    const route = await routes;
    await api.scripting.registerContentScripts([{
      id, css: [`palette-${next.rev}.css`], matches: WEB, excludeMatches: patterns(route.off),
      allFrames: false, runAt: "document_start", persistAcrossSessions: false,
      ...(gecko ? { cssOrigin: "user" } : {}),
    }]);
  }
  const old = existing.filter((script) => script.id !== id).map((script) => script.id);
  if (old.length) await api.scripting.unregisterContentScripts({ ids: old });
}

function liveCss(item) {
  return item.css.replace(":root, :host {", `:root:root:root, :host {\n  --ob-live-rev: r${item.rev};`);
}

async function execute(target, func, args = []) {
  const [entry] = await api.scripting.executeScript({ target, func, args, injectImmediately: true });
  if (!entry || entry.error) throw new Error(entry?.error ?? "top frame unavailable");
  return entry.result;
}

function tabCall(operation, onLate) {
  const deadlineAt = Date.now() + TAB_DEADLINE_MS;
  let timer;
  let expired = false;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(TAB_DEADLINE);
    }, TAB_DEADLINE_MS);
  });
  const result = Promise.resolve().then(() => operation(deadlineAt)).then((value) => {
    if (expired) onLate?.(value);
    return value;
  });
  return Promise.race([result, deadline]).finally(() => clearTimeout(timer));
}

async function stopPainter(target, run = tabCall) {
  await run(() => api.scripting.removeCSS({ target, files: ["pages-repaint.css"], ...ORIGIN }));
  try {
    const recipient = target.documentIds ? { documentId: target.documentIds[0] } : { frameId: 0 };
    await run(() => api.tabs.sendMessage(target.tabId, { type: "ob-stop" }, recipient));
  } catch (error) {
    if (error === TAB_DEADLINE) throw error;
    // No listener when this document has never run the painter or just navigated.
  }
}

async function startPainter(target, cssPresent, run = tabCall) {
  if (!cssPresent) await run(() => api.scripting.insertCSS({ target, files: ["pages-repaint.css"], ...ORIGIN }));
  await run(() => api.scripting.executeScript({ target, files: ["painter.js"], injectImmediately: true }));
}

function inspectLiveDocument(origin, timeOrigin, rev, css, restoring, tier, reconcile, deadlineAt) {
  const documentId = performance.timeOrigin;
  if (location.origin !== origin || (timeOrigin != null && timeOrigin !== documentId)) return null;
  if (Date.now() >= deadlineAt) return { document: documentId, late: true };
  const style = document.documentElement && getComputedStyle(document.documentElement);
  const live = style?.getPropertyValue("--ob-live-rev").trim();
  const effective = live || style?.getPropertyValue("--ob-registered-rev").trim();
  const sheets = globalThis.__obLiveSheets ?? [];
  // Mode can change the tier without changing the palette revision.
  const painted = !!window.__obPainter;
  const tierCurrent = painted === (tier === "repaint") &&
    (tier !== "repaint" || style?.getPropertyValue("--ob-repaint-sheet").trim() === "1") &&
    !(reconcile && tier === null);
  if (restoring && tierCurrent && effective === "r" + rev && !globalThis.__obPendingTier &&
      sheets.every((sheet) => sheet === css)) return { current: true };

  if (!tierCurrent || globalThis.__obTierWait?.rev !== rev) globalThis.__obTierWait?.cancel();
  delete window.__obClassification;
  globalThis.__obPendingTier = rev;
  // Record the exact text before handing it to insertCSS. A later attempt
  // can clean it up even if the worker lost the insertion acknowledgement.
  globalThis.__obLiveSheets = sheets.includes(css) ? sheets : [...sheets, css];
  const installed = style ? live === "r" + rev : globalThis.__obLiveInstalled === css;
  return { document: documentId, installed, sheets };
}

function prepareLiveTier(timeOrigin, rev, css, tier, scheme, cap, expired, deadlineAt) {
  if (performance.timeOrigin !== timeOrigin) return null;
  if (Date.now() >= deadlineAt) return { late: true };
  globalThis.__obLiveSheets = [css];
  globalThis.__obLiveInstalled = css;
  const media = matchMedia("(prefers-color-scheme: dark)");
  const schemeReady = () => media.matches === (scheme === "dark");
  const needsScheme = !tier || tier === "harmonize";
  const waitingFor = () => {
    // Gecko may commit a document before the parser has made the root.
    if (!document.documentElement) return "root";
    if (!tier && document.readyState === "loading") return "parser";
    if (needsScheme && !schemeReady()) return "scheme";
    return null;
  };

  const deferred = waitingFor();
  const existing = globalThis.__obTierWait;
  const painterState = () => ({ painter: !!window.__obPainter,
    sheet: getComputedStyle(document.documentElement).getPropertyValue("--ob-repaint-sheet").trim() === "1" });
  if (deferred && !expired) {
    const pending = tier !== "repaint" && document.documentElement ? { deferred, ...painterState() } : { deferred };
    if (existing?.rev === rev) return pending;
    existing?.cancel();
    const observer = document.documentElement ? null : new MutationObserver(check);
    const timer = setTimeout(() => finish(true), cap);
    function cancel() {
      clearTimeout(timer);
      observer?.disconnect();
      document.removeEventListener("DOMContentLoaded", check);
      media.removeEventListener("change", check);
      delete globalThis.__obTierWait;
    }
    function finish(expired) {
      cancel();
      chrome.runtime.sendMessage({ type: "ob-retry", rev, document: timeOrigin,
        schemeReady: schemeReady(), expired }).catch(() => {});
    }
    function check() {
      if (!waitingFor()) finish(false);
    }
    globalThis.__obTierWait = { rev, cancel };
    observer?.observe(document, { childList: true });
    if (!tier && document.readyState === "loading") document.addEventListener("DOMContentLoaded", check);
    if (needsScheme) media.addEventListener("change", check);
    return pending;
  }
  existing?.cancel();
  // At the cap a scheme that never flipped (a browser on a fixed appearance)
  // still gets a tier for this document; the learning handler refuses it.
  if (deferred && deferred !== "scheme") return { deferred };
  delete globalThis.__obPendingTier;
  return painterState();
}

async function applyToTab(tabId, url, next, stale, route, tiers, expected = {}) {
  const decision = verdict(route, tiers, routingHost(url), next.scheme, expected.mode);
  if (decision.tier === "off") return null;
  const row = { tabId, host: url.hostname, tier: decision.tier };
  const css = liveCss(next);
  let frame, doc;
  const recover = (value) => {
    const timeOrigin = doc?.document ?? value?.document ?? expected.timeOrigin;
    const documentId = frame?.documentId ?? value?.documentId ?? expected.documentId;
    if (timeOrigin == null && !documentId && !value?.url) return;
    // An API call cannot be cancelled. Reconcile on completion with the then
    // current palette, including a sheet that could have been inserted late.
    void enqueue(() => refreshRestored(tabId, url.href, {
      timeOrigin, documentId, stale: [css, ...stale], expired: expected.expired && palette?.rev === next.rev,
    }));
  };
  const run = (operation) => tabCall(operation, recover);
  try {
    frame = await run(() => api.webNavigation.getFrame({ tabId, frameId: 0 }));
    if (urlOf(frame?.url)?.origin !== url.origin ||
        (expected.documentId && frame.documentId && expected.documentId !== frame.documentId)) {
      if (expected.restore || expected.timeOrigin != null) return null;
      throw new Error("document changed during switch");
    }
    const target = frame.documentId ? { tabId, documentIds: [frame.documentId] } : targetFor(tabId);
    doc = await run((deadlineAt) => execute(target, inspectLiveDocument,
      [url.origin, expected.timeOrigin ?? null, next.rev, css, !!expected.restore, decision.tier, !!expected.reconcile, deadlineAt]));
    if (!doc || doc.current) return null;
    if (doc.late) {
      recover(doc);
      return { ...row, deferred: "deadline" };
    }

    if (!doc.installed) await run(() => api.scripting.insertCSS({ target, css, ...ORIGIN }));
    for (const old of new Set([...doc.sheets, ...stale])) {
      if (old !== css) await run(() => api.scripting.removeCSS({ target, css: old, ...ORIGIN }));
    }
    const state = await run((deadlineAt) => execute(target, prepareLiveTier,
      [doc.document, next.rev, css, decision.tier, next.scheme, TIER_WAIT_MS, !!expected.expired, deadlineAt]));
    if (!state) return null;
    if (state.late) {
      recover(state);
      return { ...row, deferred: "deadline" };
    }
    if (state.painter || state.sheet) await stopPainter(target, run);
    if (state.deferred) return { ...row, deferred: state.deferred };
    let tier = decision.tier;
    if (!tier) {
      const [classified] = await run(() => api.scripting.executeScript({ target, files: ["classifier.js"], injectImmediately: true }));
      if (classified?.result?.scheme === next.scheme) tier = classified.result.tier;
    }
    if (tier === "repaint") {
      const stillPresent = state.sheet && await run(() => execute(target, () =>
        getComputedStyle(document.documentElement).getPropertyValue("--ob-repaint-sheet").trim() === "1"));
      await startPainter(target, stillPresent, run);
    } else {
      const sameDocument = await run((deadlineAt) => execute(target, (time, deadlineAt) => {
        if (performance.timeOrigin !== time) return null;
        if (Date.now() >= deadlineAt) return false;
        globalThis.__obBridgeRerun = true;
        return true;
      }, [doc.document, deadlineAt]));
      if (sameDocument === null) return null;
      if (!sameDocument) {
        recover();
        return { ...row, deferred: "deadline" };
      }
      await run(() => api.scripting.executeScript({ target, files: ["bridge.js"], injectImmediately: true }));
    }
    return { ...row, target, tier };
  } catch (error) {
    if (error === TAB_DEADLINE) return { ...row, deferred: "deadline" };
    throw error;
  }
}

async function measureTab({ tabId, target, host, tier, deferred }, next) {
  if (deferred) return { tabId, host, tier, deferred };
  try {
    const observation = await tabCall(() => execute(target, async () => {
      // Give the painter and style engine a paint opportunity in visible tabs.
      // Hidden tabs can suspend animation frames entirely.
      const visible = document.visibilityState === "visible";
      const framed = visible && await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 400);
        requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(true); }));
      });
      const style = getComputedStyle(document.documentElement);
      const revision = style.getPropertyValue("--ob-live-rev").trim() ||
        style.getPropertyValue("--ob-registered-rev").trim();
      return { at: Date.now(), revision, scheme: style.getPropertyValue("--ob-scheme").trim(),
        bg: style.getPropertyValue("--ob-bg").trim(), canvas: document.body && getComputedStyle(document.body).backgroundColor,
        repaint: style.getPropertyValue("--ob-tier").trim() === "repaint",
        painterFailed: document.documentElement.hasAttribute("data-ob-fail"),
        framed, visible };
    }));
    if (observation.revision !== "r" + next.rev) throw new Error("computed palette revision differs");
    if (observation.repaint !== (tier === "repaint") || observation.painterFailed) {
      throw new Error("computed repaint tier differs or failed");
    }
    return { tabId, host, tier, ...observation, latencyMs: observation.at - next.t_hook };
  } catch (error) {
    if (error === TAB_DEADLINE) return { tabId, host, tier, deferred: "deadline" };
    return { tabId, host, tier, error: error.message };
  }
}

async function applyPalette(next, connection) {
  const route = await routes;
  // A same-theme re-apply can still carry new learning reset requests.
  if (connection) {
    const { forget } = await readRoutes();
    if (JSON.stringify(forget) !== JSON.stringify(route.forget)) registeredScheme = undefined;
    route.forget = forget;
  }
  if (appliedRev === next.rev && registeredScheme === next.scheme) {
    palette = next; // keep native-host browser metadata after boot recovery
    return;
  }
  const learned = await loadLearned(route);
  if (appliedRev === next.rev) {
    await syncRegistrations(route, learned, next.scheme);
    palette = next;
    return;
  }
  const previous = !palette || palette.rev === next.rev ? null : palette;
  const stale = [...new Map([previous, ...pendingPalettes]
    .filter((item) => item && item.rev !== next.rev).map((item) => [item.rev, item])).values()];
  const pending = new Map();
  switching = pending;
  renderGeneration++;
  appliedRev = undefined;
  try {
    // A terminated worker must still know every live sheet it may have left.
    pendingPalettes = [...stale, next];
    await api.storage.session.set({ palette, pendingPalettes });
    await registerPalette(next);
    if (registeredScheme !== next.scheme) await syncRegistrations(route, learned, next.scheme);
    if (gecko) {
      await Promise.all([
        api.browserSettings.overrideContentColorScheme.set({ value: next.scheme }),
        api.theme.update(next.chrome),
      ]);
    }
    // A discarded tab reloads under the registered palette; it has no document to update.
    const tabs = await api.tabs.query({ url: WEB, discarded: false });
    for (const { id, url } of tabs) if (!pending.has(id)) pending.set(id, url);
    // Keep the worker's fallback for pre-tracking sheets and interrupted sweeps.
    const staleCss = stale.map(liveCss);
    const applied = new Map();
    const failures = new Map();
    while (pending.size) {
      const batch = [...pending];
      pending.clear();
      await Promise.all(batch.map(async ([id, value]) => {
        const url = urlOf(value);
        applied.delete(id);
        failures.delete(id);
        if (!url) return;
        try {
          const entry = await applyToTab(id, url, next, staleCss, route, learned.tiers);
          if (entry) applied.set(id, entry);
        } catch (error) {
          failures.set(id, { tabId: id, host: url.hostname, error: error.message });
        }
      }));
    }
    switching = null;
    await api.storage.session.set({ palette: next, pendingPalettes: [] });
    palette = next;
    pendingPalettes = [];
    const samples = await Promise.all([...applied.values()].map((entry) => measureTab(entry, next)));
    appliedRev = failures.size || samples.some((sample) => sample.error) ? undefined : next.rev;
    if (connection && port === connection && (previous || stale.length || next.t_hook > bootTime)) {
      port.postMessage({ type: "applied", rev: next.rev, theme: next.theme, scheme: next.scheme,
        t_hook: next.t_hook, tabs: [...samples, ...failures.values()] });
    }
  } finally {
    switching = null;
  }
}

async function refreshRestored(tabId, value, expected) {
  const url = urlOf(value);
  const next = palette;
  if (!url || !next) return;
  const route = await routes;
  const { tiers } = await loadLearned(route);
  await applyToTab(tabId, url, next, expected.stale ?? [], route, tiers, expected);
}

api.webNavigation.onCommitted.addListener(({ tabId, frameId, url, documentId, transitionQualifiers }) => {
  if (frameId !== 0) return;
  if (switching) switching.set(tabId, url);
  else if (transitionQualifiers?.includes("forward_back")) {
    // Boot is the first task on this queue, including when this commit woke us.
    void enqueue(() => refreshRestored(tabId, url, { documentId, restore: true }));
  }
});

api.runtime.onMessage.addListener((message, sender, respond) => {
  const bridge = message?.type === "ob-bridge" && typeof message.match === "boolean";
  const tier = message?.type === "ob-tier" && ["repaint", "harmonize"].includes(message.tier);
  const retryTier = message?.type === "ob-retry" && typeof message.schemeReady === "boolean" &&
    Number.isFinite(message.document);
  if (sender.frameId !== 0 || !sender.tab || (!bridge && !tier && !retryTier)) return;
  const url = urlOf(sender.url);
  if (!url) return;
  enqueue(async () => {
    if (retryTier) {
      if (message.rev === palette?.rev) {
        await refreshRestored(sender.tab.id, url.href, {
          documentId: sender.documentId, timeOrigin: message.document, expired: message.expired === true,
        });
      }
      return;
    }
    if (mode === "everywhere") return;
    const { scheme, actualDark } = message;
    if (!palette || scheme !== palette.scheme || actualDark !== (scheme === "dark")) return;
    const route = await routes;
    const host = routingHost(url);
    const pinned = pin(route, host);
    if (pinned && (!bridge || pinned.tier !== "harmonize")) return;
    const target = sender.documentId
      ? { tabId: sender.tab.id, documentIds: [sender.documentId] } : targetFor(sender.tab.id);
    const doc = await tabCall(() => execute(target, (time, readSheet, run) => {
      if (performance.timeOrigin !== time || globalThis.__obPendingTier || !document.documentElement) return null;
      if (readSheet && (run === null || window.__obClassification?.run !== run)) return null;
      return { painter: !!window.__obPainter,
        css: readSheet && getComputedStyle(document.documentElement).getPropertyValue("--ob-repaint-sheet").trim() === "1" };
    }, [message.document, tier, message.run ?? null]));
    if (!doc) return;

    if (bridge) {
      if (doc.painter) return;
      const learned = await loadLearned(route);
      if (!bridgeEligible(route, learned.tiers, host, scheme)) return;
      if (learned.bridges[host]?.[scheme]?.match === message.match) return;
      saveVerdict(learned.bridges, host, scheme, { match: message.match });
      await api.storage.local.set({ bridges: learned.bridges });
      await syncRegistrations(route, learned, scheme);
      return;
    }

    if (message.tier === "repaint" && !doc.painter) {
      await startPainter(target, doc.css);
    } else if (message.final && message.provisional === "repaint" && message.tier !== "repaint") {
      await stopPainter(target);
      await tabCall(() => api.scripting.executeScript({ target, files: ["bridge.js"], injectImmediately: true }));
    }
    if (!message.final) return;
    const learned = await loadLearned(route);
    const { tiers, bridges } = learned;
    if (tiers[host]?.[scheme]?.tier === message.tier) return;
    saveVerdict(tiers, host, scheme, { tier: message.tier });
    if (message.tier === "repaint" && bridges[host]?.[scheme]) {
      delete bridges[host][scheme];
      if (!bridges[host].dark && !bridges[host].light) delete bridges[host];
    }
    await api.storage.local.set({ tiers, bridges });
    await syncRegistrations(route, learned, scheme);
  }).then(() => respond(true), () => respond(false));
  return true;
});

function badge(text, title) {
  clearTimeout(badgeTimer);
  void api.action.setBadgeText({ text });
  void api.action.setTitle({ title });
}

function restoreBadge() {
  const title = `Report this page (mode: ${mode})`;
  badge(hostError ? "!" : "", hostError ? `${title}. Omarchy theme host: ${hostError}` : title);
}

function reportBadge(text, title) {
  badge(text, title);
  badgeTimer = setTimeout(restoreBadge, 3500);
}

async function reconcileModeTabs(pending, route, { tiers }, selected, includeOpen = true) {
  if (includeOpen) {
    const tabs = await api.tabs.query({ url: WEB, discarded: false });
    for (const { id, url } of tabs) if (!pending.has(id)) pending.set(id, url);
  }
  while (pending.size) {
    const batch = [...pending];
    pending.clear();
    await Promise.all(batch.map(async ([id, value]) => {
      const url = urlOf(value);
      if (!url) return;
      try {
        await applyToTab(id, url, palette, [], route, tiers, { mode: selected, restore: true, reconcile: true });
      } catch (error) {
        // Navigation and tab closure can invalidate a target. A newer commit
        // is queued separately, and timed-out calls already arrange a retry.
        console.warn("omarchy:", error);
      }
    }));
  }
}

function toggleMode() {
  return enqueue(async () => {
    const route = await routes;
    const selected = mode === "everywhere" ? "native" : "everywhere";
    const previous = await loadLearned(route);
    const learned = await loadLearned(route, selected);
    const pending = new Map();
    switching = pending;
    renderGeneration++;
    let swept = false;
    try {
      if (palette) {
        await syncRegistrations(route, learned, palette.scheme, selected);
        swept = true;
        await reconcileModeTabs(pending, route, learned, selected);
      }
      await api.storage.local.set({ native: selected === "native" });
      mode = selected;
      if (palette && pending.size) await reconcileModeTabs(pending, route, learned, selected, false);
      reportBadge(mode === "native" ? "nat" : "all", `Palette mode: ${mode}`);
    } catch (error) {
      if (palette && mode !== selected) {
        try {
          await syncRegistrations(route, previous, palette.scheme);
          await reconcileModeTabs(pending, route, previous, mode, swept);
        } catch (rollbackError) {
          registeredScheme = undefined;
          throw new AggregateError([error, rollbackError], "mode switch and registration rollback failed");
        }
      }
      throw error;
    } finally {
      switching = null;
    }
  });
}

function connect() {
  if (port || retry) return;
  try {
    const connection = api.runtime.connectNative(HOST);
    port = connection;
    connection.onMessage.addListener((message) => {
      if (message.type === "palette") {
        delay = 250;
        enqueue(() => applyPalette(message, connection)).then(() => {
          if (port !== connection) return;
          hostError = "";
          restoreBadge();
        }, (error) => {
          if (port !== connection) return;
          hostError = error.message;
          restoreBadge();
        });
      } else if (message.type === "host-error") {
        hostError = message.error;
        restoreBadge();
      } else if (message.type === "report-result") {
        const pending = reports.get(message.id);
        if (pending) pending(message);
      }
    });
    connection.onDisconnect.addListener(() => {
      const error = api.runtime.lastError?.message || connection.error?.message || "connection closed";
      port = null;
      for (const done of reports.values()) done({ error });
      reconnect(error);
    });
  } catch (error) {
    reconnect(error.message);
  }
}

function reconnect(error) {
  hostError = error;
  restoreBadge();
  retry = setTimeout(() => { retry = null; connect(); }, delay);
  // Chromium's disconnected worker can go idle after 30 seconds.
  delay = Math.min(delay * 2, 25_000);
}

async function browserVersion() {
  if (gecko) return (await api.runtime.getBrowserInfo()).version;
  const info = await navigator.userAgentData?.getHighEntropyValues(["fullVersionList"]);
  return info?.fullVersionList?.find(({ brand }) => brand === "Chromium")?.version
    ?? navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1] ?? "unknown";
}

async function reportPage(tab) {
  if (reporting) return null;
  reporting = true;
  try {
    if (!port || hostError) throw new Error(hostError || "native host is disconnected");
    const url = urlOf(tab?.url);
    if (!url) throw new Error("select a web page");
    url.username = url.password = url.search = url.hash = "";
    const { data, hasReportProbe, generation, rev } = await enqueue(async () => {
      const route = await routes;
      const scheme = palette.scheme;
      const runtimeVersion = await browserVersion();
      const { tiers, bridges } = await loadLearned(route);
      const host = routingHost(url);
      return { hasReportProbe: route.hasReportProbe, generation: renderGeneration, rev: palette.rev, data: { at: Date.now(), host,
        url: url.href, theme: palette.theme, scheme, engine: route.version, browser: palette.browser,
        browserVersion: palette.browserVersion ?? runtimeVersion, runtimeVersion,
        browserVersionKind: palette.browserVersion ? "Arch package" : gecko ? "browser API" : "Chromium",
        bridge: null, bridgeVerdict: bridges[host]?.[scheme] ?? null,
        mode,
        ...verdict(route, tiers, host, scheme) } };
    });
    let png;
    if (data.tier !== "off") {
      const frame = await api.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
      if (frame?.url !== tab.url) throw new Error("reported document changed");
      const target = frame.documentId ? { tabId: tab.id, documentIds: [frame.documentId] } : targetFor(tab.id);
      const [active] = await api.tabs.query({ active: true, windowId: tab.windowId });
      if (active?.id !== tab.id || active.url !== tab.url) throw new Error("reported tab changed");
      png = await api.tabs.captureVisibleTab(tab.windowId, { format: "png" });
      const files = hasReportProbe ? ["report-probe.js", "report.js"] : ["report.js"];
      const css = "*{pointer-events:auto!important}";
      const probeStyle = gecko && hasReportProbe;
      if (probeStyle) await api.scripting.insertCSS({ target, css, ...ORIGIN });
      let collection;
      try {
        const results = await api.scripting.executeScript({ target, files });
        collection = results.at(-1);
      } finally {
        if (probeStyle) await api.scripting.removeCSS({ target, css, ...ORIGIN });
      }
      const [current] = await api.tabs.query({ active: true, windowId: tab.windowId });
      const currentFrame = await api.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
      if (collection?.error || !collection?.result || current?.id !== tab.id ||
          current.url !== tab.url || currentFrame?.documentId !== frame.documentId) {
        throw new Error(collection?.error || "reported document changed");
      }
      await enqueue(() => {
        if (generation !== renderGeneration || rev !== palette.rev) {
          throw new Error("palette or mode changed during capture");
        }
      });
      Object.assign(data, collection.result);
    }
    const id = crypto.randomUUID();
    const result = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => done({ error: "host did not confirm the report" }), 10_000);
      function done(reply) {
        clearTimeout(timeout);
        reports.delete(id);
        reply.error ? reject(new Error(reply.error)) : resolve(reply.name);
      }
      reports.set(id, done);
      try {
        port.postMessage({ type: "report", id, data, png });
      } catch (error) {
        done({ error: error.message });
      }
    });
    reportBadge("✓", `Report saved: ${result}`);
    return result;
  } catch (error) {
    reportBadge("!", `Report failed: ${error.message}`);
    console.warn("omarchy report:", error);
    return null;
  } finally {
    reporting = false;
  }
}

api.action.onClicked.addListener((tab) => void reportPage(tab));
api.commands.onCommand.addListener(async (command, tab) => {
  if (command === "toggle-force") return toggleMode();
  if (command !== "report-page") return;
  if (!tab) [tab] = await api.tabs.query({ active: true, currentWindow: true });
  void reportPage(tab);
});

const bootTime = Date.now();
enqueue(async () => {
  const route = await routes;
  mode = (await api.storage.local.get("native")).native === true ? "native" : "everywhere";
  await api.storage.local.remove("force");
  restoreBadge();
  const response = await fetch(api.runtime.getURL("palette.json"), { cache: "no-store" });
  const fresh = await response.json();
  const stored = await api.storage.session.get(["palette", "pendingPalettes"]);
  palette = stored.palette ?? fresh;
  pendingPalettes = stored.pendingPalettes ?? [];
  if (palette.rev !== fresh.rev || pendingPalettes.length) {
    await applyPalette(fresh);
    return;
  }
  const pending = new Map();
  switching = pending;
  try {
    await registerPalette(fresh);
    const learned = await loadLearned(route);
    await syncRegistrations(route, learned, palette.scheme);
    if (!stored.palette) await api.storage.session.set({ palette });
    // A new session can start with persisted registrations from an older
    // build, or with tabs loaded before the worker installed its scripts.
    await reconcileModeTabs(pending, route, learned, mode, !stored.palette);
  } finally {
    switching = null;
  }
});
api.runtime.onStartup.addListener(connect);
api.runtime.onInstalled.addListener(connect);
connect();
