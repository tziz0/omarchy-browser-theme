// Throwaway-profile test driver: CDP for Chromium browsers, WebDriver BiDi for Zen.
// Run by ../test-engine.py; usable alone for one browser and scheme.
// usage: node drive.mjs <config.json>
// config: {browser:"helium"|"brave"|"zen", bin?:path, scheme:"dark"|"light", ext?:dir (Chromium),
//          proxyExt?:{id,path} (Zen), userContent?:file, prefs?:{}, pages:[{name,url}], out:dir,
//          mode?: "everywhere"|"native" (requires audit page), functionalOnly?:bool,
//          screenshotOnly?:bool, settle?:ms, port?:8791, profileDir?:dir (Zen, kept after the run)}
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";

const cfg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const FX = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures");
const PORT = cfg.port ?? 8791;
const HOSTS = cfg.screenshotOnly ? [] : [...new Set(cfg.pages.map((pg) => new URL(pg.url).hostname))];
const W = 1280, H = cfg.height || 1400;
const BIN = {
  helium: "/opt/helium-browser-bin/helium",
  brave: "/opt/brave-origin-bin/brave-origin",
  zen: "/usr/bin/zen-browser",
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(cfg.out, { recursive: true });

// ---------- static fixture server ----------
function serve() {
  const types = { ".html": "text/html; charset=utf-8", ".jpg": "image/jpeg", ".js": "text/javascript", ".css": "text/css" };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    const f = path.join(FX, path.normalize(u.pathname).replace(/^\/+/, "") || "index.html");
    if (!f.startsWith(FX) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    const send = () => {
      res.writeHead(200, { "content-type": types[path.extname(f)] || "application/octet-stream", "cache-control": "no-store" });
      fs.createReadStream(f).pipe(res);
    };
    if (u.pathname === "/thumb.jpg" && u.search === "?bridge-retry") setTimeout(send, 150);
    else send();
  });
  return new Promise((r) => srv.listen({ port: PORT, host: "::", ipv6Only: false }, () => r(srv)));
}

