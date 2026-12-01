#!/usr/bin/env python3
import fcntl
import json
import os
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time

TIMEOUT_SECONDS = 25.0
SETTLE_BEFORE_REDRAW_SECONDS = 0.5
POST_REDRAW_WAIT_SECONDS = 1.0
SHUTDOWN_WAIT_SECONDS = 5.0
SCAN_OVERLAP = 256

FORBIDDEN_SURFACE_RGBS = {
    (40, 44, 52),
    (44, 48, 55),
    (46, 50, 57),
}


def set_winsize(fd: int, rows: int, cols: int) -> None:
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def dump_diagnostics(output: bytes, max_lines: int = 40) -> None:
    lines = output.decode("utf-8", errors="replace").splitlines()
    if not lines:
        return
    print("--- diagnostic tail ---", file=sys.stderr)
    for line in lines[-max_lines:]:
        print(line, file=sys.stderr)


def wait_for_exit(pid: int, timeout: float) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            done_pid, _ = os.waitpid(pid, os.WNOHANG)
            if done_pid == pid:
                return
        except ChildProcessError:
            return
        time.sleep(0.05)
    try:
        os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    try:
        os.waitpid(pid, 0)
    except ChildProcessError:
        pass


def main() -> int:
    plugin_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    opencode_bin = shutil.which("opencode")
    if not opencode_bin:
        print("ERROR: opencode binary not found in PATH", file=sys.stderr)
        return 1

    version = subprocess.check_output([opencode_bin, "--version"], text=True, timeout=10).strip()
    print(f"Testing plugin at {plugin_dir} with {version}")

    tmp_root = tempfile.mkdtemp(prefix="opencode-plugin-test-")
    try:
        cfg_dir = os.path.join(tmp_root, "config", "opencode")
        data_dir = os.path.join(tmp_root, "data")
        state_dir = os.path.join(tmp_root, "state")
        cache_dir = os.path.join(tmp_root, "cache")
        for d in (cfg_dir, data_dir, state_dir, cache_dir):
            os.makedirs(d, exist_ok=True)

        with open(os.path.join(cfg_dir, "cli.json"), "w", encoding="utf-8") as f:
            json.dump(
                {
                    "$schema": "https://opencode.ai/v2/cli.json",
                    "theme": {"name": "one-dark", "mode": "dark"},
                    "plugins": [f"file://{plugin_dir}"],
                },
                f,
            )

        env = os.environ.copy()
        env["XDG_CONFIG_HOME"] = os.path.join(tmp_root, "config")
        env["XDG_DATA_HOME"] = data_dir
        env["XDG_STATE_HOME"] = state_dir
        env["XDG_CACHE_HOME"] = cache_dir
        env.setdefault("TERM", "xterm-256color")
        env.setdefault("COLORTERM", "truecolor")

        pid, fd = pty.fork()
        if pid == 0:
            try:
                set_winsize(sys.stdin.fileno(), 40, 120)
                os.chdir(plugin_dir)
                os.execvpe(
                    opencode_bin,
                    [opencode_bin, "--standalone", "--print-logs", "--log-level", "debug"],
                    env,
                )
            except BaseException as exc:
                print(f"child exec failed: {exc}", file=sys.stderr, flush=True)
                os._exit(127)

        set_winsize(fd, 40, 120)

        output = bytearray()
        scan_pos = 0
        setup_seen_at: float | None = None
        post_setup_offset: int | None = None
        setup_match_end: int | None = None
        setup_failed = False
        deadline = time.monotonic() + TIMEOUT_SECONDS
        setup_ok_re = re.compile(
            rb"plugin operation completed.*stage=setup.*plugin=transparent-bg"
        )
        setup_fail_re = re.compile(
            rb"plugin operation failed.*plugin=transparent-bg"
        )

        try:
            while time.monotonic() < deadline:
                now = time.monotonic()
                if setup_seen_at is not None:
                    elapsed = now - setup_seen_at
                    if post_setup_offset is None and elapsed >= SETTLE_BEFORE_REDRAW_SECONDS:
                        post_setup_offset = len(output)
                        set_winsize(fd, 41, 120)
                        try:
                            os.kill(pid, signal.SIGWINCH)
                        except ProcessLookupError:
                            pass
                    if elapsed >= SETTLE_BEFORE_REDRAW_SECONDS + POST_REDRAW_WAIT_SECONDS:
                        break
                rlist, _, _ = select.select([fd], [], [], 0.2)
                if fd in rlist:
                    try:
                        data = os.read(fd, 8192)
                    except OSError:
                        break
                    if not data:
                        break
                    prev_len = len(output)
                    output.extend(data)
                    window_start = max(0, scan_pos - SCAN_OVERLAP)
                    window = bytes(output[window_start:])
                    if setup_fail_re.search(window):
                        setup_failed = True
                        break
                    if setup_seen_at is None:
                        m = setup_ok_re.search(window)
                        if m:
                            setup_seen_at = time.monotonic()
                            setup_match_end = window_start + m.end()
                    scan_pos = prev_len + len(data)
        finally:
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            drain_deadline = time.monotonic() + 3.0
            child_exited = False
            while time.monotonic() < drain_deadline:
                if not child_exited:
                    try:
                        done_pid, _ = os.waitpid(pid, os.WNOHANG)
                        if done_pid == pid:
                            child_exited = True
                    except ChildProcessError:
                        child_exited = True
                rlist, _, _ = select.select([fd], [], [], 0.1)
                if fd in rlist:
                    try:
                        data = os.read(fd, 8192)
                    except OSError:
                        break
                    if not data:
                        break
                    output.extend(data)
                elif child_exited:
                    break
            try:
                os.close(fd)
            except OSError:
                pass
            if not child_exited:
                wait_for_exit(pid, SHUTDOWN_WAIT_SECONDS)

        raw = bytes(output)

        if setup_failed:
            print("FAIL: transparent-bg plugin setup failed:", file=sys.stderr)
            for line in raw.decode("utf-8", errors="replace").splitlines():
                if "transparent-bg" in line or "error=" in line:
                    print(line, file=sys.stderr)
            return 1

        if setup_match_end is None:
            print("FAIL: transparent-bg plugin setup did not complete within timeout", file=sys.stderr)
            dump_diagnostics(raw)
            return 1

        after_setup = raw[post_setup_offset if post_setup_offset is not None else setup_match_end :]
        if not re.search(rb"\x1b\[[0-9;?]*[A-Za-z]", after_setup):
            print("FAIL: no CSI/SGR frame output observed after plugin setup", file=sys.stderr)
            dump_diagnostics(raw)
            return 1

        leaked_bgs = sorted(
            {
                (int(r), int(g), int(b))
                for r, g, b in re.findall(rb"(?<![0-9])48;2;(\d+);(\d+);(\d+)(?=[;m])", after_setup)
            }.intersection(FORBIDDEN_SURFACE_RGBS)
        )
        if leaked_bgs:
            print(f"FAIL: theme surface background RGBs leaked after setup: {leaked_bgs}", file=sys.stderr)
            return 1

        cleanup_ok = re.search(
            rb"plugin operation completed.*stage=cleanup.*plugin=transparent-bg",
            raw,
        )
        if not cleanup_ok:
            print("WARN: cleanup log not observed before process exit")

        print(f"PASS: transparent-bg loaded and cleared backgrounds on {version}")
        return 0
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
