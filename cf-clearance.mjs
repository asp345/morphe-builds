import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [firefox, url] = process.argv.slice(2);
if (!firefox || !url) {
  console.error("usage: cf-clearance.mjs <firefox> <url>");
  process.exit(2);
}

const WINDOW = { width: 1280, height: 900 };
const CHALLENGE_MARKERS = [
  "just a moment",
  "attention required",
  "checking your browser",
  "performing security verification",
  "verify you are human",
  "checking if the site connection is secure",
  "enable javascript and cookies",
  "loading http://",
  "loading https://",
];
const USER_JS = {
  "app.update.auto": false,
  "app.update.enabled": false,
  "browser.aboutwelcome.enabled": false,
  "browser.newtabpage.enabled": false,
  "browser.shell.checkDefaultBrowser": false,
  "browser.startup.homepage_override.mstone": "ignore",
  "browser.startup.page": 0,
  "browser.tabs.warnOnClose": false,
  "datareporting.policy.dataSubmissionEnabled": false,
  "dom.disable_beforeunload": false,
  "intl.locale.requested": "en-US",
  "network.captive-portal-service.enabled": false,
  "toolkit.telemetry.reportingpolicy.firstRun": false,
};

async function startXvfb() {
  for (let n = 99; n < 130; n++) {
    if (existsSync(`/tmp/.X11-unix/X${n}`)) continue;
    const proc = spawn("Xvfb", [`:${n}`, "-screen", "0", `${WINDOW.width}x${WINDOW.height}x24`, "-nolisten", "tcp"], {
      stdio: "ignore",
      detached: true,
    });
    let exited = false;
    proc.once("exit", () => (exited = true));
    for (let i = 0; i < 100 && !exited; i++) {
      if (existsSync(`/tmp/.X11-unix/X${n}`)) return { proc, display: `:${n}` };
      await sleep(50);
    }
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {}
  }
  throw new Error("could not start Xvfb");
}

async function terminate(proc, timeout = 10000) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((resolve) => proc.once("exit", resolve));
  try {
    process.kill(-proc.pid, "SIGTERM");
  } catch {
    try {
      proc.kill("SIGTERM");
    } catch {
      return;
    }
  }
  if ((await Promise.race([exited.then(() => "exit"), sleep(timeout).then(() => "timeout")])) === "timeout") {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      try {
        proc.kill("SIGKILL");
      } catch {}
    }
    await Promise.race([exited, sleep(5000)]);
  }
}

function run(command, args, env, maxBuffer = 1024 * 1024) {
  return spawnSync(command, args, { env, encoding: "utf8", maxBuffer });
}

function windowTitles(env) {
  const ids = run("xdotool", ["search", "--onlyvisible", "--name", ".*"], env);
  if (ids.status !== 0) return [];
  const titles = [];
  for (const id of ids.stdout.split(/\s+/).filter(Boolean)) {
    const result = run("xdotool", ["getwindowname", id], env);
    if (result.status === 0 && result.stdout.trim()) titles.push(result.stdout.trim());
  }
  return titles;
}

function pageState(titles) {
  const lowered = titles.join(" | ").toLowerCase();
  if (CHALLENGE_MARKERS.some((marker) => lowered.includes(marker))) return "challenge";
  if (lowered.includes("apkmirror")) return "cleared";
  return "unknown";
}

