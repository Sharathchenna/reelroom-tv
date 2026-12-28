import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";
import { setTimeout as wait } from "node:timers/promises";

const require = createRequire(import.meta.url);
const FakeAvPlay = require("./fake-avplay.js");
const source = name => fs.readFileSync(new URL(name, import.meta.url), "utf8");
const TRACKS = [
  { index: 0, type: "VIDEO", extra_info: '{"Width":"3840","Height":"1600"}' },
  { index: 1, type: "AUDIO", extra_info: '{"language":"jpn"}' },
  { index: 2, type: "AUDIO", extra_info: '{"language":"eng"}' },
  { index: 3, type: "TEXT", extra_info: '{"track_lang":"eng"}' },
];
const MOVIE = { durationMs: 6_000_000, tracks: TRACKS };

function video(media = MOVIE) {
  const api = new FakeAvPlay(media);
  const handlers = {};
  const document = {
    hidden: false, documentElement: { classList: { toggle() {} } },
    addEventListener: (type, fn) => { handlers[type] = fn; },
  };
  const context = vm.createContext({ document, setTimeout, clearTimeout, setInterval, clearInterval, console, JSON });
  context.module = { exports: {} };
  vm.runInContext(source("../js/avplay-video.js"), context);
  const v = new context.module.exports.AvPlayVideo(null, api);
  const events = [];
  for (const type of ["loadedmetadata", "play", "playing", "pause", "waiting", "canplay", "seeked", "timeupdate", "ended", "error"]) {
    v.addEventListener(type, () => events.push(type));
  }
  const load = url => { v.src = url; v.load(); };
  const hide = hidden => { document.hidden = hidden; handlers.visibilitychange(); };
  return { v, api, events, load, hide, close: () => { v.removeAttribute("src"); v.load(); } };
}

test("play before prepare waits, resumes at the bookmark, then plays", async () => {
  const { v, api, events, load, close } = video();
  v.addEventListener("loadedmetadata", () => { v.currentTime = 750; });
  load("http://brain/movie.mkv");
  v.play();
  await wait(40);
  assert.equal(api.state, "PLAYING");
  assert.equal(api.lastSeek, 750_000);
  assert.ok(api.log.indexOf("seekTo") < api.log.indexOf("play"), "never shows the first frames before the bookmark");
  assert.ok(v.currentTime >= 750 && v.currentTime < 751);
  assert.equal(v.duration, 6000);
  assert.equal(api.silent, true);
  assert.deepEqual(events.slice(0, 2), ["play", "loadedmetadata"]);
  close();
  assert.equal(api.state, "NONE");
  assert.equal(v.paused, true);
});

test("held seeking collapses to the newest target and never overlaps", async () => {
  const { v, api, events, load, close } = video();
  load("http://brain/movie.mkv");
  v.play();
  await wait(20);
  for (const secs of [100, 200, 300, 400]) v.currentTime = secs;
  assert.equal(v.currentTime, 400);
  assert.equal(v.seeking, true);
  await wait(40);
  assert.equal(api.log.filter(m => m === "seekTo").length, 2);
  assert.equal(api.lastSeek, 400_000);
  assert.equal(events.filter(e => e === "seeked").length, 1);
  assert.equal(api.state, "PLAYING");
  close();
});

test("a refused seek keeps the old position and playback", async () => {
  const { v, api, load, close } = video({ ...MOVIE, seekFails: true });
  load("http://brain/movie.mkv");
  v.play();
  await wait(20);
  v.currentTime = 900;
  await wait(20);
  assert.ok(v.currentTime < 5);
  assert.equal(v.seeking, false);
  assert.equal(api.state, "PLAYING");
  close();
});

test("audio picked while paused is applied when playback resumes", async () => {
  const { v, api, load, close } = video();
  load("http://brain/movie.mkv");
  v.play();
  await wait(20);
  assert.deepEqual([...v.audioTracks].map(t => [t.language, t.enabled]), [["jpn", true], ["eng", false]]);
  v.pause();
  v.audioTracks[1].enabled = true;
  assert.equal(api.audio.index, 1);
  assert.deepEqual([...v.audioTracks].map(t => t.enabled), [false, true]);
  v.play();
  assert.equal(api.audio.index, 2);
  close();
});

