# omarchy-browser-theme

[![CI](https://github.com/tziz0/omarchy-browser-theme/actions/workflows/ci.yml/badge.svg)](https://github.com/tziz0/omarchy-browser-theme/actions/workflows/ci.yml)

Makes web pages follow the desktop theme. When the [Omarchy](https://omarchy.org)
theme changes, every open tab in Zen, Helium, Brave and Chromium is repainted in the
new colours, without a reload or a browser restart.

Python and Bash build the palette and place the files. The part inside the browser is
a small extension in plain JavaScript and CSS, with no libraries.

## How it works

1. `sync-theme-palette.py` reads the theme's `colors.toml` and builds a full palette in
   Oklab. A theme only defines a few colours; the rest are derived, and body text is
   pushed until it reaches 7:1 contrast and supporting text until it reaches 4.5:1.
2. `build-engine.py` writes the extension with those colours filled in. Chromium
   browsers load it from a flag, Zen from a sideloaded copy.
3. The extension repaints each page: it looks at what a site actually rendered, then
   maps backgrounds, text, borders and code blocks onto the palette.
4. On a theme change, a native messaging host tells the running browsers, and they
   swap colours in place.

On my machine a theme switch reached a repainted tab in 110 ms (median) in Helium and
Brave Origin and 159 ms in Zen, over 25 tabs each. The slowest was 189 ms. The script I
used to measure that is not in this repository.

## What happens to a site

| Tier | Effect |
|---|---|
| `repaint` | The page is rebuilt from the palette |
| `harmonize` | Only accents and scrollbars; the site keeps its own light or dark scheme |
| `media` | Never repainted, black letterbox. For video sites |
| `off` | Nothing at all. Sign-in and payment pages start here |

By default everything that is not pinned is repainted. In *native* mode, a site that
already follows the system's light or dark setting is left alone. `Alt+Shift+D` switches
between the two.

```bash
./tier example.com off     # pin a site
./tier example.com auto    # forget the pin
./tier                     # list the pins
```

`Alt+Shift+Y` saves a report about a page that looks wrong to
`~/.local/share/omarchy-browser/reports/`. It stays on your machine, but it describes the
page you were on, so read it before you share it.

## Install

Needs Omarchy, Python 3, Node.js (for the tests) and GNU coreutils 9.5 or newer. The
directory is fixed:

```bash
git clone https://github.com/tziz0/omarchy-browser-theme ~/.config/omarchy/browser
install -Dm755 ~/.config/omarchy/browser/hooks/theme-set ~/.config/omarchy/hooks/theme-set
~/.config/omarchy/browser/apply-browser-theme.sh
```

If you already have a `theme-set` hook, add a call to this one instead of replacing it.
Restart the browsers once. After that, theme changes apply live.

`disable-browser-theming.sh` takes it out again.

## Read this before installing

- The extension can read and change every http and https page. It has to, to repaint
  them. Nothing is sent anywhere: it talks only to the local host program in `host/`.
- For Zen, the script sets `xpinstall.signatures.required` to `false` and
  `extensions.autoDisableScopes` to `14`, because the extension is not signed by
  Mozilla. That lets **any** unsigned add-on install in that profile. If you do not want
  this, use only the Chromium browsers.
- In every Zen profile it also replaces `userChrome.css` and `userContent.css` (yours are
  kept as `*.before-omarchy`) and sets the default fonts from `fonts.json`. These settings
  sit in a marked block in `user.js`, which `disable-browser-theming.sh` does not remove.
- It edits the browsers' `~/.config/*-flags.conf` files and adds native messaging hosts.

## Limits

- Images are never recoloured, so a dark logo with a transparent background can
  disappear on a dark theme.
- Only the top document is painted, not embedded frames. Editors built on
  `contenteditable` keep their own colours.
- A page's own opacity is respected, so text a site has faded can end up below the
  contrast targets.
- Tested on Omarchy only.

## Tests

```bash
python -m unittest discover -s tests -v     # palette and build, no browser
./test-engine.py --only chromium            # repaints 35 local pages, light and dark
```

The second one starts a separate headless browser with a temporary profile, loads the
pages in `tests/fixtures/`, and measures the contrast of every piece of text. CI runs it
in Chromium. I also ran it in Firefox Developer Edition, which shares Zen's engine.

---

Taken from my own machine, with settings specific to it removed. Built with the help of
AI coding assistants. MIT license.
