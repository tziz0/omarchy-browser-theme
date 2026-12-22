"""Perceptual colour maths (Oklab / Oklch) with WCAG contrast guarantees.

Pure stdlib. Used by the palette generator to build elevation ramps and to
guarantee legibility for every Omarchy theme without hand-tuning each one.
"""

from __future__ import annotations

import math

Rgb = tuple[float, float, float]


# ── sRGB ────────────────────────────────────────────────────────────────────

def hex_to_srgb(value: str) -> Rgb:
    raw = value.strip().lstrip("#")
    if len(raw) == 3:
        raw = "".join(ch * 2 for ch in raw)
    if len(raw) == 8:  # #rrggbbaa — alpha is dropped, palettes are opaque
        raw = raw[:6]
    if len(raw) != 6:
        raise ValueError(f"Invalid hex colour: {value!r}")
    return tuple(int(raw[i : i + 2], 16) / 255.0 for i in (0, 2, 4))  # type: ignore[return-value]


def srgb_to_hex(rgb: Rgb) -> str:
    return "#" + "".join(f"{round(max(0.0, min(1.0, c)) * 255):02x}" for c in rgb)


def _to_linear(c: float) -> float:
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def _from_linear(c: float) -> float:
    return c * 12.92 if c <= 0.0031308 else 1.055 * (c ** (1 / 2.4)) - 0.055


# ── Oklab ───────────────────────────────────────────────────────────────────

def srgb_to_oklab(rgb: Rgb) -> Rgb:
    r, g, b = (_to_linear(c) for c in rgb)
    l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b
    m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b
    s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b
    l_, m_, s_ = (math.copysign(abs(v) ** (1 / 3), v) for v in (l, m, s))
    return (
        0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
        1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
        0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_,
    )


def oklab_to_srgb(lab: Rgb) -> Rgb:
    L, a, b = lab
    l_ = L + 0.3963377774 * a + 0.2158037573 * b
    m_ = L - 0.1055613458 * a - 0.0638541728 * b
    s_ = L - 0.0894841775 * a - 1.2914855480 * b
    l, m, s = (v ** 3 for v in (l_, m_, s_))
    lin = (
        +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
    )
    return tuple(min(1.0, max(0.0, _from_linear(c))) for c in lin)  # type: ignore[return-value]


def oklab_to_oklch(lab: Rgb) -> Rgb:
    L, a, b = lab
    return (L, math.hypot(a, b), math.degrees(math.atan2(b, a)) % 360.0)


def oklch_to_oklab(lch: Rgb) -> Rgb:
    L, C, h = lch
    rad = math.radians(h)
    return (L, C * math.cos(rad), C * math.sin(rad))


def hex_to_oklch(value: str) -> Rgb:
    return oklab_to_oklch(srgb_to_oklab(hex_to_srgb(value)))


def oklch_to_hex(lch: Rgb) -> str:
    return srgb_to_hex(oklab_to_srgb(oklch_to_oklab(lch)))


# ── Operations ──────────────────────────────────────────────────────────────

def lightness(value: str) -> float:
    return hex_to_oklch(value)[0]


def chroma(value: str) -> float:
    return hex_to_oklch(value)[1]


def with_lightness(value: str, target: float, *, chroma_scale: float = 1.0) -> str:
    L, C, h = hex_to_oklch(value)
    return oklch_to_hex((max(0.0, min(1.0, target)), max(0.0, C * chroma_scale), h))


def shift_lightness(value: str, delta: float, *, chroma_scale: float = 1.0) -> str:
    L, C, h = hex_to_oklch(value)
    return oklch_to_hex((max(0.0, min(1.0, L + delta)), max(0.0, C * chroma_scale), h))


def mix(left: str, right: str, ratio: float) -> str:
    """Perceptual mix in Oklab; ratio 0 → left, 1 → right."""
    a = srgb_to_oklab(hex_to_srgb(left))
    b = srgb_to_oklab(hex_to_srgb(right))
    return srgb_to_hex(oklab_to_srgb(tuple(x + (y - x) * ratio for x, y in zip(a, b))))  # type: ignore[arg-type]


def tint(base: str, toward: str, ratio: float, *, keep_lightness: bool = False) -> str:
    """Pull `base` toward `toward`'s hue/chroma, optionally preserving lightness."""
    L = hex_to_oklch(base)[0]
    out = mix(base, toward, ratio)
    return with_lightness(out, L) if keep_lightness else out


# ── Contrast ────────────────────────────────────────────────────────────────

def relative_luminance(value: str) -> float:
    r, g, b = (_to_linear(c) for c in hex_to_srgb(value))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast_ratio(a: str, b: str) -> float:
    la, lb = relative_luminance(a), relative_luminance(b)
    hi, lo = max(la, lb), min(la, lb)
    return (hi + 0.05) / (lo + 0.05)


def ensure_contrast(fg: str, bg: str, target: float, *, prefer: str | None = None) -> str:
    """Return `fg` adjusted in Oklab lightness until it clears `target` on `bg`.

    Hue and chroma are preserved as far as gamut allows, so themed colours stay
    recognisable. `prefer` forces the direction ("lighter"/"darker"); by default
    we move away from the background's lightness.
    """
    if contrast_ratio(fg, bg) >= target:
        return fg
    direction = prefer or ("lighter" if relative_luminance(bg) < 0.18 else "darker")
    L, C, h = hex_to_oklch(fg)
    limit = 1.0 if direction == "lighter" else 0.0
    # Track the *closest* passing candidate, not the highest-contrast one:
    # overshooting turns a theme's mid-blue link into near-black for the sake
    # of a tenth of a contrast point and throws away the theme's character.
    best, best_ratio, best_delta = None, 0.0, None
    lo, hi = L, limit
    for _ in range(24):
        mid = (lo + hi) / 2
        candidate = oklch_to_hex((mid, C, h))
        ratio = contrast_ratio(candidate, bg)
        if ratio >= target:
            delta = abs(mid - L)
            if best_delta is None or delta < best_delta:
                best, best_ratio, best_delta = candidate, ratio, delta
            hi = mid  # pull back toward the original lightness
        else:
            lo = mid
    if best is not None and best_ratio >= target:
        return best
    best, best_ratio = best or fg, max(best_ratio, contrast_ratio(fg, bg))
    # Gamut-limited: sacrifice chroma before legibility.
    for scale in (0.7, 0.45, 0.2, 0.0):
        candidate = oklch_to_hex((limit if direction == "lighter" else 0.0, C * scale, h))
        for step in range(21):
            L2 = (limit * step + L * (20 - step)) / 20
            probe = oklch_to_hex((L2, C * scale, h))
            if contrast_ratio(probe, bg) >= target:
                return probe
        if contrast_ratio(candidate, bg) > best_ratio:
            best, best_ratio = candidate, contrast_ratio(candidate, bg)
    return best
