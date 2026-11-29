#!/usr/bin/env python3
"""A2 测试辅助：在真实 PTY 里运行 PocketBase 迁移命令。

PB 0.22 的 `migrate down` 使用交互式确认框：它要求 stdin 是 TTY，并且会发送
ANSI 光标位置查询（ESC[6n）等待终端回复；用管道喂 "y" 时命令会直接 cancel，
用 `script` 包一层会一直等光标回复。本脚本用 pty.fork 提供伪终端、回复光标查询，
并在出现 "(y/N)" 提示时输入 y，从而让回滚演练可以在自动化测试里非交互执行。

健壮性：select 超时后先用 waitpid(WNOHANG) 检查子进程是否已退出（避免在无输出
但已结束时死等），并有整体截止时间；超时则杀掉子进程并返回 124，让调用方显式失败
而不是永久挂住。

只用于 tests/scheduled-publish/ 的隔离实例，不参与部署，也不改生产数据。
退出码透传被包装命令的退出码（waitstatus_to_exitcode）。
"""

import os
import pty
import select
import signal
import sys
import time

DEADLINE_SECONDS = 90.0


def kill_child(pid: int) -> None:
    try:
        os.kill(pid, signal.SIGKILL)
    except OSError:
        pass
    try:
        os.waitpid(pid, 0)
    except OSError:
        pass


def main() -> int:
    cmd = sys.argv[1:]
    if not cmd:
        sys.stderr.write("usage: pty_run.py <command> [args...]\n")
        return 2

    pid, fd = pty.fork()
    if pid == 0:  # child
        os.execvp(cmd[0], cmd)

    started = time.monotonic()
    pending = b""
    answered = False
    while True:
        if time.monotonic() - started > DEADLINE_SECONDS:
            sys.stderr.write(
                "[pty_run] timeout after %.0fs, pending output: %r\n"
                % (DEADLINE_SECONDS, pending[-300:])
            )
            kill_child(pid)
            return 124

        try:
            ready, _, _ = select.select([fd], [], [], 5)
        except OSError:
            break
        if not ready:
            # 无输出时先确认子进程是否已退出，避免 pb 结束后仍死等。
            done, status = os.waitpid(pid, os.WNOHANG)
            if done == pid:
                return os.waitstatus_to_exitcode(status)
            continue

        try:
            chunk = os.read(fd, 4096)
        except OSError:
            break
        if not chunk:
            break
        sys.stdout.buffer.write(chunk)
        sys.stdout.buffer.flush()
        pending += chunk
        # 回复所有光标位置查询，直到确认框真正拿到输入。
        while b"\x1b[6n" in pending:
            os.write(fd, b"\x1b[1;1R")
            pending = pending.replace(b"\x1b[6n", b"", 1)
        if not answered and b"(y/N)" in pending:
            os.write(fd, b"y\n")
            answered = True

    try:
        _, status = os.waitpid(pid, 0)
    except ChildProcessError:
        return 0
    return os.waitstatus_to_exitcode(status)


if __name__ == "__main__":
    sys.exit(main())
