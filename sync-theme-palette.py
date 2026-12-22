#!/usr/bin/env python3
"""Generate Omarchy browser palettes from the desktop theme's colors.toml.

Everything downstream (page CSS, Zen chrome, Chromium policy) reads
the palette produced here, so this is the single place colour decisions live.

Design rules:
  * Surfaces are an Oklab elevation ramp anchored on the theme background, with
    a light pull toward the accent hue so pages feel like one material.
  * Every foreground/accent/semantic colour is contrast-checked against the
    surface it lands on and nudged in Oklab lightness until it passes. Hue and
    chroma survive, so themes stay recognisable while staying legible.
  * Light and dark themes go through the same code path with mirrored deltas.
"""

from __future__ import annotations

import fcntl
import json
import os
import pwd
import re
import stat
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "lib"))

from oklab import (  # noqa: E402
    contrast_ratio,
    hex_to_srgb,
    srgb_to_hex,
    ensure_contrast,
    lightness,
    mix,
    oklch_to_hex,
    hex_to_oklch,
    shift_lightness,
    with_lightness,
)

BROWSER_ROOT = Path(__file__).resolve().parent


# ── Environment ─────────────────────────────────────────────────────────────

def resolve_user_home() -> Path:
    env_home = os.environ.get("OMARCHY_USER_HOME", "").strip()
    if env_home:
        return Path(env_home).expanduser()
    sudo_user = os.environ.get("SUDO_USER", "").strip()
    if sudo_user and sudo_user != "root":
        try:
            return Path(pwd.getpwnam(sudo_user).pw_dir)
        except KeyError:
            pass
    return Path.home()


def resolve_omarchy_path(user_home: Path) -> Path:
    env_path = os.environ.get("OMARCHY_PATH", "").strip()
    return Path(env_path).expanduser() if env_path else user_home / ".local/share/omarchy"


def theme_roots(user_home: Path) -> list[Path]:
    return [
        user_home / ".config/omarchy/themes",
        resolve_omarchy_path(user_home) / "themes",
        Path("/usr/share/omarchy/themes"),
    ]


def discover_theme_slugs(user_home: Path) -> list[str]:
    slugs: set[str] = set()
    for root in theme_roots(user_home):
        if root.is_dir():
            for path in root.iterdir():
                if path.is_dir() and (path / "colors.toml").is_file():
                    slugs.add(path.name)
    return sorted(slugs)


def find_theme_dir(slug: str, user_home: Path) -> Path | None:
    for root in theme_roots(user_home):
        candidate = root / slug
        if (candidate / "colors.toml").is_file():
            return candidate
    return None


# Omarchy keeps the live copy of the active theme under ~/.local/state; the
# ~/.config path this used to read has been empty since that move, which is why
# every branch depending on it was silently dead.
CURRENT_DIRS = (".local/state/omarchy/current", ".config/omarchy/current")


def current_theme_dir(slug: str, user_home: Path) -> Path | None:
    """The live copy of `slug`, if it is the theme currently applied."""
    for relative in CURRENT_DIRS:
        root = user_home / relative
        name, theme = root / "theme.name", root / "theme"
        if name.is_file() and name.read_text().strip() == slug and theme.is_dir():
            return theme
    return None


def find_colors_toml(slug: str, user_home: Path) -> Path | None:
    current = current_theme_dir(slug, user_home)
    if current and (current / "colors.toml").is_file():
        return current / "colors.toml"
    directory = find_theme_dir(slug, user_home)
    return directory / "colors.toml" if directory else None


# Above this Oklab lightness a background is a light canvas. The installed
# themes leave a wide margin either side: the darkest light theme is 0.958 and
# the lightest dark theme is 0.324.
LIGHT_BG_MIN = 0.72


def is_light_theme(slug: str, user_home: Path, background: str) -> bool:
    """The background decides; a `light.mode` marker is an explicit override.

    Omarchy has no light.mode convention — no theme it ships carries the file —
    so treating it as the primary signal built every unmarked light theme as a
    dark one, which forced `color-scheme: dark` onto a white page.
    """
    for directory in (current_theme_dir(slug, user_home), find_theme_dir(slug, user_home)):
        if directory and (directory / "light.mode").is_file():
            return True
    return lightness(background) > LIGHT_BG_MIN