// ---------- in-page probe: rendered contrast against the real paint stack ----------
const PROBE = String.raw`(() => {
  const cv = document.createElement("canvas"); cv.width = cv.height = 1;
  const cx = cv.getContext("2d", { willReadFrequently: true });
  const memo = new Map();
  const rgba = (s) => { if (memo.has(s)) return memo.get(s);
    cx.clearRect(0,0,1,1); cx.fillStyle = "#000"; cx.fillStyle = s; cx.fillRect(0,0,1,1);
    const d = cx.getImageData(0,0,1,1).data;
    // premultiplied readback loses precision at low alpha; good enough for a floor check
    const a = d[3]/255, v = a ? [d[0], d[1], d[2], a] : [0,0,0,0]; memo.set(s, v); return v; };
  const over = (top, bot) => { const a = top[3]; return [top[0]*a+bot[0]*(1-a), top[1]*a+bot[1]*(1-a), top[2]*a+bot[2]*(1-a), 1]; };
  const lin = (c) => { c /= 255; return c <= 0.04045 ? c/12.92 : ((c+0.055)/1.055)**2.4; };
  const lum = (c) => 0.2126*lin(c[0]) + 0.7152*lin(c[1]) + 0.0722*lin(c[2]);
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x,y)+0.05)/(Math.min(x,y)+0.05); };
  const colorsIn = (s) => (s.match(/(rgba?|color|oklab|oklch|hsla?)\([^()]*\)|#[0-9a-f]{3,8}\b/gi) || []);
  const layersOf = (e) => { // top -> bottom within one element's box
    const cs = getComputedStyle(e), out = [];
    for (const part of (cs.boxShadow === "none" ? [] : cs.boxShadow.split(/,(?![^()]*\))/)))
      if (/inset/.test(part)) { const c = colorsIn(part)[0]; if (c) out.push({ c: rgba(c) }); }
    const bi = cs.backgroundImage;
    if (bi && bi !== "none") {
      if (/url\(/.test(bi)) out.push({ image: true });
      else { const stops = colorsIn(bi).map(rgba); if (stops.length) out.push({ stops }); }
    }
    const bc = rgba(cs.backgroundColor); if (bc[3] > 0) out.push({ c: bc });
    if (/^(IMG|VIDEO|CANVAS|PICTURE|IFRAME|EMBED|OBJECT)$/.test(e.tagName)) out.push({ image: true });
    return out;
  };
  const sel = (e) => { const p = []; for (let n = e; n && n.nodeType === 1 && p.length < 4; n = n.parentElement || n.getRootNode().host)
    p.unshift(n.tagName.toLowerCase() + (n.id ? "#" + n.id : "") + (n.classList && n.classList.length ? "." + [...n.classList].slice(0,2).join(".") : ""));
    return p.join(" > "); };
  const style = document.createElement("style"); style.textContent = "*{pointer-events:auto!important}";
  document.documentElement.append(style);
  const walk = (root, acc) => { for (const e of root.querySelectorAll("*")) { acc.push(e); if (e.shadowRoot) walk(e.shadowRoot, acc); } return acc; };
  const els = walk(document, []);
  const fails = [], H = innerHeight, W = innerWidth; let checked = 0, offscreen = 0;
  for (const el of els) {
    if (/^(SCRIPT|STYLE|NOSCRIPT|TITLE|OPTION|TEMPLATE|HEAD)$/.test(el.tagName)) continue;
    const tn = [...el.childNodes].find((n) => n.nodeType === 3 && n.data.trim());
    if (!tn) continue;
    const r = document.createRange(); r.selectNodeContents(tn); const rect = r.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) continue;
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const x = rect.left + Math.min(rect.width/2, 20), y = rect.top + rect.height/2;
    if (x < 0 || y < 0 || x >= W || y >= H) { offscreen++; continue; }
    const cs = getComputedStyle(el), fg = rgba(cs.color); if (fg[3] === 0) continue;
    const stack = el.getRootNode().elementsFromPoint(x, y);
    let i = stack.findIndex((s) => s === el || el.contains(s) || (s.shadowRoot && s.shadowRoot.contains(el)));
    if (i < 0) i = 0;
    const layers = []; let base = null;
    for (const s of stack.slice(i)) {
      for (const L of layersOf(s)) { if (L.image) { base = { image: true }; break; }
        if (L.stops) { if (L.stops.every((c) => c[3] === 1)) { base = { stops: L.stops }; break; } layers.push({ c: L.stops[0] }); continue; }
        if (L.c[3] >= 0.999) { base = { c: L.c }; break; } layers.push(L); }
      if (base) break;
    }
    if (!base) base = { c: [255,255,255,1], canvas: true };
    const cands = base.image ? [[0,0,0,1],[255,255,255,1]] : base.stops ? base.stops : [base.c];
    let worst = Infinity, worstBg = null;
    for (const b0 of cands) { let b = b0; for (let k = layers.length - 1; k >= 0; k--) b = over(layers[k].c, b);
      const t = fg[3] < 1 ? over(fg, b) : fg; const q = ratio(t, b); if (q < worst) { worst = q; worstBg = b; } }
    const fs = parseFloat(cs.fontSize), bold = parseInt(cs.fontWeight) >= 700;
    const need = fs >= 24 || (fs >= 18.66 && bold) ? 3 : 4.5;
    checked++;
    if (worst < need) fails.push({ sel: sel(el), text: tn.data.trim().slice(0, 40), fg: cs.color, bg: worstBg.slice(0,3).map(Math.round).join(","),
      base: base.image ? "image" : base.stops ? "gradient" : base.canvas ? "canvas" : "color", ratio: +worst.toFixed(2), need });
  }
  style.remove();
  const root = getComputedStyle(document.documentElement), body = document.body ? getComputedStyle(document.body) : root;
  // Only the repaint tier changes content colours; below it a failing pair is the author's own.
  const author = document.documentElement.dataset.obTier === "repaint" ? [] : fails.splice(0);
  // Read the property that paints each regression's glyphs, including input
  // values absent from the text-node walk and SVG fill independent of color.
  const glyphRegressions = {};
  for (const id of ["clipped-gradient", "control-fill", "svg-fill", "group-opacity", "multiply-text"]) {
    const el = document.getElementById(id);
    if (!el) continue;
    const cs = getComputedStyle(el);
    const ink = rgba(id === "svg-fill" ? cs.fill : cs.webkitTextFillColor || cs.color);
    for (let p = el; p; p = p.parentElement) ink[3] *= Number(getComputedStyle(p).opacity);
    let bg = [255,255,255,1];
    const layers = [];
    for (let p = el; p; p = p.parentElement) {
      const c = rgba(getComputedStyle(p).backgroundColor);
      layers.push(c);
      if (c[3] === 1) break;
    }
    for (let i = layers.length - 1; i >= 0; i--) bg = over(layers[i], bg);
    // A surviving clipped image is foreground paint, not the paired ink.
    glyphRegressions[id] = cs.mixBlendMode !== "normal" ? 0 : cs.backgroundClip === "text" && cs.backgroundImage !== "none"
      ? 0 : +ratio(over(ink,bg),bg).toFixed(3);
  }
  const q = (sel) => document.querySelector(sel);
  const keeps = q("#svg-drawing") && [getComputedStyle(q("#svg-drawing text")).fill, getComputedStyle(q("#fading")).opacity, getComputedStyle(q("#disabled-dim")).opacity,
    ...["#blend-hidden", "#blend-disabled", "#blend-fade"].map((s) => getComputedStyle(q(s)).opacity + " " + getComputedStyle(q(s)).mixBlendMode)].join("|");
  // Brave and Helium perturb canvas readback; computed rgb() strings are exact.
  const exact = (c) => { const n = /^rgba?\(([^)]*)\)$/.exec(c)?.[1].split(/[\s,\/]+/).map(Number);
    return n && n.length >= 3 && n.every((v) => !Number.isNaN(v)) ? [n[0], n[1], n[2], n[3] ?? 1] : rgba(c); };
  const placeholder = (input) => {
    const cs = getComputedStyle(input, "::placeholder");
    const fg = cs.webkitTextFillColor || cs.color, bg = getComputedStyle(input).backgroundColor;
    const opacity = Number(cs.opacity), ink = exact(fg), surface = exact(bg);
    ink[3] *= opacity;
    // ratio is what the user sees; inkRatio leaves out the page's own opacity,
    // which the engine deliberately keeps.
    return { fg, bg, opacity, inkRatio: +ratio(exact(fg), surface).toFixed(3), ratio: +ratio(over(ink, surface), surface).toFixed(3) };
  };
  const codex = {};
  for (const name of ["mapped", "old", "native"]) {
    const input = q("#codex-" + name);
    if (input) codex[name] = placeholder(input);
  }
  const placeholders = {};
  for (const name of ["hidden", "visible"]) {
    const input = q("#placeholder-" + name);
    if (input) placeholders[name] = placeholder(input);
  }
  return JSON.stringify({ checked, offscreen, fails, author, glyphRegressions, keeps, rootBg: root.backgroundColor, bodyBg: body.backgroundColor, bodyFg: body.color,
    scheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light", obTier: document.documentElement.dataset.obTier || null, early: window.__early ?? null,
    kw: document.querySelector(".hljs-keyword") && getComputedStyle(document.querySelector(".hljs-keyword")).color,
    bridge: document.documentElement.hasAttribute("data-ob-bridge"),
    noBridge: document.documentElement.hasAttribute("data-ob-nobridge"),
    raw: document.documentElement.hasAttribute("data-ob-raw"),
    earlyBridge: root.getPropertyValue("--ob-bridge-early").trim() === "1",
    repaintSheet: root.getPropertyValue("--ob-repaint-sheet").trim() === "1",
    bridgeAtStart: window.bridgeAtStart ?? null, rawMutations: window.rawMutations ?? null, codex, placeholders,
    bootstrapBg: root.getPropertyValue("--bs-body-bg").trim() || null,
    primer: root.getPropertyValue("--color-canvas-default").trim() || null, extra: document.body && document.body.dataset.r });
})()`;

