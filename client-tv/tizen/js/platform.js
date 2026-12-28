/* Samsung Tizen platform layer (ES5 / Chromium 69 safe). Exposes the same surface as the webOS
 * shell's luna.js, so the shared shell runs unchanged. Every Samsung call is optional: a missing
 * or throwing API degrades to a safe default instead of blocking start-up. */
(function (global) {
  "use strict";

  var STORAGE_DEVICE_ID = "velvet.tizen.device_id";
  var STORAGE_AUDIO_OVERRIDE = "velvet.tizen.audio_override";
  var STORAGE_WAKE = "velvet.tizen.wake";
  var wakePort = null;

  // Samsung remote codes -> the codes the shared shell already handles.
  var KEYS = {
    10009: 461,   // Return -> Back
    10252: 179,   // MediaPlayPause
    10232: 424,   // MediaTrackPrevious
    10233: 425,   // MediaTrackNext
    65376: 13     // on-screen keyboard: Done
  };
  var KEYBOARD_CANCEL = 65385;
  // Arrows, OK and Return always arrive. These must be requested, or the TV keeps them.
  var REMOTE_KEYS = ["MediaPlay", "MediaPause", "MediaPlayPause", "MediaStop", "MediaFastForward",
    "MediaRewind", "MediaTrackPrevious", "MediaTrackNext", "Info",
    "0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];

  function attempt(fn, fallback) {
    try {
      var value = fn();
      return value === undefined || value === null ? fallback : value;
    } catch (_) {
      return fallback;
    }
  }

  function keyCode(ev) {
    if (ev.keyCode === KEYBOARD_CANCEL) {
      // Closing the keyboard must not also count as Back, which leaves the app on the setup screen.
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      return 0;
    }
    return KEYS[ev.keyCode] || ev.keyCode;
  }

  function registerKeys() {
    for (var i = 0; i < REMOTE_KEYS.length; i++) {
      // One key a model lacks must not lose the rest.
      (function (name) {
        attempt(function () { global.tizen.tvinputdevice.registerKey(name); });
      })(REMOTE_KEYS[i]);
    }
  }

  function stableDeviceId(model) {
    var id = attempt(function () { return localStorage.getItem(STORAGE_DEVICE_ID); }, "");
    if (id) return id;
    var slug = String(model).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "tv";
    id = "tizen-" + slug + "-" + Math.random().toString(36).slice(2, 8);
    attempt(function () { localStorage.setItem(STORAGE_DEVICE_ID, id); });
    return id;
  }

  function getAudioOverride() {
    return attempt(function () { return localStorage.getItem(STORAGE_AUDIO_OVERRIDE); }, "") || "auto";
  }

  function setAudioOverride(value) {
    attempt(function () { localStorage.setItem(STORAGE_AUDIO_OVERRIDE, value || "auto"); });
  }

  function getLocalIp() {
    return Promise.resolve(attempt(function () { return String(global.webapis.network.getIp()); }, ""));
  }

  function subscribeNetwork(onChange) {
    if (typeof onChange !== "function") return null;
    return attempt(function () {
      var gateway = global.webapis.network.NetworkState.GATEWAY_CONNECTED;
      return global.webapis.network.addNetworkStateChangeListener(function (state) {
        if (state !== gateway) return onChange({ online: false, ipAddress: "" });
        getLocalIp().then(function (ip) { onChange({ online: true, ipAddress: ip }); });
      });
    }, null);
  }

  function platformVersion() {
    return attempt(function () {
      return global.tizen.systeminfo.getCapability("http://tizen.org/feature/platform.version");
    }, "");
  }

  function probeHardware() {
    var info = attempt(function () { return global.webapis.productinfo; }, null) || {};
    var model = String(attempt(function () { return info.getRealModel(); }, "") ||
      attempt(function () { return info.getModel(); }, "") || "Samsung TV");
    var firmware = String(attempt(function () { return info.getFirmware(); }, "unknown"));
    var uhd = !!attempt(function () { return info.isUdPanelSupported(); }, false);
    var hdr = !!attempt(function () { return global.webapis.avinfo.isHdrTvSupport(); }, false);
    var probe = document.createElement("video");

    function can(mime) {
      return attempt(function () {
        return probe.canPlayType(mime) !== "" ||
          !!(global.MediaSource && global.MediaSource.isTypeSupported(mime));
      }, false);
    }

    // Every TV this app installs on (Tizen 5.5+) decodes these through AVPlay.
    var audioDecode = ["aac", "mp3", "ac3", "eac3"];
    if (can('audio/mp4; codecs="opus"') || can('audio/webm; codecs="opus"')) audioDecode.push("opus");
    if (can('audio/mp4; codecs="flac"') || can("audio/flac")) audioDecode.push("flac");
    // DTS and TrueHD are left out on purpose: Samsung dropped both in 2018.

    var override = getAudioOverride();
    // Tizen does not say whether sound leaves over eARC, optical or the speakers.
    // Assume speakers; the person can choose their soundbar in Settings.
    var auto = "stereo_pcm";
    var profile = {
      device_id: stableDeviceId(model),
      name: "Samsung " + model.replace(/^Samsung\s+/i, ""),
      model: model,
      max_width: uhd ? 3840 : 1920,
      max_height: uhd ? 2160 : 1080,
      supports_hevc: true,
      supports_av1: can('video/mp4; codecs="av01.0.12M.10"') || can('video/mp4; codecs="av01.0.12M.08"'),
      supports_dolby_vision: false, // no Samsung TV has it
      supports_dv_fel: false,
      supports_hdr10: hdr,
      audio_output: override !== "auto" ? override : auto,
      max_bitrate_mbps: uhd ? 65 : 40,
      has_hi10p_hw: false,
      supports_ordered_chapters: false,
      device_class: "tv",
      audio_decode: audioDecode,
      hdr_display: hdr,
      containers: ["mkv", "mp4", "hls_fmp4"]
    };
    return getLocalIp().then(function (ip) {
      return {
        profile: profile,
        meta: {
          model: model,
          firmware: firmware,
          sdkVersion: String(platformVersion()),
          boardType: "",
          rawSoundOutput: "unknown",
          resolvedAudioOutput: auto,
          audioOverride: override,
          ipAddress: ip,
          panelType: "unknown",
          screen: profile.max_width + "x" + profile.max_height
        }
      };
    });
  }

  // Return at the top level leaves the app, as Samsung's guidelines ask.
  function platformBack() {
    attempt(function () { global.tizen.application.getCurrentApplication().exit(); });
  }

  function keepScreenOn(enabled) {
    attempt(function () {
      var common = global.webapis.appcommon;
      common.setScreenSaver(enabled ? common.AppCommonScreenSaverState.SCREEN_SAVER_OFF
        : common.AppCommonScreenSaverState.SCREEN_SAVER_ON);
    });
  }

  // ---------------- Waking the server ----------------
  function ipv4Of(url) {
    var m = /^https?:\/\/(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:\/|$)/i.exec(String(url || ""));
    return m ? m[1] : "";
  }

  function askWakeService(fields) {
    attempt(function () {
      var data = Object.keys(fields).map(function (key) {
        return new global.tizen.ApplicationControlData(key, [fields[key]]);
      });
      var id = global.tizen.application.getCurrentApplication().appInfo.packageId + ".Wake";
      global.tizen.application.launchAppControl(
        new global.tizen.ApplicationControl("http://tizen.org/appcontrol/operation/pick", null, null, null, data),
        id, function () {}, function () {});
    });
  }

  function savedWake() {
    return attempt(function () { return JSON.parse(localStorage.getItem(STORAGE_WAKE)); }, null) || {};
  }

  // After a connection the server's address is in the TV's own network table. Remember it.
  function learnServer(url) {
    var ip = ipv4Of(url);
    if (!ip) return;
    if (!wakePort) {
      wakePort = attempt(function () {
        var port = global.tizen.messageport.requestLocalMessagePort("REELROOM_WAKE");
        port.addMessagePortListener(function (items) {
          var got = {};
          for (var i = 0; i < items.length; i++) got[items[i].key] = items[i].value;
          if (got.ip && got.mac) {
            attempt(function () { localStorage.setItem(STORAGE_WAKE, JSON.stringify({ ip: got.ip, mac: got.mac })); });
          }
        });
        return port;
      }, null);
    }
    askWakeService({ action: "learn", ip: ip });
  }

  // True when a wake packet is on its way, so the shell knows waiting may help.
  function wakeServer(url) {
    var saved = savedWake();
    if (!saved.mac || saved.ip !== ipv4Of(url)) return false;
    askWakeService({ action: "wake", mac: saved.mac });
    return true;
  }

  registerKeys();

  var exported = {
    probeHardware: probeHardware,
    getLocalIp: getLocalIp,
    subscribeNetwork: subscribeNetwork,
    getAudioOverride: getAudioOverride,
    setAudioOverride: setAudioOverride,
    platformBack: platformBack,
    keepScreenOn: keepScreenOn,
    keyCode: keyCode,
    bootFlags: 4,
    learnServer: learnServer,
    wakeServer: wakeServer,
    createVideo: function (container) { return new global.VelvetAvPlayVideo(container); }
  };
  if (typeof module !== "undefined" && module.exports) module.exports = exported;
  else global.VelvetLuna = exported;
})(typeof globalThis !== "undefined" ? globalThis : this);
