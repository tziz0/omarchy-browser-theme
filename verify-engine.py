#!/usr/bin/env python3
"""Self-check for the materialised Omarchy page engine.

Runs at the end of every apply. It is the only thing standing between a typo
in a CSS variable name and a browser session where half the page has no
background, so it fails loudly rather than warning.
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "lib"))

BROWSER_ROOT = Path(__file__).resolve().parent
ENGINE = BROWSER_ROOT / "engine"
EXTENSION = BROWSER_ROOT / "extension"
ZEN_USER_CONTENT = BROWSER_ROOT / "zen" / "userContent.css"

# Selector shapes that fall out of Blink's and Gecko's bucketed rule sets and
# get re-tested against every element on every style recalculation.
FORBIDDEN = {
    "[class*=": "substring class matching",
    "[class^=": "prefix class matching",
    "[class$=": "suffix class matching",
    "[id*=": "substring id matching",
    ":has(": "relational selector",
    "@import": "blocking stylesheet import",
}

errors: list[str] = []
notes: list[str] = []


def fail(message: str) -> None:
    errors.append(message)


def strip_comments(css: str) -> str:
    return re.sub(r"/\*.*?\*/", "", css, flags=re.DOTALL)


def check_braces(path: Path, text: str) -> None:
    depth = 0
    for char in strip_comments(text):
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth < 0:
                fail(f"{path.name}: unbalanced '}}'")
                return
    if depth:
        fail(f"{path.name}: {depth} unclosed block(s)")


def check_budget(path: Path, text: str) -> None:
    body = strip_comments(text)
    for token, why in FORBIDDEN.items():
        if token in body:
            fail(f"{path.name}: contains {token} ({why})")
    for match in re.finditer(r"^\s*\*\s*[,{]", body, flags=re.M):
        fail(f"{path.name}: universal selector at offset {match.start()}")


CSS_TOKEN = re.compile(r"""/\*.*?\*/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\\.|[{};()[\]]""", re.DOTALL)
DECLARATION = re.compile(r"\s*([\w-]+)\s*:\s*(.*?)\s*$", re.DOTALL)
IMPORTANT = re.compile(r"!\s*important$", re.IGNORECASE)
REVERT = re.compile(r"(?<![\w-])revert(?:-layer)?(?![\w-])", re.IGNORECASE)


# Deliberate user-origin defaults that a site's own declaration must beat.
# pages-harmonize.css paints the pre-load canvas as an image so the classifier
# still reads the site's computed background-color.
USER_DEFAULTS = {("pages-harmonize.css", "background-image")}


def check_user_origin(path: Path, css: str) -> None:
    def blank(match: re.Match) -> str:
        return re.sub(r"[^\n]", " ", match[0])

    # Preserve line offsets while ignoring comments, quoted data, and
    # punctuation inside functions and attribute selectors.
    css = CSS_TOKEN.sub(lambda match: blank(match) if match[0].startswith("/*") else match[0], css)
    start = depth = nested = 0
    for match in CSS_TOKEN.finditer(css):
        token = match[0]
        if token in ("(", "["):
            nested += 1
        elif token in (")", "]"):
            nested -= 1
        if nested or token not in ("{", "}", ";"):
            continue
        if depth and token in ("}", ";"):
            decl = DECLARATION.fullmatch(css[start:match.start()])
            if decl:
                prop, value = decl.groups()
                line = css.count("\n", 0, start + decl.start(1)) + 1
                if (not prop.startswith("--ob-") and not IMPORTANT.search(value)
                        and (path.name, prop) not in USER_DEFAULTS):
                    fail(f"{path.name}:{line}: user-origin {prop} lacks !important")
                unquoted = CSS_TOKEN.sub(lambda m: blank(m) if m[0].startswith(('"', "'")) else m[0], value)
                if revert := REVERT.search(unquoted):
                    fail(f"{path.name}:{line}: user-origin {prop} uses {revert[0]}")
        start = match.end()
        depth += (token == "{") - (token == "}")


def moz_document_blocks(css: str) -> list[tuple[str, str]]:
    """Yield (prelude, body) for each @-moz-document, matching braces properly."""
    css = strip_comments(css)  # the file's own header mentions @-moz-document
    blocks = []
    for match in re.finditer(r"@-moz-document", css):
        open_brace = css.index("{", match.start())
        depth, index = 0, open_brace
        while index < len(css):
            if css[index] == "{":
                depth += 1
            elif css[index] == "}":
                depth -= 1
                if depth == 0:
                    break
            index += 1
        blocks.append((css[match.start():open_brace], css[open_brace + 1:index]))
    return blocks


def defined_vars(palette_css: str) -> set[str]:
    return set(re.findall(r"(--ob-[a-z0-9-]+)\s*:", palette_css))


def used_vars(text: str) -> set[str]:
    return set(re.findall(r"var\(\s*(--ob-[a-z0-9-]+)", strip_comments(text)))


def main() -> int:
    if not EXTENSION.is_dir():
        fail("extension/ has not been built")
        return report()

    manifest_path = EXTENSION / "manifest.json"
    try:
        manifest = json.loads(manifest_path.read_text())
    except Exception as error:  # noqa: BLE001 - surface any parse failure verbatim
        fail(f"manifest.json: {error}")
        return report()

    version = json.loads((ENGINE / "version.json").read_text())["version"]
    if manifest.get("version") != version:
        fail(f"manifest version {manifest.get('version')} != engine {version}")
    if manifest.get("manifest_version") != 3:
        fail("manifest must be MV3")

    background = manifest.get("background", {})
    if background.get("scripts") != [background.get("service_worker")]:
        fail("manifest background must list the worker under both service_worker and scripts (Chromium / Firefox)")
    if not manifest.get("browser_specific_settings", {}).get("gecko", {}).get("id"):
        fail("manifest lacks a gecko id — the Zen proxy-file install is keyed on it")
    referenced = {background["service_worker"]}
    for entry in manifest.get("content_scripts", []):
        # The bridge measures the authored canvas after parsing; CSS stays early.
        run_at = "document_end" if entry.get("js") == ["bridge.js"] and not entry.get("css") else "document_start"
        if entry.get("run_at") != run_at:
            fail(f"content script {entry.get('css') or entry.get('js')} is not {run_at}")
        referenced |= set(entry.get("css", [])) | set(entry.get("js", []))
    dynamic_user_css = {"pages-repaint.css", "pages-tokens-early.css"}
    referenced |= dynamic_user_css | {"painter.js", "classifier.js"}
    user_css = dynamic_user_css | {name for entry in manifest.get("content_scripts", [])
                                   if entry.get("css_origin") == "user" for name in entry.get("css", [])}
    for entry in manifest.get("content_scripts", []):
        if "pages-repaint.css" in entry.get("css", []) and "painter.js" not in entry.get("js", []):
            fail("a repaint content script ships without painter.js — roles would never be assigned")

    for name in sorted(referenced):
        if not (EXTENSION / name).is_file():
            fail(f"manifest references missing file: {name}")

    palette_css = (EXTENSION / "palette.css").read_text()

    # The built engine must carry the palette of the theme that is actually
    # active. These drift apart if sync-theme-palette.py is run for one theme
    # without a rebuild, and the result is a browser themed for the wrong one.
    slug = (BROWSER_ROOT / "active-theme").read_text().strip()
    themes = json.loads((BROWSER_ROOT / "themes.json").read_text())
    if slug in themes:
        active = BROWSER_ROOT / "variants" / themes[slug]["variant"] / "palette.css"
        if active.is_file() and active.read_text() != palette_css:
            fail(f"extension palette is stale — rebuild for {slug}")

    available = defined_vars(palette_css)
    if not {"--ob-bg", "--ob-fg", "--ob-accent", "--ob-scheme"} <= available:
        fail("palette.css is missing core variables")

    painter = EXTENSION / "painter.js"
    if painter.is_file():
        source = painter.read_text()
        if "__OB_SHADOW_CSS__" in source:
            fail("painter.js still carries the shadow CSS placeholder")
        missing = used_vars(source) - available
        if missing:
            fail(f"painter.js shadow CSS: undefined variables {sorted(missing)}")

    for css_path in sorted(EXTENSION.glob("*.css")):
        text = css_path.read_text()
        check_braces(css_path, text)
        check_budget(css_path, text)
        if css_path.name in user_css or css_path.match("palette-*.css"):
            check_user_origin(css_path, text)
        missing = used_vars(text) - available
        if missing:
            fail(f"{css_path.name}: undefined variables {sorted(missing)}")

    routes = json.loads((EXTENSION / "routes.json").read_text())
    tiers = ("off", "media", "harmonize", "repaint")
    seen: dict[str, str] = {}
    for tier in tiers:
        for host in routes.get(tier, []):
            if host in seen:
                fail(f"host {host} pinned to both {seen[host]} and {tier}")
            seen[host] = tier
    notes.append("routes: " + ", ".join(f"{t}={len(routes.get(t, []))}" for t in tiers))

    if not ZEN_USER_CONTENT.is_file():
        fail("zen/userContent.css was not generated")
    else:
        zen = ZEN_USER_CONTENT.read_text()
        check_braces(ZEN_USER_CONTENT, zen)
        check_budget(ZEN_USER_CONTENT, zen)
        # userContent.css is user origin: anything in it that reaches a web page
        # outranks every author !important and cannot be excluded per host.
        # Web pages belong to the extension; only about: blocks are allowed.
        # moz-extension:// pages count too: unscoped rules once recoloured
        # Vimium C's hidden colour probe on its options page, it cached a
        # false high-contrast flag, and its link hints went black-on-black.
        blocks = moz_document_blocks(zen)
        outside = strip_comments(zen)
        for prelude, block in blocks:
            outside = outside.replace(prelude, "").replace(block, "")
            urls = re.findall(r'(url|url-prefix|domain|regexp)\(\s*"([^"]*)"', prelude)
            if not urls or any(kind != "url" or not value.startswith("about:") for kind, value in urls):
                fail(f"zen/userContent.css block reaches web pages: {prelude.strip()}")
        if outside.strip(" \n{}"):
            fail("zen/userContent.css has rules outside an about: @-moz-document block")
        missing = used_vars(zen) - defined_vars(zen)
        if missing:
            fail(f"zen/userContent.css: undefined variables {sorted(missing)}")
        notes.append(f"zen userContent.css: {len(zen)} B (about: pages only)")

    total = sum((EXTENSION / n).stat().st_size for n in referenced if (EXTENSION / n).is_file())
    notes.append(f"engine payload: {total // 1024} KiB")
    return report()


def report() -> int:
    for note in notes:
        print(f"  {note}")
    if errors:
        print("\nEngine verification FAILED:", file=sys.stderr)
        for error in errors:
            print(f"  - {error}", file=sys.stderr)
        return 1
    print("  engine verification: ok")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
