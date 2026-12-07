#!/usr/bin/env python3
"""Runs a command in a real pseudo-terminal and drives it with expect/send steps.

Usage: pty_driver.py <steps.json>   (JSON: {"argv": [...], "cwd": "...", "env": {...},
        "timeout": 120, "steps": [{"expect": "regex", "send": "text"} | {"expect": "regex", "signal": "SIGTERM"}]})
Prints one JSON object: {"exit": code|null, "signal": name|null, "steps_done": n, "transcript": "..."}
"""
import json, os, pty, re, select, signal, sys, time

spec = json.load(open(sys.argv[1]))
env = dict(os.environ)
env.update(spec.get("env", {}))
env.setdefault("TERM", "xterm-256color")
pid, fd = pty.fork()
if pid == 0:
    os.chdir(spec.get("cwd", os.getcwd()))
    os.execvpe(spec["argv"][0], spec["argv"], env)

buf, pos, step = b"", 0, 0
steps = spec.get("steps", [])
deadline = time.time() + spec.get("timeout", 120)
status = None
while True:
    if time.time() > deadline:
        os.kill(pid, signal.SIGKILL)
        buf += b"\n[pty_driver: TIMEOUT]\n"
        break
    try:
        r, _, _ = select.select([fd], [], [], 0.2)
    except InterruptedError:
        r = []
    if r:
        try:
            data = os.read(fd, 65536)
        except OSError:
            data = b""
        if not data:
            pass
        buf += data
    if step < len(steps):
        s = steps[step]
        text = buf[pos:].decode("utf-8", "replace")
        m = re.search(s["expect"], text)
        if m:
            time.sleep(s.get("delay", 0.3))
            if "send" in s:
                os.write(fd, s["send"].encode("utf-8"))
            if "signal" in s:
                os.kill(pid, getattr(signal, s["signal"]))
            # continue right after the match (later prompts may already be in the buffer)
            pos += len(text[: m.end()].encode("utf-8"))
            step += 1
    done, st = os.waitpid(pid, os.WNOHANG)
    if done:
        status = st
        # drain
        try:
            while True:
                r, _, _ = select.select([fd], [], [], 0.2)
                if not r:
                    break
                data = os.read(fd, 65536)
                if not data:
                    break
                buf += data
        except OSError:
            pass
        break
if status is None:
    _, status = os.waitpid(pid, 0)
out = {
    "exit": os.WEXITSTATUS(status) if os.WIFEXITED(status) else None,
    "signal": signal.Signals(os.WTERMSIG(status)).name if os.WIFSIGNALED(status) else None,
    "steps_done": step,
    "pid": pid,
    "transcript": buf.decode("utf-8", "replace"),
}
print(json.dumps(out))