// ---------- minimal websocket JSON-RPC ----------
function rpc(url) {
  const ws = new WebSocket(url);
  let id = 0; const pending = new Map(), listeners = new Set();
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id);
      (m.error || m.type === "error") ? p.rej(new Error(JSON.stringify(m.error || m.message))) : p.res(m.result); }
    else listeners.forEach((f) => f(m)); };
  const ready = new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  return { ready, ws, on: (f) => { listeners.add(f); return () => listeners.delete(f); },
    send: (method, params = {}, extra = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej });
      ws.send(JSON.stringify({ id: i, method, params, ...extra })); }) };
}

async function waitFor(fn, ms = 20000) { const t = Date.now(); for (;;) { try { const v = await fn(); if (v) return v; } catch {} if (Date.now() - t > ms) throw new Error("timeout"); await sleep(150); } }

const AUDIT = `Promise.all([chrome.storage.local.get(["native", "bridges", "tiers"]), chrome.scripting.getRegisteredContentScripts()])
  .then(([storage, scripts]) => JSON.stringify({ storage, scripts }))`;

const SHOT_PROBE = `(() => {
  const root = document.documentElement;
  return JSON.stringify({ url: location.href, title: document.title,
    scheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    tier: root.dataset.obTier ?? null, painterFailed: root.hasAttribute("data-ob-fail"),
    palette: getComputedStyle(root).getPropertyValue("--ob-bg").trim(),
    canvas: getComputedStyle(document.body).backgroundColor });
})()`;

