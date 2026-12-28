/* A strict stand-in for webapis.avplay, used by the unit and browser tests. It enforces the
 * documented state table and throws like the TV does, so a call AVPlay would refuse fails here.
 * It is a model of Samsung's documentation, not proof of how a given TV behaves. */
(function (root) {
  "use strict";
  function FakeAvPlay(media, now) {
    this.media = media || {};
    this.now = now || Date.now;
    this.state = "NONE";
    this.log = [];
    this.rect = null;
    this.audio = null;
    this.base = 0;
    this.startedAt = 0;
    this.listener = {};
    this.seekDelay = 5;
  }
  var P = FakeAvPlay.prototype;
  P._need = function (method, states) {
    this.log.push(method);
    if (states.indexOf(this.state) < 0) {
      var err = new Error(method + " in " + this.state);
      err.name = "InvalidStateError";
      throw err;
    }
  };
  P.getState = function () { return this.state; };
  P.open = function (url) {
    this._need("open", ["NONE", "IDLE"]);
    this.url = url;
    this.session = (this.session || 0) + 1;
    this.state = "IDLE";
    this.base = 0;
    this.audio = (this.media.tracks || []).filter(function (t) { return t.type === "AUDIO"; })[0];
  };
  P.setListener = function (l) { this._need("setListener", ["NONE", "IDLE"]); this.listener = l; };
  P.setDisplayRect = function (x, y, w, h) {
    this._need("setDisplayRect", ["IDLE", "READY", "PLAYING", "PAUSED"]);
    if (this.media.strictRect && (x < 0 || y < 0)) throw new Error("InvalidValuesError");
    this.rect = [x, y, w, h];
  };
  P.setDisplayMethod = function () { this._need("setDisplayMethod", ["IDLE", "READY", "PLAYING", "PAUSED"]); };
  P.setSilentSubtitle = function (on) { this._need("setSilentSubtitle", ["READY", "PLAYING", "PAUSED"]); this.silent = on; };
  P.prepareAsync = function (ok, fail) {
    this._need("prepareAsync", ["IDLE"]);
    var self = this;
    var session = this.session;
    setTimeout(function () {
      if (session !== self.session || self.state !== "IDLE") return;
      if (self.media.fail) return fail({ name: self.media.fail });
      self.state = "READY";
      ok();
    }, 5);
  };
  P.getDuration = function () { this._need("getDuration", ["READY", "PLAYING", "PAUSED"]); return this.media.durationMs; };
  P.getCurrentTime = function () {
    this._need("getCurrentTime", ["IDLE", "READY", "PLAYING", "PAUSED"]);
    return this.base + (this.state === "PLAYING" ? this.now() - this.startedAt : 0);
  };
  P.play = function () {
    this._need("play", ["READY", "PLAYING", "PAUSED"]);
    if (this.state !== "PLAYING") this.startedAt = this.now();
    this.state = "PLAYING";
  };
  P.pause = function () {
    this._need("pause", ["PLAYING", "PAUSED"]);
    if (this.state === "PLAYING") this.base += this.now() - this.startedAt;
    this.state = "PAUSED";
  };
  P.seekTo = function (ms, ok, fail) {
    this._need("seekTo", ["IDLE", "READY", "PLAYING", "PAUSED"]);
    if (this.busy) throw new Error("seek while seeking");
    var self = this;
    this.busy = true;
    this.lastSeek = ms;
    setTimeout(function () {
      self.busy = false;
      if (self.state === "NONE") return;
      if (self.media.seekFails) return fail({ name: "PLAYER_ERROR_SEEK_FAILED" });
      self.base = ms;
      self.startedAt = self.now();
      ok();
    }, this.seekDelay);
  };
  P.getTotalTrackInfo = function () {
    this._need("getTotalTrackInfo", ["READY", "PLAYING", "PAUSED"]);
    if (this.media.lateTracks && this.state === "READY") return [];
    return this.media.tracks || [];
  };
  P.getCurrentStreamInfo = function () {
    this._need("getCurrentStreamInfo", ["READY", "PLAYING", "PAUSED"]);
    if (this.media.lateTracks && this.state === "READY") return [];
    var video = (this.media.tracks || []).filter(function (t) { return t.type === "VIDEO"; });
    return video.concat(this.audio ? [this.audio] : []);
  };
  P.setSelectTrack = function (type, index) {
    this._need("setSelectTrack", ["PLAYING"]);
    this.audio = this.media.tracks.filter(function (t) { return t.type === type && t.index === index; })[0];
    if (!this.audio) throw new Error("no such track");
  };
  P.stop = function () { this._need("stop", ["IDLE", "READY", "PLAYING", "PAUSED"]); this.state = "IDLE"; this.busy = false; };
  P.close = function () { this._need("close", ["NONE", "IDLE", "READY", "PLAYING", "PAUSED"]); this.state = "NONE"; this.busy = false; };
  P.suspend = function () { this._need("suspend", ["READY", "PLAYING", "PAUSED"]); this.suspended = this.state; this.state = "NONE"; };
  P.restore = function () {
    this._need("restore", ["NONE", "IDLE"]);
    if (this.media.restoreFails) throw new Error("decoder lost");
    this.state = this.suspended;
  };
  P.finish = function () { this.listener.onstreamcompleted(); };
  if (typeof module !== "undefined" && module.exports) module.exports = FakeAvPlay;
  else root.FakeAvPlay = FakeAvPlay;
})(typeof globalThis !== "undefined" ? globalThis : this);