# ── Theme manifest ──────────────────────────────────────────────────────────

SPECIAL_NAMES = {
    "catppuccin": "Catppuccin",
    "catppuccin-latte": "Catppuccin Latte",
    "tokyo-night": "Tokyo Night",
    "matte-black": "Matte Black",
    "osaka-jade": "Osaka Jade",
    "rose-pine": "Rose Pine",
    "flexoki-light": "Flexoki Light",
    "retro-82": "Retro 82",
}


def humanize_theme_name(slug: str) -> str:
    if slug in SPECIAL_NAMES:
        return SPECIAL_NAMES[slug]
    return slug.replace("-", " ").title()


def write_themes_manifest(manifest_path: Path, manifest: dict) -> None:
    metadata = manifest_path.stat() if manifest_path.exists() else None
    temp = tempfile.NamedTemporaryFile(
        mode="w", prefix=".themes.json.", dir=manifest_path.parent, delete=False,
    )
    pending = Path(temp.name)
    try:
        with temp:
            temp.write(json.dumps(dict(sorted(manifest.items())), indent=2) + "\n")
            if os.geteuid() == 0:
                owner = metadata or manifest_path.parent.stat()
                os.fchown(temp.fileno(), owner.st_uid, owner.st_gid)
            os.fchmod(temp.fileno(), stat.S_IMODE(metadata.st_mode) if metadata else 0o644)
        os.replace(pending, manifest_path)
    finally:
        pending.unlink(missing_ok=True)


def ensure_themes_manifest(manifest_path: Path, user_home: Path) -> tuple[dict, int]:
    manifest: dict = json.loads(manifest_path.read_text()) if manifest_path.is_file() else {}
    added = 0
    for slug in discover_theme_slugs(user_home):
        if slug not in manifest:
            manifest[slug] = {
                "variant": slug,
                "display_name": humanize_theme_name(slug),
                "palette": {},
            }
            added += 1
    if added:
        write_themes_manifest(manifest_path, manifest)
    return manifest, added


def parse_toml_values(path: Path) -> dict[str, str]:
    try:
        import tomllib
    except ImportError:  # pragma: no cover - Python < 3.11
        import tomli as tomllib  # type: ignore[no-redef]
    try:
        data = tomllib.loads(path.read_text())
        return {k: v for k, v in data.items() if isinstance(v, str)}
    except Exception:
        values: dict[str, str] = {}
        for line in path.read_text().splitlines():
            match = re.match(r'\s*([A-Za-z0-9_]+)\s*=\s*"([^"]+)"', line)
            if match:
                values[match[1]] = match[2]
        return values


def pick(values: dict[str, str], *keys: str, default: str) -> str:
    for key in keys:
        value = values.get(key, "").strip()
        if value.startswith("#"):
            return value
    return default


# ── Palette construction ────────────────────────────────────────────────────

# Contrast floors. Body text targets AAA; supporting text targets AA; the
# non-text floors keep borders and accents perceivable without shouting.
TEXT_AAA = 7.0
TEXT_AA = 4.5
TEXT_DIM = 3.4
UI_STRONG = 3.0
BORDER_MIN = 1.30
BORDER_STRONG_MIN = 1.90
# Borders carry hue, not saturation. Past this the line reads as a colour rather
# than as an edge.
BORDER_CHROMA_MAX = 0.045