function readClearance(profile) {
  const source = join(profile, "cookies.sqlite");
  if (!existsSync(source)) return null;
  const directory = mkdtempSync(join(tmpdir(), "cf-cookies-"));
  try {
    for (const name of ["cookies.sqlite", "cookies.sqlite-wal", "cookies.sqlite-shm"]) {
      const candidate = join(profile, name);
      if (existsSync(candidate)) copyFileSync(candidate, join(directory, name));
    }
    const script = [
      "import sqlite3, sys",
      'con = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True, timeout=2)',
      'rows = con.execute("SELECT value, host FROM moz_cookies WHERE name = ?", ("cf_clearance",)).fetchall()',
      'hosts = {".apkmirror.com", "apkmirror.com", "www.apkmirror.com"}',
      "for value, host in rows:",
      "    if value and host in hosts:",
      "        print(value)",
      "        break",
    ].join("\n");
    const result = run("python3", ["-I", "-c", script, join(directory, "cookies.sqlite")], process.env);
    if (result.status !== 0) return null;
    const value = result.stdout.trim();
    return value || null;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function findCheckbox(data) {
  if (data.length < 100) return null;
  const headerSize = data.readUInt32BE(0);
  const version = data.readUInt32BE(4);
  if (version !== 7) return null;
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  const bitsPerPixel = data.readUInt32BE(44);
  const bytesPerLine = data.readUInt32BE(48);
  const ncolors = data.readUInt32BE(76);
  if (bitsPerPixel !== 24 && bitsPerPixel !== 32) return null;
  const stride = Math.round(bytesPerLine / width);
  if (stride < 3 || stride > 4) return null;
  const offset = headerSize + ncolors * 12;
  const pixels = width * height;
  const brightness = new Uint8Array(pixels);
  const histogram = new Uint32Array(256);
  for (let y = 0; y < height; y++) {
    const row = offset + y * bytesPerLine;
    for (let x = 0; x < width; x++) {
      const i = row + x * stride;
      if (i + 2 >= data.length) continue;
      const value = Math.max(data[i], data[i + 1], data[i + 2]);
      brightness[y * width + x] = value;
      histogram[value]++;
    }
  }
  let background = 0;
  for (let i = 1; i < 256; i++) if (histogram[i] > histogram[background]) background = i;
  const foreground = new Uint8Array(pixels);
  const threshold = background > 128 ? Math.max(0, background - 60) : Math.min(255, background + 60);
  for (let i = 0; i < pixels; i++) {
    if (background > 128 ? brightness[i] < threshold : brightness[i] > threshold) foreground[i] = 1;
  }
  const radius = 2;
  const dilated = new Uint8Array(pixels);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!foreground[y * width + x]) continue;
      for (let dy = -radius; dy <= radius; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -radius; dx <= radius; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          dilated[ny * width + nx] = 1;
        }
      }
    }
  }
  const seen = new Uint8Array(pixels);
  const queue = new Int32Array(pixels);
  let best = null;
  for (let start = 0; start < pixels; start++) {
    if (!dilated[start] || seen[start]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    seen[start] = 1;
    let minX = width;
    let maxX = -1;
    let minY = height;
    let maxY = -1;
    let originalCount = 0;
    while (head < tail) {
      const index = queue[head++];
      const x = index % width;
      const y = (index - x) / width;
      if (foreground[index]) {
        originalCount++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const next = ny * width + nx;
        if (dilated[next] && !seen[next]) {
          seen[next] = 1;
          queue[tail++] = next;
        }
      }
    }
    if (maxX < 0) continue;
    const boxWidth = maxX - minX + 1;
    const boxHeight = maxY - minY + 1;
    if (boxWidth < 12 || boxWidth > 45 || boxHeight < 12 || boxHeight > 45) continue;
    if (boxWidth / boxHeight < 0.5 || boxWidth / boxHeight > 2) continue;
    if (boxWidth * boxHeight < 300) continue;
    if (originalCount > 1000) continue;
    const corners = [
      [minX + 1, minY + 1],
      [maxX - 1, minY + 1],
      [minX + 1, maxY - 1],
      [maxX - 1, maxY - 1],
    ];
    const cornerCount = corners.filter(([x, y]) => dilated[y * width + x]).length;
    if (cornerCount < 3) continue;
    const mids = [
      [minX + Math.floor(boxWidth / 2), minY],
      [minX + Math.floor(boxWidth / 2), maxY],
      [minX, minY + Math.floor(boxHeight / 2)],
      [maxX, minY + Math.floor(boxHeight / 2)],
    ];
    const midCount = mids.filter(([x, y]) => dilated[y * width + x]).length;
    if (midCount < 3) continue;
    let foregroundInner = 0;
    let innerCount = 0;
    for (let y = minY + 4; y <= maxY - 4; y++) {
      for (let x = minX + 4; x <= maxX - 4; x++) {
        innerCount++;
        if (foreground[y * width + x]) foregroundInner++;
      }
    }
    if (innerCount && foregroundInner > 0) continue;
    if (!best || originalCount > best.count) {
      best = { x: Math.round((minX + maxX) / 2), y: Math.round((minY + maxY) / 2), count: originalCount };
    }
  }
  return best;
}

