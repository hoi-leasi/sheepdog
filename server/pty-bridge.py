#!/usr/bin/env python3
"""Minimal PTY bridge for Sheepdog embedded terminals (works on Linux and macOS).

Usage:
  pty-bridge.py <cols> <rows> <cmd> [args...]

Protocol:
  - stdout: raw bytes from the PTY master
  - stdin:  newline-delimited JSON messages:
      {"t":"i","d":"<utf8 text / escape sequences>"}
      {"t":"r","c":<cols>,"r":<rows>}
"""
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time


def clamp(val, lo, hi, default):
    try:
        n = int(val)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, n))


def set_winsize(fd, rows, cols):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    except OSError:
        pass


def write_all(fd, data):
    view = memoryview(data)
    total = 0
    while total < len(view):
        try:
            n = os.write(fd, view[total:])
            if n <= 0:
                break
            total += n
        except BlockingIOError:
            select.select([], [fd], [], 0.2)
        except OSError as e:
            if e.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                select.select([], [fd], [], 0.2)
                continue
            return False
    return True


def main():
    if len(sys.argv) < 4:
        sys.stderr.write("Usage: pty-bridge.py <cols> <rows> <cmd> [args...]\n")
        sys.exit(2)

    cols = clamp(sys.argv[1], 20, 400, 100)
    rows = clamp(sys.argv[2], 4, 120, 28)
    cmd = sys.argv[3:]

    pid, master_fd = pty.fork()
    if pid == 0:
        os.environ["TERM"] = "xterm-256color"
        os.environ["COLORTERM"] = "truecolor"
        set_winsize(0, rows, cols)
        try:
            os.execvp(cmd[0], cmd)
        except OSError as e:
            sys.stderr.write(f"Failed to exec {cmd[0]}: {e}\n")
            os._exit(127)

    set_winsize(master_fd, rows, cols)
    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()
    os.set_blocking(master_fd, False)
    os.set_blocking(stdin_fd, False)

    stopping = False

    def handle_term(_signum, _frame):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, handle_term)
    signal.signal(signal.SIGINT, handle_term)

    in_buf = b""
    try:
        while not stopping:
            try:
                rlist, _, _ = select.select([master_fd, stdin_fd], [], [], 0.25)
            except InterruptedError:
                continue
            except OSError:
                break

            if master_fd in rlist:
                try:
                    chunk = os.read(master_fd, 65536)
                except BlockingIOError:
                    chunk = b""
                except OSError:
                    break
                if not chunk:
                    break
                if not write_all(stdout_fd, chunk):
                    break

            if stdin_fd in rlist:
                try:
                    data = os.read(stdin_fd, 65536)
                except BlockingIOError:
                    data = None
                except OSError:
                    break
                if data == b"":
                    break
                if data:
                    in_buf += data
                    while b"\n" in in_buf:
                        line, in_buf = in_buf.split(b"\n", 1)
                        if not line:
                            continue
                        try:
                            msg = json.loads(line.decode("utf-8", errors="replace"))
                        except Exception:
                            continue
                        kind = msg.get("t")
                        if kind == "i":
                            text = msg.get("d")
                            if isinstance(text, str) and text:
                                if not write_all(master_fd, text.encode("utf-8")):
                                    stopping = True
                                    break
                        elif kind == "r":
                            c = clamp(msg.get("c"), 20, 400, cols)
                            r = clamp(msg.get("r"), 4, 120, rows)
                            cols, rows = c, r
                            set_winsize(master_fd, rows, cols)
                            try:
                                os.kill(pid, signal.SIGWINCH)
                            except OSError:
                                pass

            # Check if child has exited
            try:
                done_pid, _ = os.waitpid(pid, os.WNOHANG)
                if done_pid == pid:
                    # Drain any remaining output from master_fd
                    while True:
                        try:
                            rem = os.read(master_fd, 65536)
                            if not rem:
                                break
                            write_all(stdout_fd, rem)
                        except OSError:
                            break
                    pid = 0
                    break
            except ChildProcessError:
                pid = 0
                break
    finally:
        try:
            os.close(master_fd)
        except OSError:
            pass
        if pid:
            try:
                os.kill(pid, signal.SIGHUP)
            except OSError:
                pass
            deadline = time.time() + 0.5
            while time.time() < deadline:
                try:
                    done_pid, _ = os.waitpid(pid, os.WNOHANG)
                    if done_pid == pid:
                        pid = 0
                        break
                except ChildProcessError:
                    pid = 0
                    break
                time.sleep(0.05)
            if pid:
                try:
                    os.kill(pid, signal.SIGTERM)
                except OSError:
                    pass
                try:
                    os.waitpid(pid, os.WNOHANG)
                except OSError:
                    pass


if __name__ == "__main__":
    main()
