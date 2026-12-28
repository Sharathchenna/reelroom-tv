#!/usr/bin/env node
// Runs the staged Samsung package (dist/app) in Chromium against a real Brain, with the strict
// fake AVPlay in place of the TV's player. The Brain needs a library holding one film.
//
//   BRAIN_URL=http://127.0.0.1:7420 PLAYWRIGHT_PATH=/path/to/playwright-core \
//     CHROMIUM_PATH=/path/to/chrome node client-tv/tizen/tests/e2e.mjs [film title]
//
// The page is served over http, so this covers the shell and API, not the TV's file:// origin
// (the Brain's own test does that), its decoders, its remote or its keyboard.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(here, "../dist/app");
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || "playwright");
const brain = process.env.BRAIN_URL || "http://127.0.0.1:7420";
const title = process.argv[2] || "Night Harbor";
const shots = process.env.SCREENSHOTS;
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".png": "image/png", ".woff2": "font/woff2", ".wav": "audio/wav" };

// A Brain without catalog plugins only lists what was started, so start the film there.
const RESUME = 60, LENGTH = 240;
const found = (await (await fetch(brain + "/api/v1/search?q=" + encodeURIComponent(title))).json())[0];
assert.ok(found, "the Brain does not know this film: " + title);
const seeded = await fetch(brain + "/api/v1/progress", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    media_id: found.id, kind: "movie", title: found.title, season: null, episode: null, position_secs: RESUME,
    duration_secs: LENGTH, percent: 100 * RESUME / LENGTH, watched: false, last_played: new Date().toISOString(),
  }),
});
assert.ok(seeded.ok, "could not seed progress: " + await seeded.text());

const server = http.createServer((req, res) => {
  const file = path.join(app, path.normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)));
  if (!file.startsWith(app) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return res.writeHead(404).end();
  res.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});
await new Promise(done => server.listen(0, "127.0.0.1", done));
const base = `http://127.0.0.1:${server.address().port}/index.html`;

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
const problems = [];
page.on("pageerror", err => problems.push(String(err)));
page.on("console", msg => { if (msg.type() === "error") problems.push(msg.text() + " " + (msg.location().url || "")); });
if (process.env.DEBUG) page.on("response", r => { if (r.url().startsWith(brain)) { console.log(r.status(), r.request().method(), r.url().slice(brain.length)); } });
await page.addInitScript({ path: path.join(here, "fake-avplay.js") });
await page.addInitScript(() => {
  window.__avplay = new window.FakeAvPlay({
    durationMs: 240000,
    tracks: [
      { index: 0, type: "VIDEO", extra_info: '{"Width":"1280","Height":"534"}' },
      { index: 1, type: "AUDIO", extra_info: '{"language":"jpn"}' },
      { index: 2, type: "AUDIO", extra_info: '{"language":"eng"}' },
    ],
  });
  window.__exited = 0;
  window.webapis = {
    avplay: window.__avplay, avinfo: { isHdrTvSupport: () => true },
    productinfo: { getRealModel: () => "QE55TEST", getFirmware: () => "1", isUdPanelSupported: () => true },
  };
  window.tizen = {
    tvinputdevice: { registerKey() {} }, systeminfo: { getCapability: () => "7.0" },
    application: { getCurrentApplication: () => ({ exit: () => { window.__exited += 1; } }) },
  };
});

let registered = null;
page.on("response", r => {
  if (r.request().method() === "POST" && r.url().endsWith("/devices/register")) {
    registered = { status: r.status(), name: r.request().postDataJSON().name };
  }
});

const shot = async name => { if (shots) await page.screenshot({ path: path.join(shots, name + ".png") }); };
const press = (keyCode, hold = 0) => page.evaluate(async ([code, ms]) => {
  const send = type => {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "keyCode", { value: code });
    (document.activeElement || document.body).dispatchEvent(ev);
  };
  send("keydown");
  await new Promise(r => setTimeout(r, ms || 40));
  send("keyup");
}, [keyCode, hold]);
const av = field => page.evaluate(f => window.__avplay[f], field);
const until = (fn, arg, what) => page.waitForFunction(fn, arg, { timeout: 15000 })
  .catch(() => { throw new Error("timed out: " + what); });
const LEFT = 37, UP = 38, RIGHT = 39, DOWN = 40, OK = 13, RETURN = 10009, PLAY_PAUSE = 10252, STOP = 413;

