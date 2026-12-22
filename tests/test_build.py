"""Everything short of a browser: palettes, the built extension, install and removal.

Each test works on a copy of the repository inside a temporary HOME, so nothing
outside it is read or written. ../test-engine.py is the part that needs browsers.
"""
import json
import os
import select
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
ID = "omarchy-browser-theme@omarchy.local"


class Case(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.config = self.home / ".config"
        self.root = self.config / "omarchy/browser"
        shutil.copytree(REPO, self.root, ignore=shutil.ignore_patterns(
            ".git", "tests", "__pycache__", "extension", "variants", "zen", "themes.json", "active-theme"))
        shutil.copytree(REPO / "tests/themes", self.config / "omarchy/themes")
        self.env = {"HOME": str(self.home), "PATH": os.environ["PATH"], "OMARCHY_PATH": str(self.home / "none"),
                    "PYTHONDONTWRITEBYTECODE": "1"}

    def run_it(self, *args, ok=True):
        result = subprocess.run([self.root / args[0], *args[1:]], env=self.env, capture_output=True, text=True)
        if ok:
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def json(self, *parts):
        return json.loads(self.root.joinpath(*parts).read_text())


class Palettes(Case):
    def test_every_contrast_floor_holds_even_for_a_harsh_theme(self):
        self.run_it("sync-theme-palette.py", "--ensure-manifest")
        audit = self.run_it("sync-theme-palette.py", "--audit").stdout
        for theme in ("sample-dark", "sample-light", "sample-harsh"):
            self.assertRegex(audit, rf"\[ok \] {theme} ")

    def test_background_decides_the_scheme(self):
        self.run_it("sync-theme-palette.py", "--ensure-manifest")
        self.run_it("sync-theme-palette.py", "--sync-all-palettes")
        self.assertEqual(self.json("variants/sample-light/colors.json")["scheme"], "light")
        self.assertEqual(self.json("variants/sample-dark/colors.json")["scheme"], "dark")


class Apply(Case):
    def setUp(self):
        super().setUp()
        self.profile = self.config / "zen/abc.default"
        self.profile.mkdir(parents=True)
        (self.profile / "prefs.js").write_text("")
        (self.profile / "user.js").write_text('user_pref("mine", 1);\n')
        self.other = self.home / "other-extension"
        self.other.mkdir()
        self.flags = self.config / "chromium-flags.conf"
        self.flags.write_text(f"--mine\n--load-extension={self.other},{self.home}/deleted\n")

    def loaded(self):
        line = next((x for x in self.flags.read_text().splitlines() if x.startswith("--load-extension=")), "=")
        return line.split("=", 1)[1].split(",")

    def test_install_switch_and_removal(self):
        extension = self.root / "extension"
        self.run_it("apply-browser-theme.sh", "sample-dark")
        dark = (extension / "palette.css").read_text()
        # Keeps the user's flags and extensions, drops only the dead path.
        self.assertIn("--mine", self.flags.read_text())
        self.assertEqual(self.loaded(), [str(self.other), str(extension)])
        self.assertEqual((self.profile / "extensions" / ID).read_text().strip(), str(extension))

        self.run_it("apply-browser-theme.sh", "sample-light")
        self.assertNotEqual((extension / "palette.css").read_text(), dark)
        user = (self.profile / "user.js").read_text()
        self.assertEqual(user.count(">>> omarchy-browser-theme"), 1)
        self.assertIn('user_pref("mine", 1);', user)

        self.run_it("disable-browser-theming.sh")
        self.assertEqual(self.loaded(), [str(self.other)])
        self.assertFalse((self.profile / "extensions" / ID).exists())

    def test_hook_stays_off_after_disabling(self):
        hook = "hooks/theme-set"
        self.run_it("apply-browser-theme.sh", "sample-dark")
        self.run_it(hook, "Sample Light")
        self.assertEqual((self.root / "active-theme").read_text().strip(), "sample-light")
        self.run_it("disable-browser-theming.sh")
        self.run_it(hook, "Sample Dark")
        self.assertEqual((self.root / "active-theme").read_text().strip(), "sample-light")

    def test_own_pin_beats_the_curated_one(self):
        self.run_it("apply-browser-theme.sh", "sample-dark")
        self.assertIn("github.com", self.json("extension/routes.json")["harmonize"])
        self.run_it("tier", "https://github.com/some/page", "off")
        routes = self.json("extension/routes.json")
        self.assertIn("github.com", routes["off"])
        self.assertNotIn("github.com", routes["harmonize"])

    def test_verifier_rejects_a_broken_sheet(self):
        sheet = self.root / "engine/pages-media.css"
        sheet.write_text(sheet.read_text() + "\na { color: var(--ob-no-such-colour); }\n")
        result = self.run_it("apply-browser-theme.sh", "sample-dark", ok=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("--ob-no-such-colour", result.stderr)
        self.assertIn("lacks !important", result.stderr)


class NativeHost(Case):
    def test_pushes_each_new_palette(self):
        extension = self.root / "extension"
        palette = {"rev": "one", "theme": "t", "scheme": "dark", "t_hook": 1, "css": "", "chrome": {}}
        extension.mkdir()
        (extension / "palette.json").write_text(json.dumps(palette))
        process = subprocess.Popen([sys.executable, self.root / "host/omarchy-browser-host.py"], env=self.env,
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE)

        def receive():
            self.assertTrue(select.select([process.stdout], [], [], 5)[0], "no message from the host")
            return json.loads(process.stdout.read(struct.unpack("=I", process.stdout.read(4))[0]))

        try:
            self.assertEqual(receive()["rev"], "one")
            staged = self.root / "staged"
            staged.mkdir()
            (staged / "palette.json").write_text(json.dumps({**palette, "rev": "two"}))
            extension.rename(self.root / "old")
            staged.rename(extension)
            self.assertEqual(receive()["rev"], "two")
        finally:
            process.stdin.close()
            self.assertEqual(process.wait(timeout=5), 0)  # leaves when the browser does
            process.stdout.close()


if __name__ == "__main__":
    unittest.main()