def build_palette(toml: dict[str, str], *, light: bool, overrides: dict[str, str]) -> dict:
    bg = pick(toml, "background", default="#f7f7f5" if light else "#22212c")
    fg_raw = pick(toml, "foreground", default="#1b1b1f" if light else "#f8f8f2")
    accent_raw = pick(toml, "accent", "color5", "color4", default="#9580ff")
    comment_raw = pick(toml, "comment", "color8", default=mix(fg_raw, bg, 0.45))
    # Hue source only — see the border derivation below. `lighter_background` is
    # the one key that reliably means "one step up from the canvas"; the others
    # are frequently a saturated ANSI colour.
    border_raw = pick(toml, "lighter_background", "selection_background", "color8",
                      default=mix(bg, fg_raw, 0.22))

    # Elevation ramp. Deltas are mirrored for light themes and pulled slightly
    # toward the accent hue so surfaces read as one tinted material.
    sign = -1.0 if light else 1.0
    tint_ratio = 0.05 if not light else 0.035

    def surface(delta: float, tint_amount: float) -> str:
        base = shift_lightness(bg, sign * delta)
        return with_lightness(mix(base, accent_raw, tint_amount), lightness(base))

    surface_1 = surface(0.032, tint_ratio)
    surface_2 = surface(0.060, tint_ratio * 1.2)
    surface_3 = surface(0.090, tint_ratio * 1.4)
    overlay = surface(0.075, tint_ratio * 1.3)
    sunken = shift_lightness(bg, -sign * 0.028) if not light else shift_lightness(bg, -0.022)
    code_bg = with_lightness(mix(sunken, accent_raw, tint_ratio * 0.8), lightness(sunken))

    # Foregrounds, measured against the busiest surface they can land on. The
    # repaint painter nests authored cards up to surface_3, so that is the
    # tightest case, not surface_2.
    worst_surface = surface_3
    fg = ensure_contrast(fg_raw, worst_surface, TEXT_AAA)
    fg_muted = ensure_contrast(mix(fg, comment_raw, 0.5), worst_surface, TEXT_AA)
    # Subtle text is derived from muted rather than straight from the theme's
    # comment colour: a very dim comment would otherwise be pushed *past* muted
    # by the contrast floor and invert the hierarchy. Hue comes from the
    # comment, lightness stays one clear step below muted.
    fg_subtle = ensure_contrast(
        with_lightness(mix(fg_muted, comment_raw, 0.6), lightness(fg_muted) - 0.07 * sign),
        worst_surface, TEXT_DIM)
    gap = 0.04
    if not light and lightness(fg_subtle) > lightness(fg_muted) - gap:
        fg_subtle = with_lightness(fg_subtle, lightness(fg_muted) - gap)
    elif light and lightness(fg_subtle) < lightness(fg_muted) + gap:
        fg_subtle = with_lightness(fg_subtle, lightness(fg_muted) + gap)

    # Borders are *derived* from the canvas rather than taken from the theme, and
    # take only hue from it. Used verbatim, a theme's border key is often a
    # bright chromatic tone — Catppuccin's resolved to Rosewater, which drew
    # every table rule and input outline at 12.95:1 against the canvas, louder
    # than its own body text at 11.34:1. Anchoring lightness to a fixed point on
    # the bg -> fg ramp gives every theme the same border weight instead.
    border = with_lightness(mix(bg, border_raw, 0.40), lightness(mix(bg, fg_raw, 0.22)))
    border_L, border_C, border_h = hex_to_oklch(border)
    border = oklch_to_hex((border_L, min(border_C, BORDER_CHROMA_MAX), border_h))
    border = ensure_contrast(border, bg, BORDER_MIN)
    if contrast_ratio(border, surface_2) < BORDER_MIN:
        border = ensure_contrast(border, surface_2, BORDER_MIN)
    # A guaranteed perceptual step, then the floor. Taking the floor alone left
    # border_strong identical to border on any theme whose border already
    # cleared it, so hover borders and the scrollbar thumb showed no state
    # change at all.
    border_strong = ensure_contrast(shift_lightness(border, sign * 0.10), bg, BORDER_STRONG_MIN)

    accent = ensure_contrast(accent_raw, bg, UI_STRONG)
    accent_hover = shift_lightness(accent, sign * 0.06, chroma_scale=1.05)
    if abs(lightness(accent_hover) - lightness(accent)) < 0.02:
        # The accent is already against the gamut ceiling, so brightening it is a
        # no-op and the control shows no hover response (a pure light yellow, say). Go the other way instead.
        accent_hover = shift_lightness(accent, -sign * 0.08, chroma_scale=1.05)
    accent_muted = with_lightness(mix(bg, accent, 0.30), lightness(surface_2))
    on_accent = "#0b0b0f" if contrast_ratio("#0b0b0f", accent) >= contrast_ratio("#ffffff", accent) else "#ffffff"
    on_accent = mix(on_accent, accent, 0.08)
    if contrast_ratio(on_accent, accent) < TEXT_AA:
        on_accent = "#0b0b0f" if lightness(accent) > 0.6 else "#ffffff"

    # Links land on every neutral surface the painter assigns, not just the
    # canvas, so they are floored against all of them (surface_3 and sunken sit
    # on opposite sides of bg, hence the second pass).
    def on_all_surfaces(colour: str) -> str:
        for _ in range(2):
            for surface in (bg, surface_1, surface_2, surface_3, sunken):
                colour = ensure_contrast(colour, surface, TEXT_AA)
        return colour

    link = on_all_surfaces(accent_raw)
    # Visited links must be tellable apart from unvisited ones at a glance.
    # Many Omarchy themes set accent to one of the ANSI colours, so the usual
    # "use color5" trick collapses; rotate the hue instead when it does.
    visited_raw = pick(toml, "color5", "color13", default=accent_raw)
    link_h, accent_h = hex_to_oklch(visited_raw)[2], hex_to_oklch(accent_raw)[2]
    if min(abs(link_h - accent_h), 360 - abs(link_h - accent_h)) < 25:
        L, C, h = hex_to_oklch(visited_raw)
        visited_raw = oklch_to_hex((L, C, (h + 55) % 360))
    link_visited = on_all_surfaces(visited_raw)

    selection_bg = with_lightness(mix(bg, accent_raw, 0.42), lightness(bg) + sign * 0.16)
    selection_fg = ensure_contrast(fg, selection_bg, 6.0)

    def semantic(*keys: str, default: str) -> str:
        # Measured against surface_2, not the base canvas: alerts and badges
        # put these colours on the elevated surface, which is the tighter case.
        return ensure_contrast(pick(toml, *keys, default=default), worst_surface, TEXT_AA)

    red = semantic("color1", "color9", default="#ff5555")
    green = semantic("color2", "color10", default="#50fa7b")
    yellow = semantic("color3", "color11", default="#f1fa8c")
    blue = semantic("color4", "color12", default="#8be9fd")
    magenta = semantic("color5", "color13", default="#ff79c6")
    cyan = semantic("color6", "color14", default="#8be9fd")
    orange = semantic("orange", "color3", default="#ffb86c")

    shadow_alpha = (0.10, 0.28) if light else (0.28, 0.56)

    palette = {
        "scheme": "light" if light else "dark",
        "background": bg,
        "surface1": surface_1,
        "surface2": surface_2,
        "surface3": surface_3,
        "overlay": overlay,
        "sunken": sunken,
        "codeBackground": code_bg,
        "foreground": fg,
        "foregroundMuted": fg_muted,
        "foregroundSubtle": fg_subtle,
        "border": border,
        "borderStrong": border_strong,
        "accent": accent,
        "accentHover": accent_hover,
        "accentMuted": accent_muted,
        "onAccent": on_accent,
        "link": link,
        "linkVisited": link_visited,
        "selectionBackground": selection_bg,
        "selectionForeground": selection_fg,
        "red": red,
        "orange": orange,
        "green": green,
        "cyan": cyan,
        "blue": blue,
        "magenta": magenta,
        "success": green,
        "warning": yellow,
        "danger": red,
        "info": blue,
        "shadow1": f"0 1px 2px rgba(0,0,0,{shadow_alpha[0]:.2f})",
        "shadow3": f"0 16px 40px rgba(0,0,0,{shadow_alpha[1]:.2f})",
    }
    palette["yellow"] = yellow
    palette.update({k: v for k, v in overrides.items() if isinstance(v, str)})
    palette.update(derive_roles(palette))
    return palette


