#!/bin/bash
# Turn the Omarchy page engine off without uninstalling it.
#
# Removes the extension from every Chromium flags file and every Zen profile,
# and empties Zen's about:-page sheet. Re-enable with
# apply-browser-theme.sh <slug>.

set -euo pipefail

BROWSER_ROOT="${HOME}/.config/omarchy/browser"
EXT_PATH="${BROWSER_ROOT}/extension"

for flags in brave-flags.conf brave-origin-flags.conf brave-origin-beta-flags.conf \
             helium-browser-flags.conf chromium-flags.conf; do
  file="${HOME}/.config/${flags}"
  [[ -f "$file" ]] || continue
  python3 - "$file" "$EXT_PATH" <<'PY'
import pathlib, sys
path, drop = pathlib.Path(sys.argv[1]), str(pathlib.Path(sys.argv[2]).resolve())
out = []
for line in path.read_text().splitlines():
    if line.startswith("--load-extension="):
        kept = [p for p in line.split("=", 1)[1].split(",")
                if p.strip() and str(pathlib.Path(p.strip()).expanduser().resolve()) != drop]
        if not kept:
            continue
        line = "--load-extension=" + ",".join(kept)
    out.append(line)
path.write_text("\n".join(out).rstrip() + "\n")
PY
done

# Zen: the proxy file is the whole install; Zen drops the add-on on next start.
if [[ -d "${HOME}/.config/zen" ]]; then
  find "${HOME}/.config/zen" -path '*/extensions/omarchy-browser-theme@omarchy.local' -type f -delete
fi

printf '/* Omarchy page theming disabled. Re-run apply-browser-theme.sh to restore. */\n' \
  > "${BROWSER_ROOT}/zen/userContent.css"

touch "${BROWSER_ROOT}/theming-disabled"

echo "Omarchy page theming disabled. Restart your browsers."
echo "Zen chrome (toolbar) theming is untouched; remove chrome/userChrome.css to drop that too."