async function readyInMode(audit, toggle) {
  const globalRepaint = (state) => state.scripts.some((script) =>
    script.id === "ob-repaint-learned" && script.matches.includes("https://*/*"));
  const initial = await waitFor(async () => {
    const state = await audit();
    return (globalRepaint(state) || state.scripts.some(({ id }) => id === "ob-classifier")) && state;
  });
  if (Boolean(initial.storage.native) !== (cfg.mode === "native")) await toggle();
  await waitFor(async () => {
    const state = await audit();
    return cfg.mode === "native"
      ? state.storage.native === true && !globalRepaint(state) && state.scripts.some(({ id }) => id === "ob-classifier")
      : state.storage.native !== true && globalRepaint(state) && !state.scripts.some(({ id }) => id === "ob-classifier");
  });
}

function browserEnv(scratch) {
  const env = { ...process.env };
  for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) {
    env[name] = path.join(scratch, name.toLowerCase());
    fs.mkdirSync(env[name], { recursive: true });
  }
  return env;
}

function profileProcesses(dir) {
  const matches = [];
  for (const pid of fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
    try {
      const args = fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\0");
      const profileArg = "--user-data-dir=" + dir;
      if (args.some((arg) => arg === dir || arg === profileArg || arg.includes(" " + profileArg + " ") ||
          arg.endsWith(" " + profileArg) || arg.startsWith("--database=" + dir + "/"))) matches.push(Number(pid));
    } catch {}
  }
  return matches;
}