# Hue families the repaint painter maps authored colours onto. `accent` stands
# in for a site's primary brand colour on interactive elements.
ROLE_HUES = ("accent", "red", "orange", "yellow", "green", "cyan", "blue", "magenta")


def _over(top: str, alpha: float, below: str) -> str:
    """Composite `top` at `alpha` over opaque `below` in sRGB, as browsers do."""
    t, b = hex_to_srgb(top), hex_to_srgb(below)
    return srgb_to_hex(tuple(alpha * x + (1 - alpha) * y for x, y in zip(t, b)))


def derive_roles(p: dict) -> dict:
    """Role pairs for the repaint painter, each built to clear its own floor.

    Every authored background is mapped to one of: a neutral surface, a hue
    tint (pale or dark chromatic panels), a hue solid (buttons, badges), or a
    veil over a photograph. Text on each is drawn from a set audited against
    it, so any text role the painter picks is legible on any backdrop it can
    land on.
    """
    bg, s1, s2, s3, sunken = (p[k] for k in ("background", "surface1", "surface2", "surface3", "sunken"))
    neutral = (bg, s1, s2, s3, sunken)
    out: dict = {}
    for hue in ROLE_HUES:
        solid = p["accent"] if hue == "accent" else p[hue]
        dark, light = "#0b0b0f", "#ffffff"
        base = dark if contrast_ratio(dark, solid) >= contrast_ratio(light, solid) else light
        on = mix(base, solid, 0.08)
        for candidate in (on, base, "#000000" if base == dark else "#ffffff"):
            if contrast_ratio(candidate, solid) >= TEXT_AA:
                on = candidate
                break
        tint = with_lightness(mix(bg, solid, 0.22), lightness(s2))
        for step in (s1, bg):
            if min(contrast_ratio(p["foregroundMuted"], tint), contrast_ratio(p["link"], tint)) >= TEXT_AA:
                break
            tint = with_lightness(tint, lightness(step))
        ink = solid
        for _ in range(3):
            for surface in (*neutral, tint):
                ink = ensure_contrast(ink, surface, TEXT_AA)
        out[f"on_{hue}"], out[f"tint_{hue}"], out[f"ink_{hue}"] = on, tint, ink

    # Veil: the canvas colour at the lowest alpha that keeps text at AA over the
    # worst possible pixel, pure black or pure white. The painter forces every
    # text node on a photo to the foreground role (links included), so only fg
    # has to clear it — flooring muted and link as well raises it enough to
    # all but hide the photo. Two hundredths of headroom absorb
    # 8-bit rounding.
    alpha = 1.0
    for step in range(101):
        a = step / 100
        if all(contrast_ratio(p["foreground"], _over(bg, a, px)) >= TEXT_AA for px in ("#000000", "#ffffff")):
            alpha = min(1.0, a + 0.02)
            break
    out["veilAlpha"] = round(alpha, 2)
    return out


