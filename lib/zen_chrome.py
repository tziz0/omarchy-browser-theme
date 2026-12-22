"""Build the WebExtension browser.theme.update() payload for Zen live chrome theming.

Pure stdlib. Mirrors sync-theme-palette.py's CHROME_MAP so live channel values
match the static userChrome.css var() fallbacks, and populates semantically
aligned non-locked Gecko theme keys while omitting keys locked by zen-theme.css.
"""

from __future__ import annotations

import json
import pathlib
import sys
from typing import Any


# Keys locked !important by zen-theme.css (never send):
#   toolbar_text, bookmark_text, toolbar_field,
#   button_background_hover, button_background_active,
#   icons, icons_attention
LOCKED_KEYS = frozenset({
    "toolbar_text",
    "bookmark_text",
    "toolbar_field",
    "button_background_hover",
    "button_background_active",
    "icons",
    "icons_attention",
})


def chrome_payload(palette: dict[str, Any]) -> dict[str, Any]:
    """Return a browser.theme.update() payload for a variant colors.json dict."""
    scheme = palette.get("scheme")
    if scheme not in ("dark", "light"):
        raise ValueError(f"Expected palette['scheme'] to be 'dark' or 'light', got {scheme!r}")

    bg = palette["background"]
    fg = palette["foreground"]
    elevated = palette["surface1"]
    subtle = palette["surface2"]
    accent = palette["accent"]
    accent_hover = palette["accentHover"]
    on_accent = palette["onAccent"]
    border = palette["border"]
    comment = palette["foregroundSubtle"]

    colors = {
        # 8 dedicated live channels read by userChrome.css (--ob-c-*)
        "ntp_background": bg,
        "ntp_text": fg,
        "ntp_card_background": elevated,
        "tab_line": accent,
        "tab_background_separator": border,
        "frame_inactive": comment,
        "toolbar_field_highlight": accent_hover,
        "toolbar_field_highlight_text": subtle,
        # Semantically aligned non-locked Gecko/Zen theme keys
        "frame": bg,
        "tab_background_text": fg,
        "toolbar": bg,
        "toolbar_field_text": fg,
        "toolbar_field_border": border,
        "toolbar_field_focus": subtle,
        "toolbar_field_text_focus": fg,
        "toolbar_field_border_focus": accent,
        "toolbar_top_separator": border,
        "toolbar_bottom_separator": border,
        "toolbar_vertical_separator": border,
        "popup": elevated,
        "popup_text": fg,
        "popup_border": border,
        "popup_highlight": subtle,
        "popup_highlight_text": fg,
        "sidebar": bg,
        "sidebar_text": fg,
        "sidebar_border": border,
        "sidebar_highlight": accent,
        "sidebar_highlight_text": on_accent,
        "tab_selected": elevated,
        "tab_text": fg,
        "tab_loading": accent,
    }

    return {
        "colors": colors,
        "properties": {"color_scheme": scheme},
    }


def _load_palette(target: pathlib.Path) -> dict[str, Any]:
    colors_path = target / "colors.json" if target.is_dir() else target
    if not colors_path.is_file():
        raise FileNotFoundError(f"colors.json not found at {colors_path}")
    return json.loads(colors_path.read_text())


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if len(args) != 1 or args[0] in ("-h", "--help"):
        print("Usage: python3 lib/zen_chrome.py <variant-dir-or-colors.json>", file=sys.stderr)
        return 2
    palette = _load_palette(pathlib.Path(args[0]))
    print(json.dumps(chrome_payload(palette), indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
