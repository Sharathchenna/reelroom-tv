/* Presents Samsung AVPlay as the part of HTMLVideoElement the shared player uses, so
 * client-tv/webos/js/player.js drives it unchanged (ES5 / Chromium 69 safe).
 *
 * AVPlay is one global, state-checked player (NONE, IDLE, READY, PLAYING, PAUSED) that throws
 * when called in the wrong state, takes one seek at a time and changes audio only while playing.
 * This class keeps the state the caller asked for and applies it when AVPlay can take it. */
(function (root) {
  "use strict";

  var TICK_MS = 200;
  var SEEK_TIMEOUT_MS = 15000;

  function AvPlayVideo(container, api) {
    this._api = api || (root.webapis && root.webapis.avplay);
    this._listeners = {};
    this._gen = 0;
    this._url = "";
    this._fit = "contain";
    this.style = this._makeStyle();
    this.audioTracks = this._makeTracks();
    this._object = null;
    if (container) {
      // The TV draws the picture on a plane below the page, seen through this element.
      this._object = document.createElement("object");
      this._object.type = "application/avplayer";
      this._object.className = "avplay-object";
      this._object.hidden = true;
      container.appendChild(this._object);
    }
    this._reset();
    var self = this;
    if (typeof document !== "undefined" && document.addEventListener) {
      document.addEventListener("visibilitychange", function () {
        if (document.hidden) self._suspend();
        else self._restore();
      });
    }
  }

  var P = AvPlayVideo.prototype;

  P._reset = function () {
    clearInterval(this._tick);
    clearTimeout(this._seekTimer);
    this._tick = 0;
    this._seekTimer = 0;
    this._ready = false;
    this._wantPlay = false;
    this._seekingTo = null;    // seek AVPlay is working on
    this._nextSeek = null;     // newest seek asked for meanwhile
    this._pendingAudio = null;
    this._suspended = false;
    this._started = false;     // play() has been accepted since prepare
    this._position = 0;
    this.paused = true;
    this.ended = false;
    this.error = null;
    this.duration = NaN;
    this.videoWidth = 0;
    this.videoHeight = 0;
    this.audioTracks._set([]);
  };

  // ---------------- EventTarget ----------------
  P.addEventListener = function (type, fn) {
    (this._listeners[type] = this._listeners[type] || []).push(fn);
  };
  P.removeEventListener = function (type, fn) {
    var list = this._listeners[type] || [];
    var at = list.indexOf(fn);
    if (at >= 0) list.splice(at, 1);
  };
  P._emit = function (type) {
    var list = (this._listeners[type] || []).slice();
    for (var i = 0; i < list.length; i++) {
      try { list[i].call(this, { type: type, target: this }); } catch (err) {
        setTimeout(function () { throw err; }, 0);
      }
    }
  };

  // ---------------- AVPlay access ----------------
  P._state = function () {
    try { return String(this._api.getState()); } catch (_) { return "NONE"; }
  };
  P._try = function (method) {
    try {
      this._api[method].apply(this._api, Array.prototype.slice.call(arguments, 1));
      return true;
    } catch (_) {
      return false;
    }
  };

  P._makeStyle = function () {
    var self = this;
    var style = {};
    Object.defineProperty(style, "objectFit", {
      get: function () { return self._fit; },
      set: function (value) {
        self._fit = value === "cover" ? "cover" : "contain";
        self._applyFit();
      }
    });
    return style;
  };

  // AVPlay can letterbox or stretch but not crop. To fill without distortion, letterbox the
  // picture into a rectangle bigger than the screen so the bars fall outside it.
  P._applyFit = function () {
    if (!this._ready && this._state() !== "IDLE") return;
    var x = 0, y = 0, w = 1920, h = 1080;
    if (this._fit === "cover" && this.videoWidth > 0 && this.videoHeight > 0) {
      var aspect = this.videoWidth / this.videoHeight;
      if (aspect > 16 / 9) w = Math.round(1080 * aspect);
      else h = Math.round(1920 / aspect);
      x = Math.round((1920 - w) / 2);
      y = Math.round((1080 - h) / 2);
    }
    this._try("setDisplayMethod", "PLAYER_DISPLAY_MODE_LETTER_BOX");
    // A model that refuses off-screen rectangles keeps the whole picture instead.
    if (!this._try("setDisplayRect", x, y, w, h)) this._try("setDisplayRect", 0, 0, 1920, 1080);
  };

  // ---------------- Audio tracks ----------------
  P._makeTracks = function () {
    var self = this;
    var list = [];
    var added = [];
    list.addEventListener = function (type, fn) { if (type === "addtrack") added.push(fn); };
    list._set = function (tracks) {
      list.length = 0;
      for (var i = 0; i < tracks.length; i++) list.push(self._track(tracks[i]));
      if (list.length) for (var j = 0; j < added.length; j++) added[j]({ type: "addtrack" });
    };
    return list;
  };

  P._track = function (info) {
    var self = this;
    var track = { language: info.language, label: "", kind: "main", index: info.index, _on: info.enabled };
    Object.defineProperty(track, "enabled", {
      get: function () { return track._on; },
      // AVPlay always has exactly one audio track, so only switching one on means anything.
      set: function (on) {
        if (!on || track._on) return;
        self._selectAudio(track.index);
        for (var i = 0; i < self.audioTracks.length; i++) self.audioTracks[i]._on = false;
        track._on = true;
      }
    });
    return track;
  };

  P._selectAudio = function (index) {
    // Refused unless playing. Throwing here lets the player keep the previous choice.
    if (this._state() === "PLAYING" && this._seekingTo === null) {
      this._api.setSelectTrack("AUDIO", index);
      this._pendingAudio = null;
    } else {
      this._pendingAudio = index;
    }
  };

  P._readTracks = function () {
    var all = [], current = [];
    try { all = this._api.getTotalTrackInfo() || []; } catch (_) {}
    try { current = this._api.getCurrentStreamInfo() || []; } catch (_) {}
    function extra(track) {
      try { return JSON.parse(track.extra_info) || {}; } catch (_) { return {}; }
    }
    var active = null, audio = [];
    for (var c = 0; c < current.length; c++) {
      if (current[c].type === "AUDIO") active = Number(current[c].index);
      if (current[c].type === "VIDEO") this._readSize(extra(current[c]));
    }
    for (var i = 0; i < all.length; i++) {
      if (all[i].type === "VIDEO" && !this.videoWidth) this._readSize(extra(all[i]));
      if (all[i].type !== "AUDIO") continue;
      var language = String(extra(all[i]).language || "").trim();
      audio.push({ index: Number(all[i].index), language: language === "und" ? "" : language, enabled: false });
    }
    var found = false;
    for (var a = 0; a < audio.length; a++) if (audio[a].index === active) found = audio[a].enabled = true;
    if (!found && audio.length) audio[0].enabled = true;
    this.audioTracks._set(audio);
  };

  P._readSize = function (extra) {
    var w = parseInt(extra.Width || extra.width, 10);
    var h = parseInt(extra.Height || extra.height, 10);
    if (w > 0 && h > 0) {
      this.videoWidth = w;
      this.videoHeight = h;
    }
  };

  // ---------------- Load ----------------
  Object.defineProperty(P, "src", {
    get: function () { return this._url; },
    set: function (url) { this._url = String(url || ""); }
  });
  P.removeAttribute = function (name) { if (name === "src") this._url = ""; };

  P.load = function () {
    this._gen += 1;
    this._reset();
    if (this._state() !== "NONE") {
      this._try("stop");
      this._try("close");
    }
    this._show(!!this._url);
    if (this._url) this._open(0);
  };

  P._show = function (on) {
    if (this._object) this._object.hidden = !on;
    // The page itself must be see-through, not only the body.
    if (typeof document !== "undefined" && document.documentElement) {
      document.documentElement.classList.toggle("avplay-on", on);
    }
  };

  // Opens this._url. `resumeAt` > 0 continues an interrupted session there.
  P._open = function (resumeAt) {
    var self = this;
    var gen = this._gen;
    function live() { return gen === self._gen; }
    function fail(kind) { if (live()) self._fail(kind); }
    try {
      this._api.open(this._url);
      this._api.setListener({
        onbufferingstart: function () { if (live() && self._ready && !self.paused) self._emit("waiting"); },
        onbufferingcomplete: function () { if (live() && self._ready) self._emit("canplay"); },
        onstreamcompleted: function () { if (live()) self._complete(); },
        onerror: function (kind) { fail(kind); }
      });
      this._applyFit();
      this._api.prepareAsync(function () {
        if (live()) self._prepared(resumeAt);
      }, function (err) {
        fail(err && (err.name || err.message) || err);
      });
    } catch (err) {
      // Like a real element, report the failure after load() has returned.
      setTimeout(function () { fail(err && (err.name || err.message) || err); }, 0);
    }
  };

  P._prepared = function (resumeAt) {
    this._ready = true;
    var ms = 0;
    try { ms = this._api.getDuration(); } catch (_) {}
    this.duration = ms > 0 ? ms / 1000 : NaN;
    // The page draws every subtitle itself. Without this the TV adds its own on top.
    this._try("setSilentSubtitle", true);
    this._readTracks();
    this._applyFit();
    if (resumeAt > 0) this.currentTime = resumeAt;
    else this._emit("loadedmetadata"); // may set currentTime
    this._apply();
  };

  P._fail = function (kind) {
    var name = String(kind || "");
    // MediaError: 2 = network, 4 = source not supported.
    this.error = { code: /CONNECTION|NO_SUCH_FILE|NETWORK/i.test(name) ? 2 : 4, message: name };
    this._ready = false;
    this._halt();
    this._emit("error");
  };

  P._halt = function () {
    clearInterval(this._tick);
    this._tick = 0;
    this.paused = true;
    this._wantPlay = false;
  };

  // ---------------- Transport ----------------
  // Moves AVPlay to the wanted state unless a seek is running; the seek calls back here.
  P._apply = function () {
    if (!this._ready || this._suspended || this._seekingTo !== null) return;
    var state = this._state();
    if (this._wantPlay) {
      if (state !== "PLAYING" && !this._try("play")) return this._fail("PLAYER_ERROR_INVALID_STATE");
      if (!this._started) {
        this._started = true;
        // Some models only list tracks once the first frame is up.
        if (!this.audioTracks.length || !this.videoWidth) {
          this._readTracks();
          this._applyFit();
        }
      }
      if (this._pendingAudio !== null) {
        var index = this._pendingAudio;
        this._pendingAudio = null;
        this._try("setSelectTrack", "AUDIO", index);
      }
      this._startTick();
      this._emit("playing");
    } else if (state === "PLAYING") {
      this._try("pause");
    }
  };

  P._startTick = function () {
    var self = this;
    if (this._tick) return;
    this._tick = setInterval(function () {
      if (self.paused || self._seekingTo !== null) return;
      self._readPosition();
      self._emit("timeupdate");
    }, TICK_MS);
  };

  P._readPosition = function () {
    if (!this._ready || this._suspended || this._seekingTo !== null) return;
    try {
      var ms = Number(this._api.getCurrentTime());
      if (isFinite(ms) && ms >= 0) this._position = ms / 1000;
    } catch (_) {}
  };

  P.play = function () {
    if (!this._url || this.error) return Promise.reject(new Error("Nothing to play"));
    if (this.ended) this._reopen(0);
    var was = this.paused;
    this.paused = false;
    this._wantPlay = true;
    if (was) this._emit("play");
    this._apply();
    return Promise.resolve();
  };

  P.pause = function () {
    if (this.paused) return;
    this._readPosition();
    this.paused = true;
    this._wantPlay = false;
    clearInterval(this._tick);
    this._tick = 0;
    this._apply();
    this._emit("pause");
  };

  Object.defineProperty(P, "seeking", { get: function () { return this._seekingTo !== null; } });
  Object.defineProperty(P, "currentTime", {
    get: function () {
      if (this._nextSeek !== null) return this._nextSeek;
      if (this._seekingTo !== null) return this._seekingTo;
      return this._position;
    },
    set: function (secs) {
      secs = Math.max(0, Number(secs) || 0);
      if (!this._ready) return;
      if (this.ended) return this._reopen(secs);
      if (this._seekingTo !== null) this._nextSeek = secs;
      else this._seek(secs);
    }
  });

  P._seek = function (secs) {
    var self = this;
    var gen = this._gen;
    var settled = false;
    this._seekingTo = secs;
    this._emit("seeking");
    function done(ok) {
      if (settled || gen !== self._gen) return;
      settled = true;
      clearTimeout(self._seekTimer);
      self._seekingTo = null;
      if (ok) self._position = secs;
      if (self._nextSeek !== null) {
        var next = self._nextSeek;
        self._nextSeek = null;
        return self._seek(next);
      }
      self._emit("seeked");
      self._emit("canplay");
      self._apply();
    }
    // Some firmware loses the callback. Never leave the controls stuck on a seek.
    this._seekTimer = setTimeout(function () { done(true); }, SEEK_TIMEOUT_MS);
    try {
      this._api.seekTo(Math.round(secs * 1000), function () { done(true); }, function () { done(false); });
    } catch (_) {
      setTimeout(function () { done(false); }, 0);
    }
  };

  P._complete = function () {
    if (this.ended || this.error) return;
    var secs = isFinite(this.duration) ? this.duration : this._position;
    clearTimeout(this._seekTimer);
    this._seekingTo = this._nextSeek = null;
    this._halt();
    this._position = secs;
    this._emit("timeupdate");
    this._emit("pause");
    this.ended = true;
    // AVPlay cannot seek or replay a finished stream until it is stopped.
    this._try("stop");
    this._emit("ended");
  };

  // Start the same URL again, for replay after the end or a failed restore.
  P._reopen = function (secs) {
    this._gen += 1;
    clearInterval(this._tick);
    clearTimeout(this._seekTimer);
    this._tick = 0;
    this._ready = this._started = this._suspended = this.ended = false;
    this._seekingTo = this._nextSeek = null;
    this._position = secs;
    this._try("stop");
    this._try("close");
    this._open(secs || 0.001);
  };

  // ---------------- Leaving and returning to the app ----------------
  P._suspend = function () {
    if (!this._url || this.ended || this.error || this._suspended) return;
    this.pause();
    if (!this._ready) return;
    this._suspended = true;
    this._try("suspend");
  };

  P._restore = function () {
    if (!this._suspended) return;
    var at = this.currentTime;
    this._suspended = false;
    // Restoring keeps the paused session. If the TV reclaimed the decoder, open it again.
    var ok = this._try("restore");
    var state = this._state();
    if (!ok || (state !== "PAUSED" && state !== "PLAYING" && state !== "READY")) return this._reopen(at);
    this._applyFit();
    this._apply();
  };

  if (typeof module !== "undefined" && module.exports) module.exports = { AvPlayVideo: AvPlayVideo };
  else root.VelvetAvPlayVideo = AvPlayVideo;
})(typeof globalThis !== "undefined" ? globalThis : this);