let failed = null;
try {
  await page.goto(base);
  await until(() => !document.querySelector("#setup-overlay").hidden, null, "setup sheet");
  await page.fill("#setup-url", "");
  await page.focus("#setup-url");
  await shot("1-setup");
  assert.equal(await page.locator(".modal-eyebrow", { hasText: "REELROOM" }).count(), 1);
  // Closing the on-screen keyboard must not leave the app; Done must connect.
  await press(65385);
  assert.equal(await page.evaluate(() => window.__exited), 0, "closing the keyboard left the app");
  await page.fill("#setup-url", brain);
  await page.focus("#setup-url");
  await press(65376);
  await until(() => document.querySelector("#setup-overlay").hidden, null, "connect");
  await until(t => document.querySelector("#hero-title").textContent.includes(t) ||
    document.body.innerText.includes(t), title, "library film on Home");
  await page.waitForTimeout(800);
  await shot("2-home");

  assert.deepEqual(registered, { status: 200, name: "Samsung QE55TEST" }, "the Brain did not register the TV");

  // Walk the wall until the film is in focus, then open Details with a long OK and play it.
  const focused = () => page.evaluate(() => document.querySelector("#hero-title").textContent);
  for (const key of [DOWN, DOWN, DOWN, RIGHT, RIGHT]) {
    if ((await focused()).includes(title)) break;
    await press(key);
    await page.waitForTimeout(200);
  }
  assert.ok((await focused()).includes(title), "film never took focus: " + await focused());
  await press(OK, 700);
  await page.waitForTimeout(700);
  await shot("3-detail");
  await press(OK);
  await until(() => window.__avplay.state === "PLAYING", null, "AVPlay playing");
  assert.ok((await av("url")).startsWith("http"), "stream URL");
  if (process.env.DEBUG) console.log("seek", await av("lastSeek"), "now", await page.evaluate(() => window.__avplay.getCurrentTime()), await page.evaluate(() => window.__avplay.log.join(" ")));
  assert.ok(await av("lastSeek") >= RESUME * 1000 - 5000, "did not resume: " + await av("lastSeek"));
  const res = await fetch(await av("url"), { headers: { Range: "bytes=0-3" } });
  assert.equal(Buffer.from(await res.arrayBuffer()).toString("hex"), "1a45dfa3", "stream is not the MKV");
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor), "rgba(0, 0, 0, 0)");
  assert.equal(await page.evaluate(() => document.querySelector(".avplay-object").hidden), false);

  await until(() => window.__avplay.audio.index === 2, null, "English audio chosen over the Japanese default");
  // OK pauses and opens the player bar. Turn subtitles on from there.
  await press(OK);
  await until(() => window.__avplay.state === "PAUSED", null, "OK pauses");
  await press(DOWN);
  await press(RIGHT);
  await page.waitForTimeout(400);
  await press(OK);
  await page.waitForTimeout(600);
  await shot("4-subtitles");
  await press(DOWN);
  await press(OK);
  await until(() => /Hello from the harbor/.test(document.querySelector("#captions-layer").textContent), null, "subtitles");
  await press(RETURN);
  await press(PLAY_PAUSE);
  await until(() => window.__avplay.state === "PLAYING", null, "resume");
  await page.waitForTimeout(500);
  await shot("5-playing");
  await press(PLAY_PAUSE);
  await until(() => window.__avplay.state === "PAUSED", null, "pause");
  await press(PLAY_PAUSE);
  await until(() => window.__avplay.state === "PLAYING", null, "play");

  // A phone remote seek goes through the same path.
  const id = await page.evaluate(() => localStorage.getItem("velvet.tizen.device_id"));
  await page.evaluate(() => { window.__avplay.lastSeek = null; });
  await press(417);
  await until(() => window.__avplay.lastSeek > 0, null, "fast-forward seek");
  await page.waitForTimeout(6000);
  await press(STOP);
  await until(() => window.__avplay.state === "NONE", null, "stop closes AVPlay");
  await until(() => !document.documentElement.classList.contains("avplay-on"), null, "page opaque again");
  await page.waitForTimeout(800);
  await shot("6-after");

  assert.ok(id.startsWith("tizen-qe55test-"));
  for (let i = 0; i < 12 && !(await page.evaluate(() => window.__exited)); i++) {
    await press(RETURN);
    await page.waitForTimeout(250);
  }
  assert.ok(await page.evaluate(() => window.__exited), "Return never leaves the app");

  // Second start goes straight in with the saved address.
  await page.reload();
  await page.waitForTimeout(2500);
  assert.equal(await page.evaluate(() => document.querySelector("#setup-overlay").hidden), true, "asked for setup twice");
} catch (err) {
  failed = err;
  await shot("failed");
}
await browser.close();
server.close();
const real = problems.filter(p => !/webapis\.js|MIME type/.test(p));
console.log(real.length ? "page problems:\n  " + [...new Set(real)].join("\n  ") : "no page errors");
if (failed) { console.error("FAILED: " + (failed.stack || failed)); process.exit(1); }
console.log("PASS");