async function cleanup(proc, profile, removeProfile) {
  if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM");
  await sleep(500);
  for (const pid of profileProcesses(profile)) {
    console.log("cleanup: kill -KILL " + pid + " (exact profile " + profile + ")");
    try { process.kill(pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
  await waitFor(() => profileProcesses(profile).length === 0, 5000);
  if (removeProfile) fs.rmSync(profile, { recursive: true, force: true });
}

// ---------- Chromium ----------
async function chromium() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obt-cr-"));
  const args = ["--headless=new", "--disable-gpu", `--user-data-dir=${dir}`,
    `--remote-debugging-port=${cfg.debugPort ?? 0}`, "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    "--host-resolver-rules=MAP *.test 127.0.0.1", `--window-size=${W},${H}`, "--force-color-profile=srgb", "--disable-features=Translate",
    ...(cfg.ext ? [`--load-extension=${cfg.ext}`, `--disable-extensions-except=${cfg.ext}`] : []), ...(cfg.args || []), "about:blank"];
  const proc = spawn(cfg.bin ?? BIN[cfg.browser], args, { stdio: ["ignore", "ignore", "pipe"], env: browserEnv(dir) });
  let err = "", c;
  proc.stderr.on("data", (d) => (err += d));
  try {
    const wsUrl = await waitFor(async () => {
      if (cfg.debugPort) return (await (await fetch(`http://127.0.0.1:${cfg.debugPort}/json/version`)).json()).webSocketDebuggerUrl;
      const [port, endpoint] = fs.readFileSync(path.join(dir, "DevToolsActivePort"), "utf8").trim().split("\n");
      return `ws://127.0.0.1:${port}${endpoint}`;
    });
    c = rpc(wsUrl); await c.ready;
    await sleep(cfg.ext ? 2500 : 300); // let the extension service worker register its scripts
    const open = async () => {
      const { targetId } = await c.send("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await c.send("Target.attachToTarget", { targetId, flatten: true });
      const send = (method, params) => c.send(method, params, { sessionId });
      await send("Page.enable");
      await send("Page.setLifecycleEventsEnabled", { enabled: true });
      return { targetId, sessionId, send };
    };
    async function navigate({ sessionId, send }, url) {
      const loaded = new Set();
      const off = c.on((m) => {
        if (m.sessionId === sessionId && m.method === "Page.lifecycleEvent" && m.params.name === "load")
          loaded.add(m.params.loaderId);
      });
      const t0 = cfg.functionalOnly ? null : Date.now();
      try {
        const navigation = await send("Page.navigate", { url });
        if (navigation.errorText) throw new Error(`navigate ${url}: ${navigation.errorText}`);
        await waitFor(() => loaded.has(navigation.loaderId));
        return t0 === null ? null : Date.now() - t0;
      } finally {
        off();
      }
    }
    let audit;
    async function openAudit() {
      const control = await open();
      const id = createHash("sha256").update(path.resolve(cfg.ext)).digest("hex").slice(0, 32)
        .replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
      await navigate(control, `chrome-extension://${id}/${cfg.audit}`);
      audit = async () => {
        const ev = await control.send("Runtime.evaluate", { expression: AUDIT, awaitPromise: true, returnByValue: true });
        if (!ev.result.value) throw new Error(JSON.stringify(ev.exceptionDetails));
        return JSON.parse(ev.result.value);
      };
      if (cfg.mode) await readyInMode(audit, async () => {
        const { targetId } = await waitFor(async () => (await c.send("Target.getTargets")).targetInfos
          .find(({ type, url }) => type === "service_worker" && url.startsWith(`chrome-extension://${id}/`)));
        const { sessionId } = await c.send("Target.attachToTarget", { targetId, flatten: true });
        const ev = await c.send("Runtime.evaluate", { expression: "toggleMode()", awaitPromise: true }, { sessionId });
        if (ev.exceptionDetails) throw new Error(JSON.stringify(ev.exceptionDetails));
        await c.send("Target.detachFromTarget", { sessionId });
      });
    }
    if (cfg.audit && cfg.mode) await openAudit();
    const results = {};
    for (const pg of cfg.pages) {
      const page = await open();
      const { send, targetId } = page;
      if (!cfg.functionalOnly) await send("Performance.enable");
      await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: cfg.scheme }] });
      await send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });
      const loadMs = await navigate(page, pg.url);
      await sleep(pg.settle ?? cfg.settle ?? 1500);
      const metrics = cfg.functionalOnly ? null
        : Object.fromEntries((await send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
      const expression = cfg.screenshotOnly ? SHOT_PROBE : cfg.metricsOnly ? `JSON.stringify({ url: location.href, title: document.title,
        bridge: document.documentElement.hasAttribute("data-ob-bridge"),
        earlyBridge: getComputedStyle(document.documentElement).getPropertyValue("--ob-bridge-early").trim() === "1",
        signedOut: !!document.querySelector('a[href^="/login"]') })` : PROBE;
      const ev = await send("Runtime.evaluate", { expression, returnByValue: true });
      const r = ev.result.value ? JSON.parse(ev.result.value) : { error: JSON.stringify(ev.exceptionDetails) };
      if (metrics) {
        r.loadMs = loadMs;
        r.perf = { recalcStyleMs: +(metrics.RecalcStyleDuration * 1000).toFixed(3), layoutMs: +(metrics.LayoutDuration * 1000).toFixed(3),
          scriptMs: +(metrics.ScriptDuration * 1000).toFixed(3), recalcCount: metrics.RecalcStyleCount, layoutCount: metrics.LayoutCount };
      }
      if (!cfg.metricsOnly) {
        const shot = await send("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(path.join(cfg.out, `${pg.name}.png`), Buffer.from(shot.data, "base64"));
      }
      results[pg.name] = r;
      await c.send("Target.closeTarget", { targetId });
    }
    if (cfg.audit && !audit) await openAudit();
    if (audit) fs.writeFileSync(path.join(cfg.out, "audit.json"), JSON.stringify(await audit()));
    return results;
  } finally {
    c?.ws.close();
    await cleanup(proc, dir, true);
    if (cfg.debug) fs.writeFileSync(path.join(cfg.out, "chromium-stderr.log"), err);
  }
}