test("tracks that only appear with the first frame still announce themselves", async () => {
  const { v, load, close } = video({ ...MOVIE, lateTracks: true });
  let added = 0;
  v.audioTracks.addEventListener("addtrack", () => { added += 1; });
  load("http://brain/movie.mkv");
  v.play();
  await wait(20);
  assert.equal(added, 1);
  assert.equal(v.audioTracks.length, 2);
  assert.equal(v.videoWidth, 3840);
  close();
});

test("fill crops instead of stretching, and falls back where the TV refuses", async () => {
  for (const [strictRect, expected] of [[false, [-336, 0, 2592, 1080]], [true, [0, 0, 1920, 1080]]]) {
    const { v, api, load, close } = video({ ...MOVIE, strictRect });
    load("http://brain/movie.mkv");
    v.play();
    await wait(20);
    assert.deepEqual(api.rect, [0, 0, 1920, 1080]);
    v.style.objectFit = "cover";
    assert.deepEqual(api.rect, expected);
    close();
  }
});

test("the end reports pause then ended once, and play starts again from the top", async () => {
  const { v, api, events, load, close } = video();
  load("http://brain/movie.mkv");
  v.play();
  await wait(20);
  events.length = 0;
  api.finish();
  api.finish();
  assert.deepEqual(events, ["timeupdate", "pause", "ended"]);
  assert.equal(v.currentTime, 6000);
  v.play();
  await wait(40);
  assert.equal(api.state, "PLAYING");
  assert.ok(v.currentTime < 1);
  close();
});

test("errors map to network or unsupported, and stale callbacks are ignored", async () => {
  for (const [fail, code] of [["PLAYER_ERROR_CONNECTION_FAILED", 2], ["PLAYER_ERROR_NOT_SUPPORTED_FORMAT", 4]]) {
    const { v, events, load, close } = video({ ...MOVIE, fail });
    load("http://brain/movie.mkv");
    v.play();
    await wait(20);
    assert.equal(v.error.code, code);
    assert.equal(events.filter(e => e === "error").length, 1);
    close();
  }
  const { v, api, events, load, close } = video();
  load("http://brain/one.mkv");
  const old = api.listener;
  load("http://brain/two.mkv");
  old.onerror("PLAYER_ERROR_CONNECTION_FAILED");
  old.onstreamcompleted();
  v.play();
  await wait(20);
  assert.equal(events.includes("error") || events.includes("ended"), false);
  assert.equal(api.url, "http://brain/two.mkv");
  assert.equal(api.state, "PLAYING");
  close();
});

test("leaving the app pauses, and returning keeps the place even if the decoder was lost", async () => {
  for (const restoreFails of [false, true]) {
    const { v, api, load, hide, close } = video({ ...MOVIE, restoreFails });
    load("http://brain/movie.mkv");
    v.play();
    await wait(20);
    v.currentTime = 1200;
    await wait(20);
    hide(true);
    assert.equal(v.paused, true);
    assert.equal(api.state, "NONE");
    hide(false);
    await wait(40);
    assert.ok(Math.abs(v.currentTime - 1200) < 1);
    assert.equal(v.paused, true);
    v.play();
    await wait(20);
    assert.equal(api.state, "PLAYING");
    close();
  }
});

test("the wake packet, address lookup and broadcasts are right, and junk is refused", () => {
  const { magicPacket, macFor, broadcasts } = require("../js/wake-service.js")._test;
  const packet = magicPacket("B4:2E:99:8F:91:C7");
  assert.equal(packet.toString("hex"), "ff".repeat(6) + "b42e998f91c7".repeat(16));
  for (const bad of ["", null, "00:00:00:00:00:00", "ff:ff:ff:ff:ff:ff", "b4:2e:99"]) assert.equal(magicPacket(bad), null);
  const table = "IP address       HW type     Flags       HW address            Mask     Device\n" +
    "192.168.29.12    0x1         0x0         00:00:00:00:00:00     *        wlan0\n" +
    "192.168.29.128   0x1         0x2         b4:2e:99:8f:91:c7     *        wlan0\n";
  assert.equal(macFor(table, "192.168.29.128"), "b4:2e:99:8f:91:c7");
  assert.equal(macFor(table, "192.168.29.12"), "", "incomplete entry");
  assert.equal(macFor(table, "192.168.29.1"), "", "no prefix match");
  assert.deepEqual(broadcasts({
    lo: [{ internal: true, family: "IPv4", address: "127.0.0.1", netmask: "255.0.0.0" }],
    wlan0: [{ family: "IPv4", address: "192.168.29.120", netmask: "255.255.255.0" }, { family: "IPv6", address: "fe80::1", netmask: "ffff::" }],
    eth0: [{ family: 4, address: "10.1.18.7", netmask: "255.255.240.0" }],
  }), ["255.255.255.255", "192.168.29.255", "10.1.31.255"]);
});