def audit_palette(palette: dict) -> list[str]:
    """Return human-readable warnings for any contrast floor we failed to hit."""
    bg, s2 = palette["background"], palette["surface2"]
    checks = [
        ("foreground/surface2", palette["foreground"], s2, TEXT_AAA),
        ("foregroundMuted/surface2", palette["foregroundMuted"], s2, TEXT_AA),
        ("foregroundSubtle/surface2", palette["foregroundSubtle"], s2, TEXT_DIM),
        ("link/background", palette["link"], bg, TEXT_AA),
        ("linkVisited/background", palette["linkVisited"], bg, TEXT_AA),
        ("accent/background", palette["accent"], bg, UI_STRONG),
        ("onAccent/accent", palette["onAccent"], palette["accent"], TEXT_AA),
        ("selectionForeground/selectionBackground", palette["selectionForeground"], palette["selectionBackground"], 4.0),
        ("border/background", palette["border"], bg, BORDER_MIN),
    ]
    neutral = {k: palette[k] for k in ("background", "surface1", "surface2", "surface3", "sunken")}
    for name, surface in neutral.items():
        checks += [(f"foreground/{name}", palette["foreground"], surface, TEXT_AAA),
                   (f"foregroundMuted/{name}", palette["foregroundMuted"], surface, TEXT_AA),
                   (f"link/{name}", palette["link"], surface, TEXT_AA)]
    for hue in ROLE_HUES:
        solid = palette["accent"] if hue == "accent" else palette[hue]
        tint, ink = palette[f"tint_{hue}"], palette[f"ink_{hue}"]
        checks += [(f"on_{hue}/{hue}", palette[f"on_{hue}"], solid, TEXT_AA),
                   (f"foreground/tint_{hue}", palette["foreground"], tint, TEXT_AA),
                   (f"foregroundMuted/tint_{hue}", palette["foregroundMuted"], tint, TEXT_AA),
                   (f"link/tint_{hue}", palette["link"], tint, TEXT_AA),
                   (f"ink_{hue}/tint_{hue}", ink, tint, TEXT_AA)]
        checks += [(f"ink_{hue}/{name}", ink, surface, TEXT_AA) for name, surface in neutral.items()]
    for px in ("#000000", "#ffffff"):
        veiled = _over(bg, palette["veilAlpha"], px)
        checks.append((f"foreground/veil-over-{px}", palette["foreground"], veiled, TEXT_AA))
    warnings = []
    for label, a, b, target in checks:
        ratio = contrast_ratio(a, b)
        if ratio + 1e-6 < target:
            warnings.append(f"{label}: {ratio:.2f} < {target:.2f}")

    # A scheme that disagrees with its own canvas is the one palette fault that
    # passes every contrast check and still ruins the page: the repaint tier
    # forces `color-scheme` from it, so a light background labelled dark renders
    # native selects, scrollbars and date pickers dark over white content.
    declared_light = palette["scheme"] == "light"
    if declared_light is not (lightness(bg) > LIGHT_BG_MIN):
        warnings.append(f"scheme={palette['scheme']} but background lightness {lightness(bg):.2f}")

    # Borders are furniture. Louder than the text they enclose means the theme's
    # border source leaked a saturated accent into every table cell and input.
    border_ratio = contrast_ratio(palette["border"], bg)
    text_ratio = contrast_ratio(palette["foreground"], bg)
    if border_ratio > text_ratio * 0.45:
        warnings.append(f"border/background {border_ratio:.2f} vs text {text_ratio:.2f} (too loud)")
    return warnings