// ---------- Zen (Firefox, WebDriver BiDi) ----------
async function zen() {
  const dir = cfg.profileDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "obt-zen-"));
  fs.mkdirSync(dir, { recursive: true });
  const prefs = { "browser.shell.checkDefaultBrowser": false, "datareporting.policy.dataSubmissionEnabled": false,
    "network.dns.localDomains": HOSTS.join(","), "network.proxy.type": 0, "browser.aboutwelcome.enabled": false,
    "zen.welcome-screen.seen": true, "layout.css.prefers-color-scheme.content-override": cfg.scheme === "dark" ? 0 : 1,
    "xpinstall.signatures.required": false, "extensions.autoDisableScopes": 0, "network.dns.disableIPv6": false, ...(cfg.prefs || {}) };
  fs.writeFileSync(path.join(dir, "user.js"), Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join("\n") + "\n");
  if (cfg.userContent) { fs.mkdirSync(path.join(dir, "chrome")); fs.copyFileSync(cfg.userContent, path.join(dir, "chrome", "userContent.css")); }
  if (cfg.proxyExt) { fs.mkdirSync(path.join(dir, "extensions"), { recursive: true }); fs.writeFileSync(path.join(dir, "extensions", cfg.proxyExt.id), cfg.proxyExt.path + "\n"); }
  const port = cfg.debugPort ?? 9300 + Math.floor(Math.random() * 500);
  const proc = spawn(cfg.bin ?? BIN.zen, ["--headless", "--no-remote", "--profile", dir, `--remote-debugging-port=${port}`, "--remote-allow-system-access"],
    { stdio: ["ignore", "ignore", "pipe"], env: { ...browserEnv(dir), MOZ_HEADLESS_WIDTH: String(W), MOZ_HEADLESS_HEIGHT: String(H),
      ...(cfg.audit ? { MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" } : {}) } });
  let err = ""; proc.stderr.on("data", (d) => (err += d));
  let c;
  try {
    c = await waitFor(async () => { const x = rpc(`ws://127.0.0.1:${port}/session`); await x.ready; return x; }, 30000);
    await c.send("session.new", { capabilities: { alwaysMatch: { acceptInsecureCerts: true } } });
    if (cfg.ext) await c.send("webExtension.install", { extensionData: { type: "path", path: cfg.ext } });
    await sleep(cfg.ext || cfg.proxyExt ? 2500 : 500);
    let audit;
    async function openAudit() {
      const chrome = await c.send("browsingContext.getTree", { "moz:scope": "chrome" });
      const context = chrome.contexts.find(({ url }) => url.includes("browser.xhtml")).context;
      const extension = await c.send("script.evaluate", {
        expression: `WebExtensionPolicy.getByID(${JSON.stringify(cfg.proxyExt.id)}).mozExtensionHostname`,
        target: { context }, awaitPromise: false,
      });
      const { context: auditContext } = await c.send("browsingContext.create", { type: "tab" });
      await c.send("browsingContext.navigate", { context: auditContext,
        url: `moz-extension://${extension.result.value}/${cfg.audit}`, wait: "complete" });
      audit = async () => {
        const ev = await c.send("script.evaluate", { expression: AUDIT, target: { context: auditContext }, awaitPromise: true });
        if (ev.type !== "success") throw new Error(JSON.stringify(ev.exceptionDetails));
        return JSON.parse(ev.result.value);
      };
      if (cfg.mode) await readyInMode(audit, async () => {
        const expression = `(() => {
          const { ExtensionCommon } = ChromeUtils.importESModule("resource://gre/modules/ExtensionCommon.sys.mjs");
          const id = ExtensionCommon.makeWidgetId(${JSON.stringify(cfg.proxyExt.id)});
          const keyset = document.getElementById("ext-keyset-id-" + id);
          const key = [...keyset.children].find((item) => item.getAttribute("key")?.toUpperCase() === "D");
          key.doCommand();
        })()`;
        const ev = await c.send("script.evaluate", { expression, target: { context }, awaitPromise: false });
        if (ev.type !== "success") throw new Error(JSON.stringify(ev.exceptionDetails));
      });
    }
    if (cfg.audit && cfg.mode) await openAudit();
    const results = {};
    for (const pg of cfg.pages) {
      const { context } = await c.send("browsingContext.create", { type: "tab" });
      await c.send("browsingContext.setViewport", { context, viewport: { width: W, height: H } });
      const t0 = cfg.functionalOnly ? null : Date.now();
      await c.send("browsingContext.navigate", { context, url: pg.url, wait: "complete" });
      await sleep(pg.settle ?? cfg.settle ?? 1500);
      const ev = await c.send("script.evaluate", { expression: cfg.screenshotOnly ? SHOT_PROBE : PROBE, target: { context }, awaitPromise: false });
      const r = ev.type === "success" ? JSON.parse(ev.result.value) : { error: JSON.stringify(ev.exceptionDetails) };
      if (t0 !== null) r.loadMs = Date.now() - t0;
      const shot = await c.send("browsingContext.captureScreenshot", { context });
      fs.writeFileSync(path.join(cfg.out, `${pg.name}.png`), Buffer.from(shot.data, "base64"));
      results[pg.name] = r;
      await c.send("browsingContext.close", { context });
    }
    if (cfg.audit && !audit) await openAudit();
    if (audit) fs.writeFileSync(path.join(cfg.out, "audit.json"), JSON.stringify(await audit()));
    return results;
  } finally {
    if (c) {
      try { await c.send("session.end"); } catch {}
      c.ws.close();
    }
    await cleanup(proc, dir, !cfg.profileDir);
    if (cfg.debug) fs.writeFileSync(path.join(cfg.out, "zen-stderr.log"), err);
  }
}

const srv = cfg.screenshotOnly ? null : await serve();
let status = 0;
try {
  const results = cfg.browser === "zen" ? await zen() : await chromium();
  fs.writeFileSync(path.join(cfg.out, "results.json"), JSON.stringify(results, null, 1));
  for (const [k, r] of Object.entries(results))
    if (cfg.metricsOnly || cfg.screenshotOnly) console.log(k, JSON.stringify(r));
    else console.log(`${cfg.browser}/${cfg.scheme} ${k}: checked=${r.checked} fails=${r.fails?.length ?? "ERR " + r.error}${r.author?.length ? " author=" + r.author.length : ""} tier=${r.obTier} body=${r.bodyBg}${r.loadMs == null ? "" : " load=" + r.loadMs + "ms"}${r.perf ? " style=" + r.perf.recalcStyleMs + "ms" : ""}`);
} catch (error) {
  console.error(error);
  status = 1;
} finally { srv?.close(); process.exit(status); }
