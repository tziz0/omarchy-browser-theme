#!/usr/bin/env python3
"""Render-level tests for the Omarchy page engine.

Static checks live in verify-engine.py. This builds the engine for one dark
and one light theme in a throwaway copy of this directory, loads the local
fixtures in tests/fixtures in every installed browser (throwaway profiles,
headless), and measures the contrast of every visible text run against the
paint stack it actually sits on (tests/drive.mjs). A text run over an image
is measured against both a black and a white pixel.

What the fixtures reproduce, one per failure class seen in real use:

  tube.html     a dark, media-pinned site: Zen must leave it to the author
                (not roll it back to browser defaults)
  mail.html     light-locked email in a light webmail shell over a photo:
                white table cells, pale text, a dark panel over the photo,
                text straight on a picture, custom elements
  ds.html       a design-system page: gradients, solid buttons, chips, a
                shadow-DOM card, text over a hero photo, tables
  article.html  plain prose, syntax tokens, the Primer token bridge
  dark.html     a site that is already dark

Repeated hosts cover first visits and revisits, including provisional and
learned verdicts in native mode.

A failure counts against the engine only on repainted pages: the lower tiers
change no content colours, so a failing pair there is the author's own and is
reported separately.

Usage:  ./test-engine.py [--mode everywhere|native] [--only helium,brave,chromium,zen] [--dark SLUG] [--light SLUG] [--out DIR] [--port N]
Requires: node, and any of helium, brave-origin, chromium, zen-browser.
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

BROWSER_ROOT = Path(__file__).resolve().parent
DRIVER = BROWSER_ROOT / "tests" / "drive.mjs"
EXT_ID = "omarchy-browser-theme@omarchy.local"

BROWSERS = {
    "helium": ["/opt/helium-browser-bin/helium", "helium-browser"],
    "brave": ["/opt/brave-origin-bin/brave-origin", "brave-origin", "brave"],
    "chromium": ["chromium"],
    "zen": ["/usr/bin/zen-browser", "zen-browser"],
}

# Fixture hosts pinned to a tier; every other fixture host is classified.
PINS = {"media.test": "media", "harm.test": "harmonize", "bridge.test": "harmonize",
        "repaint.test": "repaint", "off.test": "off"}

PAGES = [
    ("palette-ink", "repaint.test", "palette-ink.html"),
    ("transitions", "repaint.test", "transitions.html"),
    ("root-canvas", "repaint.test", "root-canvas.html"),
    ("glyph-regressions", "repaint.test", "readability.html"),
    ("late-styles", "repaint.test", "late-styles.html"),
    ("video-scroll", "repaint.test", "video-and-scroll.html"),
    ("docs-icons", "repaint.test", "docs-icons.html"),
    ("tube-media", "media.test", "tube.html"),
    ("tube-harm", "harm.test", "tube.html"),
    ("bridge-1", "bridge.test", "bridge-canvas.html"),
    ("bridge-2", "bridge.test", "bridge-canvas.html"),
    ("bridge-recover", "bridge.test", "bridge-mismatch.html?recover"),
    ("bridge-mismatch", "bridge.test", "bridge-mismatch.html"),
    ("mail-pinned", "repaint.test", "mail.html"),
    ("mail-1", "mail.test", "mail.html"),
    ("mail-2", "mail.test", "mail.html"),
    ("ds-1", "ds.test", "ds.html"),
    ("ds-2", "ds.test", "ds.html"),
    ("article-1", "article.test", "article.html"),
    ("article-2", "article.test", "article.html"),
    ("dark-1", "dark.test", "dark.html"),
    ("dark-2", "dark.test", "dark.html"),
    ("bootstrap-1", "bootstrap.test", "bootstrap.html"),
    ("bootstrap-2", "bootstrap.test", "bootstrap.html"),
    ("skin-1", "skin.test", "skin.html"),
    ("skin-2", "skin.test", "skin.html"),
    ("bootstrapdark-1", "bootstrapdark.test", "bootstrap-dark.html"),
    ("bootstrapdark-2", "bootstrapdark.test", "bootstrap-dark.html"),
    ("oklch-1", "oklch.test", "oklch.html"),
    ("oklch-2", "oklch.test", "oklch.html"),
    ("p3-1", "p3.test", "p3.html"),
    ("p3-2", "p3.test", "p3.html"),
    # Site rules with an id and !important, author inline !important, an
    # editor surface and text-fill-color: no surface the painter cannot
    # repaint may end up under theme text.
    ("inline-1", "inline.test", "inline-important.html"),
    ("inline-2", "inline.test", "inline-important.html"),
    # The verdict belongs to the host; bridge eligibility belongs to this page.
    ("mixed-light", "bootstrapdark.test", "bootstrap.html"),
]

# Which classified fixtures the engine should repaint under each scheme.
REPAINTED = {
    "dark": {"mail", "ds", "article", "bootstrap", "skin", "oklch", "p3", "inline"},
    "light": {"dark", "bootstrapdark", "mixed"},
}

COPY_IGNORE = shutil.ignore_patterns("extension", "zen", "variants", "tests", ".git", "__pycache__",
                                     "apply.log", "*.backup*")


def find(candidates: list[str]) -> str | None:
    for c in candidates:
        if Path(c).is_absolute():
            if Path(c).is_file():
                return c
        elif shutil.which(c):
            return shutil.which(c)
    return None


def build(slug: str, tmp: Path) -> tuple[Path, dict]:
    root = tmp / slug
    shutil.copytree(BROWSER_ROOT, root, ignore=COPY_IGNORE)
    (root / "overrides.json").write_text(json.dumps(PINS, indent=2) + "\n")
    subprocess.run([sys.executable, str(root / "sync-theme-palette.py"), "--ensure-manifest"], check=True, capture_output=True)
    themes = json.loads((root / "themes.json").read_text())
    if slug not in themes:
        sys.exit(f"unknown theme slug: {slug}")
    variant = themes[slug]["variant"]
    for cmd in (["sync-theme-palette.py", slug], ["build-engine.py", variant]):
        subprocess.run([sys.executable, str(root / cmd[0]), *cmd[1:]], check=True, capture_output=True)
    (root / "extension" / "fixture-audit.html").write_text("<!doctype html><title>Fixture extension state</title>")
    palette = json.loads((root / "variants" / variant / "colors.json").read_text())
    return root, palette


def rgb(hex_value: str) -> str:
    v = hex_value.lstrip("#")
    return "rgb({}, {}, {})".format(*(int(v[i:i + 2], 16) for i in (0, 2, 4)))


def run(browser: str, binary: str, scheme: str, mode: str, root: Path, out: Path, tmp: Path, port: int, debug_port: int | None) -> tuple[dict, dict]:
    ext = str(root / "extension")
    cfg = {
        "browser": browser, "bin": binary, "scheme": scheme, "out": str(out),
        "port": port, "debugPort": debug_port, "audit": "fixture-audit.html",
        "mode": mode, "functionalOnly": True,
        "pages": [{"name": n, "url": f"http://{h}:{port}/{f}",
                   "settle": 1500 if f in {"mail.html", "late-styles.html", "transitions.html", "video-and-scroll.html"} else 600}
                  for n, h, f in PAGES],
    }
    if browser == "zen":
        cfg["proxyExt"] = {"id": EXT_ID, "path": ext}
        cfg["prefs"] = {"extensions.autoDisableScopes": 14}  # what apply-browser-theme.sh sets
    else:
        cfg["ext"] = ext
    path = tmp / f"{browser}-{scheme}.json"
    path.write_text(json.dumps(cfg))
    driver = subprocess.run(["node", str(DRIVER), str(path)], capture_output=True, text=True, timeout=600)
    if driver.returncode:
        sys.stderr.write(driver.stdout + driver.stderr)
        driver.check_returncode()
    return json.loads((out / "results.json").read_text()), json.loads((out / "audit.json").read_text())


def check(results: dict, audit: dict, scheme: str, mode: str, palette: dict, failures: list[str], label: str) -> None:
    def expect(name: str, what: str, got, want) -> None:
        if got != want:
            failures.append(f"{label} {name}: {what}: got {got!r}, want {want!r}")

    bg = rgb(palette["background"])
    # Gecko sheets are user origin, so their !important beats an author's
    # inline !important canvas; Chromium leaves that canvas to the author.
    gecko = label.startswith("zen")
    near = lambda got, want: got is not None and abs(got - want) < 0.01
    bridges = audit["storage"].get("bridges", {})
    registrations = {item["id"]: item for item in audit["scripts"]}
    learned_repaint = registrations.get("ob-repaint-learned", {})
    expect("registrations", "learned repaint CSS", learned_repaint.get("css"), ["pages-repaint.css"])
    expect("registrations", "learned repaint JS", learned_repaint.get("js"), ["painter.js"])
    expect("registrations", "learned repaint timing", learned_repaint.get("runAt"), "document_start")
    if mode == "everywhere":
        expect("registrations", "global repaint", learned_repaint.get("matches"), ["http://*/*", "https://*/*"])
        expect("registrations", "classifier absent", registrations.get("ob-classifier"), None)
        expect("registrations", "early tokens absent", registrations.get("ob-tokens-early"), None)
        expect("storage", "tier verdicts absent", audit["storage"].get("tiers"), None)
        expect("storage", "bridge verdicts absent", audit["storage"].get("bridges"), None)
    expect("registrations", "rejected early host excluded",
           "*://bridge.test/*" in registrations.get("ob-tokens-early", {}).get("matches", []), False)
    expect("tube-media", "stored bridge verdict", bridges.get("media.test"), None)
    if mode == "native":
        expect("bridge-mismatch", "stored bridge verdict", bridges.get("bridge.test", {}).get(scheme, {}).get("match"), False)
    for name, host, _ in PAGES:
        r = results.get(name)
        if r is None or "error" in r:
            failures.append(f"{label} {name}: probe failed: {r and r.get('error')}")
            continue
        for f in r["fails"]:
            failures.append(f"{label} {name}: {f['ratio']}:1 < {f['need']} "
                            f"{f['fg']} on {f['bg']} ({f['base']}) {f['sel']} \"{f['text']}\"")
        for case, measured in r.get("glyphRegressions", {}).items():
            if measured < 4.5:
                failures.append(f"{label} {name}: {case}: glyph contrast {measured}:1 < 4.5")
        if name == "glyph-regressions":
            placeholders = r.get("placeholders", {})
            expect(name, "hidden placeholder opacity", placeholders.get("hidden", {}).get("opacity"), 0)
            visible = placeholders.get("visible", {})
            expect(name, "visible placeholder opacity", visible.get("opacity"), 0.95)
            if visible.get("inkRatio", 0) < 4.5:
                failures.append(f"{label} {name}: visible placeholder contrast {visible.get('inkRatio')}:1 < 4.5")
            expect(name, "regression coverage", len(r.get("glyphRegressions", {})), 5)
            expect(name, "authored drawing fill and dimming kept", r.get("keeps"), "rgb(17, 17, 17)|0.4|0.4|0 normal|0.4 normal|0.4 normal")
        family = name.split("-")[0]
        pinned = PINS.get(host)
        want_repaint = pinned == "repaint" if pinned else mode == "everywhere" or family in REPAINTED[scheme]
        expect(name, "tier", r["obTier"], "repaint" if want_repaint else None)
        # mixed-light inherits a harmonize verdict under dark, but its own
        # light canvas must not receive the dark token bridge.
        want_bridge = name != "bridge-mismatch" and (
            name != "mixed-light" or scheme == "light" or mode == "everywhere") and (name != "root-canvas" or scheme == "light" or gecko)
        expect(name, "effective bridge", r["bridge"] or r["earlyBridge"], want_bridge)
        expect(name, "raw attribute left behind", r["raw"], False)
        if name == "tube-media":
            expect(name, "black media canvas", r["rootBg"], "rgb(0, 0, 0)")
        if name == "late-styles":
            expect(name, "foreground-only panel gained a background role", r.get("extra"), "true|true")
        if name == "video-scroll":
            expect(name, "video overlays, pseudo/real fades, and scrolled bar", r.get("extra"), "ok")
        if name == "docs-icons":
            expect(name, "docs icons, flat buttons, triangles, slivers, inputs", r.get("extra"), "ok")
        if family == "mail" and want_repaint:
            expect(name, "editable draft: roles cleared, nothing re-marked inside it",
                   r.get("extra"), "true|false|false")
        if name in {"bridge-2", "bridge-recover", "bridge-mismatch"}:
            expect(name, "marker at first site script", r["bridgeAtStart"], "1" if mode == "native" else "")
            expect(name, "normal bridge attribute", r["bridge"], mode == "everywhere" and name != "bridge-mismatch")
            expect(name, "early bridge opt-out", r["noBridge"], mode == "native" and name == "bridge-mismatch")
        if name == "bridge-2":
            expect(name, "raw read mutations", r["rawMutations"], 0 if mode == "native" else 2)
        if name == "bridge-mismatch":
            expect(name, "authored token after rejection", r["primer"], "#447799")
        if name == "bridge-1":
            expect(name, "first visit uses the normal bridge", r["bridge"] and not r["earlyBridge"], True)
        if want_repaint:
            expect(name, "canvas", r["bodyBg"], "rgb(255, 255, 255)" if name == "root-canvas" and not gecko else bg)
            if name.endswith("-2"):
                if mode == "native":
                    expect(name, "learned painter registered for host", f"*://{host}/*" in learned_repaint.get("matches", []), True)
                expect(name, "document-start repaint sheet", r["repaintSheet"], True)
                if r.get("early") is not None:
                    expect(name, "learned verdict painted before first script", r["early"], bg)
        if r.get("kw") is not None:
            expect(name, "syntax token", r["kw"], rgb(palette["magenta"]))
        if family == "article":
            expect(name, "token bridge", (r.get("primer") or "").lower(), palette["background"].lower())
        if family in {"bootstrap", "bootstrapdark"}:
            expect(name, "Bootstrap bridge", (r.get("bootstrapBg") or "").lower(), palette["background"].lower())
        if family in {"bootstrap", "skin", "bootstrapdark", "oklch", "p3", "inline"}:
            # Unlike legacy fixtures, these start with readable authored text.
            expect(name, "contrast failures including harmonize", len(r["fails"]) + len(r["author"]), 0)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--mode", choices=("everywhere", "native"), default="everywhere")
    ap.add_argument("--only", default="", help="comma-separated subset of: " + ", ".join(BROWSERS))
    ap.add_argument("--dark", default="catppuccin")
    ap.add_argument("--light", default="catppuccin-latte")
    ap.add_argument("--out", default="/tmp/omarchy-browser-test", help="screenshots and results")
    ap.add_argument("--port", type=int, default=8791, help="fixture server port")
    ap.add_argument("--debug-port", type=int, help="fixed browser debugging port for isolated runs")
    args = ap.parse_args()

    if not shutil.which("node"):
        sys.exit("node is required")
    wanted = [b for b in (args.only.split(",") if args.only else BROWSERS) if b]
    browsers = {b: find(BROWSERS[b]) for b in wanted}
    failures: list[str] = []
    out_root = Path(args.out)

    with tempfile.TemporaryDirectory(prefix="obt-") as t:
        tmp = Path(t)
        for scheme, slug in (("dark", args.dark), ("light", args.light)):
            root, palette = build(slug, tmp)
            if palette["scheme"] != scheme:
                sys.exit(f"{slug} is a {palette['scheme']} theme, expected {scheme}")
            for browser, binary in browsers.items():
                if not binary:
                    print(f"  {browser}: not installed, skipped")
                    continue
                label = f"{browser}/{scheme}/{args.mode}"
                out = out_root / f"{browser}-{slug}"
                before = len(failures)
                results, audit = run(browser, binary, scheme, args.mode, root, out, tmp, args.port, args.debug_port)
                check(results, audit, scheme, args.mode, palette, failures, label)
                texts = sum(r.get("checked", 0) for r in results.values())
                author = sum(len(r.get("author", [])) for r in results.values())
                status = "ok  " if len(failures) == before else "FAIL"
                note = f", {author} author-owned below 4.5:1 left as shipped" if author else ""
                print(f"  {status} {label}: {len(results)} pages, {texts} text runs{note}  ({out})")

    for f in failures:
        print(f"  FAIL {f}")
    print(f"engine tests: {'ok' if not failures else f'{len(failures)} failure(s)'}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