# ── CSS emission ────────────────────────────────────────────────────────────

CSS_VARS = [
    ("--ob-bg", "background"),
    ("--ob-surface-1", "surface1"),
    ("--ob-surface-2", "surface2"),
    ("--ob-surface-3", "surface3"),
    ("--ob-overlay", "overlay"),
    ("--ob-sunken", "sunken"),
    ("--ob-code-bg", "codeBackground"),
    ("--ob-fg", "foreground"),
    ("--ob-fg-muted", "foregroundMuted"),
    ("--ob-fg-subtle", "foregroundSubtle"),
    ("--ob-border", "border"),
    ("--ob-border-strong", "borderStrong"),
    ("--ob-accent", "accent"),
    ("--ob-accent-hover", "accentHover"),
    ("--ob-accent-muted", "accentMuted"),
    ("--ob-on-accent", "onAccent"),
    ("--ob-link", "link"),
    ("--ob-link-visited", "linkVisited"),
    ("--ob-selection-bg", "selectionBackground"),
    ("--ob-selection-fg", "selectionForeground"),
    ("--ob-red", "red"),
    ("--ob-orange", "orange"),
    ("--ob-green", "green"),
    ("--ob-cyan", "cyan"),
    ("--ob-blue", "blue"),
    ("--ob-magenta", "magenta"),
    ("--ob-yellow", "yellow"),
    ("--ob-success", "success"),
    ("--ob-warning", "warning"),
    ("--ob-danger", "danger"),
    ("--ob-info", "info"),
    ("--ob-shadow-1", "shadow1"),
    ("--ob-shadow-3", "shadow3"),
]


