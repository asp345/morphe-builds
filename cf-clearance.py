#!/usr/bin/env python3
"""Warm an APKMirror Cloudflare clearance cookie with stock Firefox."""

import json
import os
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
from pathlib import Path

CLEARANCE_COOKIE = "cf_clearance"
COOKIE_DB = "cookies.sqlite"
FIREFOX_HOSTS = (".apkmirror.com", "apkmirror.com", "www.apkmirror.com")
CHALLENGE_MARKERS = (
    "just a moment",
    "attention required",
    "checking your browser",
    "performing security verification",
    "verify you are human",
    "loading http://",
    "loading https://",
)
USER_JS = {
    "app.update.auto": False,
    "app.update.enabled": False,
    "browser.aboutwelcome.enabled": False,
    "browser.newtabpage.enabled": False,
    "browser.shell.checkDefaultBrowser": False,
    "browser.startup.homepage_override.mstone": "ignore",
    "browser.startup.page": 0,
    "browser.tabs.warnOnClose": False,
    "datareporting.policy.dataSubmissionEnabled": False,
    "dom.disable_beforeunload": False,
    "intl.locale.requested": "en-US",
    "network.captive-portal-service.enabled": False,
    "toolkit.telemetry.reportingpolicy.firstRun": False,
}


def terminate(proc, timeout=10):
    if proc is None or proc.poll() is not None:
        return
    try:
        os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
    except OSError:
        try:
            proc.terminate()
        except OSError:
            return
    try:
        proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except OSError:
            try:
                proc.kill()
            except OSError:
                return
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass


def start_xvfb():
    for number in range(99, 130):
        socket = Path(f"/tmp/.X11-unix/X{number}")
        if socket.exists():
            continue
        proc = subprocess.Popen(
            ["Xvfb", f":{number}", "-screen", "0", "1280x900x24", "-nolisten", "tcp"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if socket.exists():
                return proc, f":{number}"
            if proc.poll() is not None:
                break
            time.sleep(0.05)
        terminate(proc)
    raise RuntimeError("could not start Xvfb")


def write_profile(profile, user_agent):
    prefs = dict(USER_JS)
    prefs["general.useragent.override"] = user_agent
    lines = [f"user_pref({json.dumps(key)}, {json.dumps(value)});" for key, value in prefs.items()]
    (profile / "user.js").write_text("\n".join(lines) + "\n", encoding="utf-8")


def read_clearance(profile):
    source = profile / COOKIE_DB
    if not source.is_file():
        return None
    with tempfile.TemporaryDirectory(prefix="cf-cookies-") as directory:
        destination = Path(directory)
        for name in (COOKIE_DB, f"{COOKIE_DB}-wal", f"{COOKIE_DB}-shm"):
            candidate = profile / name
            if candidate.is_file():
                try:
                    shutil.copy2(candidate, destination / name)
                except OSError:
                    pass
        try:
            connection = sqlite3.connect(f"file:{destination / COOKIE_DB}?mode=ro", uri=True, timeout=2)
            try:
                rows = connection.execute(
                    "SELECT value, host FROM moz_cookies WHERE name = ?", (CLEARANCE_COOKIE,)
                ).fetchall()
            finally:
                connection.close()
        except sqlite3.Error:
            return None
    for value, host in rows:
        if value and host in FIREFOX_HOSTS:
            return value
    return None


def window_titles(display):
    env = {**os.environ, "DISPLAY": display}
    try:
        result = subprocess.run(
            ["xdotool", "search", "--onlyvisible", "--name", ".*", "getwindowname", "%@"],
            env=env,
            capture_output=True,
            text=True,
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if result.returncode != 0:
        return []
    return [line.strip() for line in result.stdout.splitlines() if line.strip()]


def title_state(titles):
    lowered = " | ".join(titles).lower()
    if any(marker in lowered for marker in CHALLENGE_MARKERS):
        return "challenge"
    if "apkmirror" in lowered:
        return "cleared"
    return "unknown"


def warm_clearance(firefox, url, user_agent, timeout):
    profile = Path(tempfile.mkdtemp(prefix="apkmirror-firefox-"))
    write_profile(profile, user_agent)
    xvfb_proc, display = start_xvfb()
    env = {key: value for key, value in os.environ.items() if key != "WAYLAND_DISPLAY"}
    env.update(
        {
            "DISPLAY": display,
            "LIBGL_ALWAYS_SOFTWARE": "1",
            "MOZ_CRASHREPORTER_DISABLE": "1",
            "MOZ_ENABLE_WAYLAND": "0",
        }
    )
    proc = None
    try:
        proc = subprocess.Popen(
            [firefox, "--no-remote", "--profile", str(profile), "--new-window", url],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        deadline = time.monotonic() + timeout
        state = "unknown"
        cookie = None
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                raise RuntimeError(f"Firefox exited with code {proc.returncode} before Cloudflare cleared")
            new_state = title_state(window_titles(display))
            if new_state != state:
                state = new_state
                print(f"page state: {state}", file=sys.stderr)
            cookie = read_clearance(profile)
            if cookie and state == "cleared":
                return cookie
            time.sleep(1)
        if cookie:
            raise RuntimeError(f"Cloudflare issued a clearance cookie but the page never cleared (last state: {state})")
        raise RuntimeError(f"Cloudflare did not clear the challenge within {timeout:g}s (last state: {state})")
    finally:
        terminate(proc)
        terminate(xvfb_proc)
        shutil.rmtree(profile, ignore_errors=True)


def main():
    if len(sys.argv) < 4:
        print("usage: cf-clearance.py <firefox> <url> <user-agent>", file=sys.stderr)
        return 2
    firefox, url, user_agent = sys.argv[1:4]
    timeout = float(os.getenv("CF_CLEARANCE_TIMEOUT", "180"))
    try:
        clearance = warm_clearance(firefox, url, user_agent, timeout)
    except Exception as error:
        print(error, file=sys.stderr)
        return 1
    print(clearance)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