async function clickPoint(env, x, y) {
  const ids = run("xdotool", ["search", "--onlyvisible", "--name", "Just a moment"], env);
  const windowId = (ids.stdout || "").split(/\s+/).find(Boolean);
  if (windowId) run("xdotool", ["windowfocus", "--sync", windowId], env);
  await sleep(100);
  const startX = Math.max(0, x - 80);
  const startY = Math.max(0, y - 25);
  const steps = 8;
  for (let i = 0; i <= steps; i++) {
    const fraction = i / steps;
    const px = Math.round(startX + (x - startX) * fraction);
    const py = Math.round(startY + (y - startY) * fraction);
    run("xdotool", ["mousemove", "--sync", String(px), String(py)], env);
    await sleep(20);
  }
  await sleep(100);
  run("xdotool", ["mousedown", "1"], env);
  await sleep(120);
  run("xdotool", ["mouseup", "1"], env);
}

const profile = mkdtempSync(join(tmpdir(), "cf-"));
const lines = Object.entries(USER_JS).map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});`);
writeFileSync(join(profile, "user.js"), `${lines.join("\n")}\n`);
const shotPath = join(profile, "screen.xwd");

const xvfb = await startXvfb();
const env = { ...process.env, DISPLAY: xvfb.display };
delete env.WAYLAND_DISPLAY;
Object.assign(env, { LIBGL_ALWAYS_SOFTWARE: "1", MOZ_CRASHREPORTER_DISABLE: "1", MOZ_ENABLE_WAYLAND: "0" });
const launch = () =>
  spawn(firefox, ["--no-remote", "--profile", profile, "--new-window", url], {
    stdio: "ignore",
    env,
    detached: true,
  });
let proc = launch();

let result;
try {
  const deadline = Date.now() + 180000;
  let clicks = 0;
  let lastClick = 0;
  let lastState = "";
  let cookieSeen = false;
  let cookieAt = 0;
  let reloads = 0;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`Firefox exited with code ${proc.exitCode}`);
    const titles = windowTitles(env);
    const state = pageState(titles);
    if (state !== lastState) {
      lastState = state;
      console.error(`page state: ${state} titles=${JSON.stringify(titles)}`);
    }
    const clearance = readClearance(profile);
    if (clearance && !cookieSeen) {
      cookieSeen = true;
      cookieAt = Date.now();
      console.error("clearance cookie issued");
    }
    if (state === "cleared" && clearance) {
      result = clearance;
      break;
    }
    if (state === "challenge" && clearance && Date.now() - cookieAt >= 3000 && reloads < 2) {
      reloads++;
      console.error(`reloading Firefox with the clearance cookie (${reloads}/2)`);
      await terminate(proc);
      proc = launch();
      lastState = "";
      cookieAt = Date.now();
      await sleep(2000);
      continue;
    }
    if (state === "challenge" && clicks < 4 && Date.now() - lastClick >= 8000) {
      const capture = run("xwd", ["-root", "-silent", "-display", xvfb.display, "-out", shotPath], env, 16 * 1024 * 1024);
      if (capture.status !== 0 || !existsSync(shotPath)) {
        console.error(`xwd failed: ${(capture.stderr || "").trim()}`);
      } else {
        const point = findCheckbox(readFileSync(shotPath));
        if (!point) {
          console.error("no Turnstile checkbox found in the screenshot");
          try {
            copyFileSync(shotPath, "temp/cf-debug.xwd");
          } catch {}
        } else {
          try {
            copyFileSync(shotPath, "temp/cf-before-click.xwd");
          } catch {}
          await clickPoint(env, point.x + 90, point.y);
          clicks++;
          lastClick = Date.now();
          const active = run("xdotool", ["getwindowfocus", "getwindowname"], env);
          const loc = run("xdotool", ["getmouselocation"], env);
          console.error(`clicked Turnstile checkbox (${clicks}/4) at ${point.x + 90},${point.y} active=${(active.stdout || "").trim()} pointer=${(loc.stdout || "").trim()}`);
          await sleep(1500);
          run("xwd", ["-root", "-silent", "-display", xvfb.display, "-out", "temp/cf-after-click.xwd"], env, 16 * 1024 * 1024);
          await sleep(500);
          continue;
        }
      }
    }
    await sleep(1000);
  }
  if (!result) {
    if (cookieSeen) throw new Error(`Cloudflare issued a clearance cookie but the page never cleared (last state: ${lastState})`);
    throw new Error(`Cloudflare did not clear the challenge within 180s (last state: ${lastState})`);
  }
  console.log(result);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await terminate(proc);
  await terminate(xvfb.proc);
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {}
}