def palette_css(palette: dict, display_name: str, fonts: dict[str, str]) -> str:
    lines = [
        f"/* Omarchy palette — {display_name} (generated by sync-theme-palette.py; do not edit) */",
        ":root, :host {",
        f"  --ob-scheme: {palette['scheme']};",
        f"  --ob-font-sans: {fonts['sans']};",
        f"  --ob-font-mono: {fonts['mono']};",
    ]
    lines += [f"  {name}: {palette[key]};" for name, key in CSS_VARS]
    # Alpha derivatives stay in CSS so they compose against whatever they sit on.
    lines += [
        "  --ob-accent-tint: color-mix(in oklab, var(--ob-accent) 16%, transparent);",
        "  --ob-accent-tint-strong: color-mix(in oklab, var(--ob-accent) 30%, transparent);",
        "  --ob-border-soft: color-mix(in oklab, var(--ob-border) 55%, transparent);",
        "  --ob-scrim: color-mix(in oklab, var(--ob-sunken) 72%, transparent);",
    ]
    # Painter roles (see derive_roles). Solids are the hue variables above.
    for hue in ROLE_HUES:
        lines += [f"  --ob-tint-{hue}: {palette[f'tint_{hue}']};",
                  f"  --ob-ink-{hue}: {palette[f'ink_{hue}']};"]
        if hue != "accent":  # --ob-on-accent is already emitted
            lines.append(f"  --ob-on-{hue}: {palette[f'on_{hue}']};")
    r, g, b = (int(palette["background"][i:i + 2], 16) for i in (1, 3, 5))
    lines += [
        f"  --ob-veil: rgb({r} {g} {b} / {palette['veilAlpha']});",
        "  --ob-hover: color-mix(in srgb, var(--ob-fg) 9%, transparent);",
        "}",
    ]
    return "\n".join(lines) + "\n"


# ── Zen chrome templating ───────────────────────────────────────────────────

CHROME_MAP = {
    "{{BACKGROUND}}": "background",
    "{{ELEVATED}}": "surface1",
    "{{SUBTLE}}": "surface2",
    "{{DEEP}}": "sunken",
    "{{FOREGROUND}}": "foreground",
    "{{FOREGROUND_MUTED}}": "foregroundMuted",
    "{{COMMENT}}": "foregroundSubtle",
    "{{ACCENT}}": "accent",
    "{{ACCENT_SOFT}}": "accentMuted",
    "{{ACCENT_HOVER}}": "accentHover",
    "{{BORDER}}": "border",
    "{{SELECTION}}": "selectionBackground",
}


