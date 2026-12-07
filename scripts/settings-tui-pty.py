#!/usr/bin/env python3
"""Exercise RoutePick in a real PTY using only synthetic, local settings."""

import argparse
import contextlib
import errno
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import struct
import signal
import tempfile
import termios
import time
import unicodedata

ROOT = Path(__file__).resolve().parents[1]
UP = b"\x1b[A"
DOWN = b"\x1b[B"
HOME = b"\x1b[H"
DELETE = b"\x1b[3~"
ESC = b"\x1b"
ENTER = b"\r"
ALT_ON = b"\x1b[?1049h"
ALT_OFF = b"\x1b[?1049l"
FIXTURE = {
    "subscriptions": [{"name": "Demo provider", "url": "https://provider.invalid/sub/DEMO_TOKEN"}],
    "services": [{"name": "Demo check", "url": "https://service.invalid/"}],
    "filter": {"countries": ["DE", "NL"]},
}


# OpenTUI emits cursor-addressed frame diffs. Apply their printable runs and
# screen controls so assertions see the composed screen, including unchanged cells.
CONTROL = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[^\[])|[\x00-\x1f]")


class Screen:
    def __init__(self):
        self.rows = []
        self.x = self.y = 0

    def resize(self, cols, rows):
        self.rows = [(line + [" "] * cols)[:cols] for line in (self.rows + [[]] * rows)[:rows]]

    def update(self, output):
        for part in re.split(f"({CONTROL.pattern})", output.decode(errors="replace")):
            if part.startswith("\x1b["):
                if part.endswith(("H", "f")):
                    positions = part[2:-1].split(";")
                    self.y, self.x = (int(value or "1") - 1 for value in (positions + ["1"])[:2])
                elif part in ("\x1b[2J", "\x1b[?1049h", "\x1b[?1049l"):
                    self.rows = [[" "] * len(line) for line in self.rows]
                    self.x = self.y = 0
            elif part == "\r":
                self.x = 0
            elif part == "\n":
                self.y += 1
            elif part and not CONTROL.fullmatch(part):
                for char in part:
                    width = 2 if unicodedata.east_asian_width(char) in ("W", "F") else 1
                    if 0 <= self.y < len(self.rows) and 0 <= self.x < len(self.rows[self.y]):
                        self.rows[self.y][self.x] = char
                        if width == 2 and self.x + 1 < len(self.rows[self.y]):
                            self.rows[self.y][self.x + 1] = ""
                    self.x += width

    def text(self):
        return "\n".join("".join(line).rstrip() for line in self.rows).strip("\n")


