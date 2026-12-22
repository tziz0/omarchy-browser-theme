#!/usr/bin/python3
"""Native messaging bridge for the local browser theme engine (Linux)."""

import base64
import ctypes
import datetime
import fcntl
import json
import os
from pathlib import Path
import re
import selectors
import struct
import sys

ROOT = Path(__file__).resolve().parent.parent
STATE = Path(os.environ.get("OB_STATE_DIR") or Path.home() / ".local/state/omarchy-browser")
REPORTS = Path(os.environ.get("OB_REPORT_DIR") or Path.home() / ".local/share/omarchy-browser/reports")
HEADER = struct.Struct("=I")
EVENT = struct.Struct("=iIII")
IN_CREATE, IN_MOVED_TO, IN_Q_OVERFLOW = 0x100, 0x80, 0x4000
MAX_MESSAGE = 64 * 1024 * 1024


def send(message):
    payload = json.dumps(message, separators=(",", ":")).encode()
    sys.stdout.buffer.write(HEADER.pack(len(payload)) + payload)
    sys.stdout.buffer.flush()


def watch():
    libc = ctypes.CDLL(None, use_errno=True)
    fd = libc.inotify_init1(os.O_CLOEXEC | os.O_NONBLOCK)
    if fd < 0:
        raise OSError(ctypes.get_errno(), "inotify_init1")
    if libc.inotify_add_watch(fd, os.fsencode(ROOT), IN_CREATE | IN_MOVED_TO) < 0:
        error = ctypes.get_errno()
        os.close(fd)
        raise OSError(error, f"inotify_add_watch: {ROOT}")
    return fd


def extension_changed(events):
    offset = 0
    while offset < len(events):
        _, mask, _, length = EVENT.unpack_from(events, offset)
        offset += EVENT.size
        if mask & IN_Q_OVERFLOW or events[offset:offset + length].rstrip(b"\0") == b"extension":
            return True
        offset += length
    return False


def browser_details():
    # The browser launches us directly. Its executable identifies Chromium
    # variants whose JavaScript user agent exposes only Chromium's name.
    try:
        executable = os.readlink(f"/proc/{os.getppid()}/exe").lower()
    except OSError:
        return "unknown", None
    for marker, browser in (("brave-origin", "brave-origin"), ("helium", "helium"),
                            ("zen", "zen"), ("brave", "brave"), ("chrom", "chromium")):
        if marker in executable:
            break
    else:
        return "unknown", None

    # The exposed WebExtension version may be a reduced engine version.
    # These packaged builds are under /opt/<package>; use local package
    # metadata when it identifies the running executable's installation.
    location = Path(executable)
    if location.parent.parent != Path("/opt") or executable.endswith(" (deleted)"):
        return browser, None
    package = location.parent.name
    pattern = re.compile(re.escape(package) + r"-(?:[0-9]+:)?(.+)-[0-9.]+")
    for entry in Path("/var/lib/pacman/local").glob(package + "-*"):
        match = pattern.fullmatch(entry.name)
        if match:
            return browser, match[1]
    return browser, None


def append_line(path, data):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    payload = memoryview((json.dumps(data, separators=(",", ":")) + "\n").encode())
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_CLOEXEC, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        while payload:
            written = os.write(fd, payload)
            if not written:
                raise OSError(f"incomplete write to {path}")
            payload = payload[written:]
    finally:
        os.close(fd)


def save_report(message, browser):
    data = message["data"]
    data["browser"] = browser
    host = re.sub(r"[^a-zA-Z0-9.-]", "_", data["host"])[:180]
    timestamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    stem = f"{timestamp}-{browser}-{host}"
    png = None
    if data["tier"] != "off":
        prefix = "data:image/png;base64,"
        image = message.get("png")
        if not isinstance(image, str) or not image.startswith(prefix):
            raise ValueError("expected a PNG data URL")
        png = base64.b64decode(image[len(prefix):], validate=True)
        if not png.startswith(b"\x89PNG\r\n\x1a\n"):
            raise ValueError("invalid PNG signature")
    REPORTS.mkdir(mode=0o700, parents=True, exist_ok=True)
    suffix = 0
    while True:
        name = f"{stem}-{suffix}" if suffix else stem
        report = REPORTS / f"{name}.json"
        try:
            metadata = report.open("x")
            break
        except FileExistsError:
            suffix += 1
    screenshot = None
    try:
        with metadata:
            if png is not None:
                candidate = REPORTS / f"{name}.png"
                with candidate.open("xb") as stream:
                    screenshot = candidate
                    stream.write(png)
            data["screenshot"] = screenshot.name if screenshot else None
            json.dump(data, metadata, indent=2)
            metadata.write("\n")
        append_line(REPORTS / "index.jsonl", {
            "report": report.name, "screenshot": data["screenshot"], "browser": browser,
            "host": data["host"], "tier": data["tier"], "at": data["at"],
        })
    except Exception:
        report.unlink(missing_ok=True)
        if screenshot is not None:
            screenshot.unlink(missing_ok=True)
        raise
    return report.name


def handle(message, browser):
    if not isinstance(message, dict):
        send({"type": "report-result", "id": None, "error": "expected a message object"})
        return
    kind = message.get("type")
    if kind == "applied":
        append_line(STATE / "switch.jsonl", {**message, "browser": browser})
    elif kind == "report":
        request_id = message.get("id")
        try:
            if not isinstance(request_id, str) or not request_id:
                raise ValueError("expected a report id")
            name = save_report(message, browser)
        except (OSError, ValueError, TypeError, KeyError) as error:
            send({"type": "report-result", "id": request_id, "error": str(error)})
        else:
            send({"type": "report-result", "id": request_id, "name": name})


def main():
    os.umask(0o077)
    browser, version = browser_details()
    fd = watch()
    messages = bytearray()

    def push():
        try:
            palette = json.loads((ROOT / "extension/palette.json").read_bytes())
        except (OSError, ValueError) as error:
            send({"type": "host-error", "error": str(error)})
            return
        # The worker deduplicates successful applies. A rebuild of the same
        # theme must still reach it so a failed apply can be retried.
        send({"type": "palette", "browser": browser, "browserVersion": version, **palette})

    try:
        with selectors.DefaultSelector() as selector:
            selector.register(fd, selectors.EVENT_READ)
            selector.register(0, selectors.EVENT_READ)
            push()
            while True:
                for key, _ in selector.select():
                    if key.fd == fd:
                        if extension_changed(os.read(fd, 65536)):
                            push()
                        continue
                    chunk = os.read(0, 65536)
                    if not chunk:
                        return
                    messages.extend(chunk)
                    while len(messages) >= HEADER.size:
                        size, = HEADER.unpack_from(messages)
                        if size > MAX_MESSAGE:
                            raise ValueError("native message exceeds maximum size")
                        end = HEADER.size + size
                        if len(messages) < end:
                            break
                        try:
                            message = json.loads(messages[HEADER.size:end])
                        except (ValueError, UnicodeError, RecursionError):
                            del messages[:end]
                            send({"type": "report-result", "id": None, "error": "invalid message JSON"})
                            continue
                        del messages[:end]
                        handle(message, browser)
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        main()
    except BrokenPipeError:
        pass