def render_template(template: Path, dest: Path, palette: dict, display_name: str, fonts: dict[str, str]) -> None:
    text = template.read_text()
    text = text.replace("{{DISPLAY_NAME}}", display_name)
    text = text.replace("{{FONT_SANS}}", fonts["sans"]).replace("{{FONT_MONO}}", fonts["mono"])
    for token, key in CHROME_MAP.items():
        text = text.replace(token, palette[key])
    leftover = sorted(set(re.findall(r"\{\{[A-Z0-9_]+\}\}", text)))
    if leftover:
        raise SystemExit(f"Unreplaced placeholders in {template.name}: {', '.join(leftover)}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(text)


def read_fonts(browser_root: Path) -> dict[str, str]:
    config = browser_root / "fonts.json"
    default = {
        "sans": '"Liberation Sans", ui-sans-serif, system-ui, sans-serif',
        "mono": '"JetBrainsMono Nerd Font", ui-monospace, SFMono-Regular, monospace',
    }
    if config.is_file():
        try:
            default.update({k: v for k, v in json.loads(config.read_text()).items() if isinstance(v, str)})
        except json.JSONDecodeError:
            pass
    return default


# ── Driver ──────────────────────────────────────────────────────────────────

def sync_theme(browser_root: Path, slug: str, manifest: dict, user_home: Path, *, write_chrome: bool) -> Path | None:
    if slug not in manifest:
        raise SystemExit(f"Unsupported browser theme slug: {slug}")
    entry = manifest[slug]
    display_name = entry["display_name"]

    toml_path = find_colors_toml(slug, user_home)
    if not toml_path:
        print(f"Missing colors.toml for {slug} (home={user_home})", file=sys.stderr)
        return None

    toml = parse_toml_values(toml_path)
    light = is_light_theme(slug, user_home, pick(toml, "background", default="#22212c"))
    palette = build_palette(toml, light=light, overrides=entry.get("palette", {}))
    palette["name"] = display_name
    palette["slug"] = slug

    warnings = audit_palette(palette)
    for warning in warnings:
        print(f"  contrast warning [{slug}]: {warning}", file=sys.stderr)

    fonts = read_fonts(browser_root)
    variant_dir = browser_root / "variants" / entry["variant"]
    variant_dir.mkdir(parents=True, exist_ok=True)
    (variant_dir / "colors.json").write_text(json.dumps(palette, indent=2) + "\n")
    (variant_dir / "palette.css").write_text(palette_css(palette, display_name, fonts))

    if write_chrome:
        engine = browser_root / "engine"
        render_template(engine / "userChrome.template.css", browser_root / "zen" / "userChrome.css",
                        palette, display_name, fonts)
        render_template(engine / "zen-letterboxing-mod.template.css", browser_root / "zen" / "letterboxing-mod.css",
                        palette, display_name, fonts)
    return variant_dir


def run_sync(action: str) -> int:
    browser_root = BROWSER_ROOT
    manifest_path = browser_root / "themes.json"
    user_home = resolve_user_home()

    manifest, added = ensure_themes_manifest(manifest_path, user_home)
    if action == "--ensure-manifest":
        print(f"Browser themes manifest: {len(manifest)} theme(s)" + (f", +{added} new" if added else ""))
        return 0

    if action == "--audit":
        failures = 0
        for slug in sorted(manifest):
            toml_path = find_colors_toml(slug, user_home)
            if not toml_path:
                continue
            toml = parse_toml_values(toml_path)
            light = is_light_theme(slug, user_home, pick(toml, "background", default="#22212c"))
            palette = build_palette(toml, light=light, overrides=manifest[slug].get("palette", {}))
            issues = audit_palette(palette)
            status = "ok " if not issues else "FAIL"
            failures += bool(issues)
            print(f"[{status}] {slug:34s} {palette['scheme']:5s} bg={palette['background']}")
            for issue in issues:
                print(f"         {issue}")
        print(f"\n{failures} theme(s) with contrast failures")
        return 1 if failures else 0

    if action == "--sync-all-palettes":
        synced = sum(
            1 for slug in sorted(manifest)
            if sync_theme(browser_root, slug, manifest, user_home, write_chrome=False) is not None
        )
        active = browser_root / "active-theme"
        if active.is_file() and active.read_text().strip() in manifest:
            sync_theme(browser_root, active.read_text().strip(), manifest, user_home, write_chrome=True)
        print(f"Synced palettes for {synced} theme(s)")
        return 0

    variant_dir = sync_theme(browser_root, action, manifest, user_home, write_chrome=True)
    if variant_dir is None:
        return 1
    (browser_root / "active-theme").write_text(action + "\n")
    print(f"Synced palette for {manifest[action]['display_name']} -> {variant_dir}")
    return 0


def main() -> int:
    if len(sys.argv) != 2:
        print(f"Usage: {sys.argv[0]} <theme-slug|--ensure-manifest|--sync-all-palettes|--audit>", file=sys.stderr)
        return 2

    lock_path = BROWSER_ROOT / ".build.lock"
    inherited = os.environ.get("OB_BUILD_LOCK_FD")
    if inherited is None:
        old_umask = os.umask(0o022)
        try:
            fd = os.open(lock_path, os.O_CREAT | os.O_RDONLY, 0o644)
        finally:
            os.umask(old_umask)
    else:
        fd = int(inherited)
    with os.fdopen(fd, "rb") as lock:
        if inherited is not None and not os.path.samestat(os.fstat(fd), lock_path.stat()):
            raise ValueError("OB_BUILD_LOCK_FD does not refer to .build.lock")
        fcntl.flock(lock, fcntl.LOCK_EX)
        return run_sync(sys.argv[1])


if __name__ == "__main__":
    raise SystemExit(main())