class Terminal:
    def __init__(self, pid, master):
        self.pid, self.master = pid, master
        self.initial = termios.tcgetattr(master)
        self.output = bytearray()
        self.screen = Screen()
        self.rendered = 0
        self.status = None

    def read(self, timeout):
        if select.select([self.master], [], [], timeout)[0]:
            try:
                self.output.extend(os.read(self.master, 65536))
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
        # Apply complete synchronized frames so partial escape sequences and
        # UTF-8 bytes stay buffered until the rest of the frame arrives.
        end = self.output.rfind(b"\x1b[?2026l") + len(b"\x1b[?2026l")
        if end > self.rendered and end >= len(b"\x1b[?2026l"):
            self.screen.update(self.output[self.rendered:end])
            self.rendered = end

    def wait_for(self, marker, since=0):
        deadline = time.monotonic() + 4
        while True:
            if isinstance(marker, bytes):
                if marker in self.output[since:]:
                    return
            elif self.rendered > since and marker in self.screen.text():
                return
            if time.monotonic() >= deadline:
                screen = self.screen.text() or repr(self.output[-1200:])
                raise AssertionError(f"Missing {marker!r} in PTY screen:\n{screen}")
            self.read(0.05)

    def send(self, keys):
        offset = len(self.output)
        os.write(self.master, keys)
        return offset

    def resize(self, cols, rows):
        self.screen.resize(cols, rows)
        fcntl.ioctl(self.master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    def restored(self, exit_code=0):
        deadline = time.monotonic() + 4
        while self.status is None:
            pid, status = os.waitpid(self.pid, os.WNOHANG)
            if pid:
                self.status = status
                break
            assert time.monotonic() < deadline, "RoutePick did not exit"
            self.read(0.05)
        actual = os.waitstatus_to_exitcode(self.status)
        assert actual == exit_code, f"Expected exit {exit_code}, got {actual}"
        self.wait_for(ALT_OFF)
        self.wait_for(b"\x1b[?25h", self.output.rfind(ALT_ON))
        self.wait_for(b"\x1b[?2004l", self.output.rfind(ALT_ON))
        assert termios.tcgetattr(self.master) == self.initial, "PTY settings changed after exit"


@contextlib.contextmanager
def routepick(config, *args, size=(88, 24)):
    pid, master = pty.fork()
    if pid == 0:
        os.kill(os.getpid(), signal.SIGSTOP)  # Wait for the parent to size the PTY.
        env = {
            **os.environ,
            "ROUTEPICK_CONFIG": str(config),
            "XDG_CONFIG_HOME": str(config.parent),
            "BUN_OPTIONS": "--preload=./" + str((config.parent / "offline.ts").relative_to(ROOT)),
            "TERM": "xterm-256color",
            "PATH": f"{config.parent}{os.pathsep}{os.environ['PATH']}",
        }
        os.chdir(ROOT)
        os.execvpe("routepick", ["routepick", *args], env)
    _, state = os.waitpid(pid, os.WUNTRACED)
    assert os.WIFSTOPPED(state)
    terminal = Terminal(pid, master)
    try:
        terminal.resize(*size)
        os.kill(pid, signal.SIGCONT)
        yield terminal
    finally:
        if terminal.status is None:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
        os.close(master)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write-demo", action="store_true", help="Update docs/settings-tui-demo.txt from the PTY")
    args = parser.parse_args()
    frames = []

    def capture(label, terminal):
        frames.append(f"{label}\n{terminal.screen.text()}")

    scratch = ROOT / ".scratch"
    scratch.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="settings-pty-", dir=scratch) as directory:
        config = Path(directory) / "config.json"
        (config.parent / "routepick").symlink_to(ROOT / "src/cli.ts")
        (config.parent / "offline.ts").write_text("""
import { appendFileSync } from "node:fs";
const blocked = () => {
  appendFileSync(new URL("./blocked", import.meta.url), "Unexpected network or child process\\n");
  throw new Error("Network and subprocesses are disabled in the settings PTY test.");
};
const fetchLocal = globalThis.fetch;
globalThis.fetch = (input, ...options) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!url.startsWith("data:")) return blocked();
  return fetchLocal(input, ...options);
};
Bun.spawn = blocked;
Bun.spawnSync = blocked;
""")
        config.write_text(json.dumps(FIXTURE))
        with routepick(config) as terminal:
            terminal.wait_for(ALT_ON)
            for label in ("Settings", "› Check routes", "DE, NL", "Subscriptions", "Countries and locations", "HTTPS services",
                          "Connection mode", "127.0.0.1:1080", "Route tools", "Esc Exit"):
                terminal.wait_for(label)
            capture("Settings · 88 × 24", terminal)
            terminal.send(ESC)
            terminal.restored()
            assert b"DEMO_TOKEN" not in terminal.output
            assert terminal.output.count(ALT_ON) == 1
        assert json.loads(config.read_text()) == FIXTURE
        print("PASS  no-argument settings dashboard, current values, Esc, terminal restoration")

        for signum in (signal.SIGHUP, signal.SIGQUIT):
            with routepick(config) as terminal:
                terminal.wait_for("Route tools")
                os.kill(terminal.pid, signum)
                terminal.restored(exit_code=-signum)
                assert terminal.output.count(ALT_ON) == terminal.output.count(ALT_OFF) == 1
        assert json.loads(config.read_text()) == FIXTURE
        print("PASS  SIGHUP and SIGQUIT preserve signal exits and restore the terminal")

        with routepick(config.with_name("unused.json"), "configure", "--config", str(config)) as terminal:
            terminal.wait_for("Route tools")
            terminal.send(b"k" + ENTER)
            terminal.wait_for("Local SOCKS5 proxy")
            terminal.wait_for("Esc Back")
            terminal.wait_for("System tunnel")
            assert terminal.output.count(ALT_ON) == 1 and ALT_OFF not in terminal.output
            terminal.wait_for("› Local SOCKS5 proxy")
            capture("Connection mode · 88 × 24", terminal)
            terminal.wait_for("› Connection mode", terminal.send(ESC))
            assert json.loads(config.read_text()) == FIXTURE

            terminal.wait_for("Local SOCKS5 proxy", terminal.send(ENTER))
            terminal.send(DOWN)
            terminal.wait_for("Settings saved.", terminal.send(ENTER))
            assert json.loads(config.read_text())["mode"] == "tunnel"

            terminal.resize(36, 7)
            terminal.wait_for("Esc Exit")
            terminal.send(b"\x1b[F")
            terminal.wait_for("› Exit")
            capture("Settings after resize · 36 × 7", terminal)
            terminal.send(UP)
            terminal.wait_for("› Connection status")
            terminal.wait_for("RoutePick is not running", terminal.send(ENTER))
            terminal.wait_for("› Connection status", terminal.send(ESC))
            terminal.send(b"\x03")
            terminal.restored()
            assert terminal.output.count(ALT_ON) == terminal.output.count(ALT_OFF) == 1
        print("PASS  mode edit and save, selection retention, resize, status, Ctrl+C")

        saved = config.read_bytes()
        with routepick(config) as terminal:
            terminal.wait_for("Route tools")
            terminal.send(UP + UP + ENTER)
            terminal.wait_for("Demo check")
            terminal.wait_for("› Demo check")
            assert terminal.output.count(ALT_ON) == 1 and ALT_OFF not in terminal.output
            terminal.wait_for("Remove this service?", terminal.send(ENTER))
            terminal.wait_for("Service name", terminal.send(b"n"))
            terminal.wait_for("Service HTTPS URL", terminal.send(ENTER))
            terminal.wait_for("Expected HTTP status", terminal.send(ENTER))
            terminal.wait_for("<=599", terminal.send(b"\x15" + b"999" + ENTER))
            terminal.wait_for("Timeout (ms)", terminal.send(b"\x15" + b"204" + ENTER))
            terminal.wait_for("› HTTPS services", terminal.send(ESC))
            assert config.read_bytes() == saved

            terminal.wait_for("› Demo check", terminal.send(ENTER))
            terminal.wait_for("Remove this service?", terminal.send(ENTER))
            terminal.wait_for("Service name", terminal.send(ENTER))
            terminal.wait_for("Service HTTPS URL", terminal.send(ENTER))
            terminal.wait_for("Expected HTTP status", terminal.send(ENTER))
            terminal.wait_for("Timeout (ms)", terminal.send(b"\x15" + b"204" + ENTER))
            terminal.wait_for("Require text", terminal.send(ENTER))
            terminal.wait_for("Settings saved.", terminal.send(ENTER))
            assert json.loads(config.read_text())["services"][0]["status"] == 204
            assert config.stat().st_mode & 0o777 == 0o600
            terminal.send(ESC)
            terminal.restored()
            assert terminal.output.count(ALT_ON) == terminal.output.count(ALT_OFF) == 1
        print("PASS  service editor, validation, transactional Esc, private config write")

        saved = config.read_bytes()
        with routepick(config) as terminal:
            terminal.wait_for("Route tools")
            terminal.wait_for("Demo provider", terminal.send(HOME + ENTER))
            terminal.wait_for("Replace link", terminal.send(ENTER))
            terminal.wait_for("Replace subscription link", terminal.send(DOWN + ENTER))
            terminal.wait_for("HWID On", terminal.send(b"\x1bOQ"))
            terminal.wait_for("Link ready", terminal.send(
                b"\x1b[200~https://provider.invalid/sub/PASTED_TOKEN\x1b[201~"
            ))
            assert b"PASTED_TOKEN" not in terminal.output and b"DEMO_TOKEN" not in terminal.output
            capture("Masked subscription replacement · 88 × 24", terminal)
            terminal.wait_for("› Subscriptions", terminal.send(ESC))
            assert config.read_bytes() == saved
            os.kill(terminal.pid, signal.SIGTERM)
            terminal.restored(exit_code=1)
            assert terminal.output.count(ALT_ON) == terminal.output.count(ALT_OFF) == 1

        missing = Path(directory) / "missing.json"
        with routepick(missing) as terminal:
            terminal.wait_for("Add subscription")
            terminal.wait_for("Route tools", terminal.send(ESC))
            terminal.send(ESC)
            terminal.restored()
            assert terminal.output.count(ALT_ON) == terminal.output.count(ALT_OFF) == 1
        with routepick(missing) as terminal:
            terminal.wait_for("Add subscription")
            terminal.send(b"\x03")
            terminal.restored()
        assert not missing.exists()
        print("PASS  masked replacement and first-run import, Back, SIGTERM and Ctrl+C")

        offline = Path(directory) / "offline.json"
        existing_body = ("A" * 1001) + "\nComplete response"
        offline.write_text(json.dumps({
            "services": [{**FIXTURE["services"][0], "bodyIncludes": existing_body}],
            "filter": {"countries": ["DE", "NL"], "locations": [{"subscription": "Offline", "name": "Berlin"}]},
        }))
        with routepick(offline, size=(36, 7)) as terminal:
            terminal.wait_for("› Subscriptions")
            terminal.wait_for("› Countries and locations", terminal.send(DOWN))
            terminal.wait_for("› [x] DE", terminal.send(ENTER))
            terminal.wait_for("Esc Back")
            terminal.wait_for("› [ ] DE", terminal.send(b" "))
            terminal.wait_for("› [x] Berlin", terminal.send(ENTER))
            terminal.wait_for("Settings saved.", terminal.send(ENTER))
            assert json.loads(offline.read_text())["filter"] == {
                "countries": ["NL"], "locations": [{"subscription": "Offline", "name": "Berlin"}],
            }
            terminal.wait_for("› Check routes", terminal.send(DOWN * 3))
            terminal.wait_for("Configure at least one", terminal.send(ENTER))
            terminal.resize(88, 24)
            terminal.wait_for("Route tools")
            terminal.send(UP + UP)
            terminal.wait_for("› HTTPS services")
            for label in ("› Demo check", "Remove this service?", "Service name", "Service HTTPS URL",
                          "Expected HTTP status", "Timeout (ms)", "Require text", "Required response text",
                          "Settings saved."):
                terminal.wait_for(label, terminal.send(ENTER))
            assert json.loads(offline.read_text())["services"][0]["bodyIncludes"] == existing_body
            terminal.send(ESC)
            terminal.restored()
        print("PASS  compact filters, route-check readiness, and legacy service response text")

        multiline = Path(directory) / "multiline.json"
        multiline.write_text(json.dumps({
            **FIXTURE,
            "services": [{**FIXTURE["services"][0], "bodyIncludes": "alpha\nbeta"}],
        }))
        with routepick(multiline) as terminal:
            terminal.wait_for("Route tools")
            terminal.wait_for("› HTTPS services", terminal.send(UP + UP))
            for keys, expected in (
                (ENTER, "alpha\nbeta"),
                (DELETE + ENTER, "alpha\nbeta"),
                (b"\x15alpha beta" + ENTER, "alpha beta"),
            ):
                for label in ("› Demo check", "Remove this service?", "Service name", "Service HTTPS URL",
                              "Expected HTTP status", "Timeout (ms)", "Require text", "Required response text"):
                    terminal.wait_for(label, terminal.send(ENTER))
                terminal.wait_for("alpha beta")
                terminal.wait_for("Settings saved.", terminal.send(keys))
                actual = json.loads(multiline.read_text())["services"][0]["bodyIncludes"]
                assert actual == expected, f"Expected response text {expected!r}, got {actual!r}"
            terminal.send(ESC)
            terminal.restored()
        print("PASS  accepting multiline response text and explicitly replacing it with its display value")
        assert not (config.parent / "blocked").exists(), "PTY session attempted network or subprocess use"

    if args.write_demo:
        demo = "\n\n".join(["RoutePick settings TUI · captured from a Linux PTY with synthetic settings", *frames])
        assert all(secret not in demo for secret in ("https://", "DEMO_TOKEN", "PASTED_TOKEN"))
        (ROOT / "docs" / "settings-tui-demo.txt").write_text(demo + "\n")







if __name__ == "__main__":
    main()