test("the app learns the server's address, then wakes only that server", () => {
  const launched = [];
  let deliver;
  const { api, store } = platform(undefined, [], {
    ApplicationControlData: function (key, value) { this.key = key; this.value = value; },
    ApplicationControl: function (op, uri, mime, category, data) { this.data = data; },
    application: {
      getCurrentApplication: () => ({ appInfo: { packageId: "ReelRoomTV" } }),
      launchAppControl: (control, id) => launched.push([id, Object.fromEntries(control.data.map(d => [d.key, d.value[0]]))]),
    },
    messageport: { requestLocalMessagePort: () => ({ addMessagePortListener: fn => { deliver = fn; } }) },
  });
  const url = "http://192.168.29.128:7420";
  assert.equal(api.wakeServer(url), false, "nothing learned yet");
  api.learnServer("http://velvet.local:7420");
  assert.equal(launched.length, 0);
  api.learnServer(url);
  deliver([{ key: "ip", value: "192.168.29.128" }, { key: "mac", value: "b4:2e:99:8f:91:c7" }]);
  assert.ok(store["velvet.tizen.wake"]);
  assert.equal(api.wakeServer("http://192.168.29.189:7420"), false, "another server");
  assert.equal(api.wakeServer(url), true);
  assert.deepEqual(launched, [
    ["ReelRoomTV.Wake", { action: "learn", ip: "192.168.29.128" }],
    ["ReelRoomTV.Wake", { action: "wake", mac: "b4:2e:99:8f:91:c7" }],
  ]);
});

function platform(webapis, keys = [], extraTizen = {}) {
  const store = {};
  const context = vm.createContext({
    webapis, module: { exports: {} }, setTimeout,
    tizen: {
      tvinputdevice: { registerKey(name) { if (name === "Info") throw new Error("unsupported"); keys.push(name); } },
      systeminfo: { getCapability: () => "7.0" },
      ...extraTizen,
    },
    localStorage: { getItem: k => store[k] ?? null, setItem: (k, val) => { store[k] = val; } },
    document: { createElement: () => ({ canPlayType: () => "" }), activeElement: { blur() { store.blurred = true; } } },
  });
  vm.runInContext(source("../js/platform.js"), context);
  return { api: context.module.exports, store };
}

test("the hardware profile is honest, and survives a TV with no Samsung APIs", async () => {
  const keys = [];
  const full = platform({
    productinfo: { getRealModel: () => "QE55S95B", getFirmware: () => "1.2", isUdPanelSupported: () => true },
    avinfo: { isHdrTvSupport: () => true }, network: { getIp: () => "192.168.1.9" },
  }, keys);
  const { profile, meta } = await full.api.probeHardware();
  assert.equal(profile.name, "Samsung QE55S95B");
  assert.deepEqual([profile.max_width, profile.supports_hdr10, profile.supports_dolby_vision], [3840, true, false]);
  assert.equal(profile.audio_decode.includes("dts"), false);
  assert.equal(meta.ipAddress, "192.168.1.9");
  assert.equal((await full.api.probeHardware()).profile.device_id, profile.device_id);
  assert.ok(keys.includes("MediaPlayPause") && keys.includes("9"), "one refused key must not lose the rest");
  const bare = await platform(undefined).api.probeHardware();
  assert.deepEqual([bare.profile.max_width, bare.profile.supports_hdr10], [1920, false]);
});

test("remote keys map to the shell's, and closing the keyboard is not Back", () => {
  const { api, store } = platform(undefined);
  assert.deepEqual([10009, 10252, 65376, 38].map(keyCode => api.keyCode({ keyCode })), [461, 179, 13, 38]);
  assert.equal(api.keyCode({ keyCode: 65385 }), 0);
  assert.equal(store.blurred, true);
});
