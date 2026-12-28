/* Background service beside the app. Web pages cannot send UDP, but a Tizen service runs on
 * Node, so it broadcasts the Wake-on-LAN packet. It also reads the TV's ARP table, which is how
 * the app learns the server's hardware address without asking anyone to type it.
 * Tizen 5.5 ships Node 4, so this stays ES5. */
"use strict";

var IDLE_EXIT_MS = 30000;
var PORTS = [9, 7];
var REPEATS = 3;
var exitTimer = null;

function bytes(list) {
  return Buffer.alloc ? Buffer.from(list) : new Buffer(list);
}

function parseMac(mac) {
  var hex = String(mac || "").replace(/[:-]/g, "");
  if (!/^[0-9a-f]{12}$/i.test(hex) || /^0{12}$|^f{12}$/i.test(hex)) return null;
  var out = [];
  for (var i = 0; i < 12; i += 2) out.push(parseInt(hex.substr(i, 2), 16));
  return out;
}

function magicPacket(mac) {
  var address = parseMac(mac);
  if (!address) return null;
  var out = [255, 255, 255, 255, 255, 255];
  for (var i = 0; i < 16; i++) out = out.concat(address);
  return bytes(out);
}

// `table` is /proc/net/arp. Flag 0x2 marks a complete entry.
function macFor(table, ip) {
  var lines = String(table).split("\n");
  for (var i = 1; i < lines.length; i++) {
    var cols = lines[i].trim().split(/\s+/);
    if (cols[0] === ip && (parseInt(cols[2], 16) & 2) && parseMac(cols[3])) return cols[3].toLowerCase();
  }
  return "";
}

// The limited broadcast plus each network's own, since some routers only pass one of them.
function broadcasts(interfaces) {
  var out = ["255.255.255.255"];
  Object.keys(interfaces || {}).forEach(function (name) {
    interfaces[name].forEach(function (entry) {
      if (entry.internal || (entry.family !== "IPv4" && entry.family !== 4) || !entry.netmask) return;
      var ip = entry.address.split("."), mask = entry.netmask.split(".");
      var address = ip.map(function (part, i) { return (part & mask[i]) | (~mask[i] & 255); }).join(".");
      if (out.indexOf(address) < 0) out.push(address);
    });
  });
  return out;
}

function wake(mac) {
  var packet = magicPacket(mac);
  if (!packet) return;
  var socket = require("dgram").createSocket("udp4");
  socket.on("error", function () { try { socket.close(); } catch (_) {} });
  socket.bind(0, function () {
    socket.setBroadcast(true);
    var targets = broadcasts(require("os").networkInterfaces());
    for (var r = 0; r < REPEATS; r++) {
      setTimeout(function () {
        targets.forEach(function (to) {
          PORTS.forEach(function (port) {
            try { socket.send(packet, 0, packet.length, port, to, function () {}); } catch (_) {}
          });
        });
      }, r * 150);
    }
    setTimeout(function () { try { socket.close(); } catch (_) {} }, REPEATS * 150 + 500);
  });
}

function reply(ip, mac) {
  var app = tizen.application.getCurrentApplication().appInfo.packageId + ".Reelroom";
  tizen.messageport.requestRemoteMessagePort(app, "REELROOM_WAKE")
    .sendMessage([{ key: "ip", value: ip }, { key: "mac", value: mac }]);
}

function request() {
  var data = tizen.application.getCurrentApplication().getRequestedAppControl().appControl.data || [];
  var out = {};
  for (var i = 0; i < data.length; i++) out[data[i].key] = data[i].value && data[i].value[0];
  return out;
}

module.exports.onStart = function () {};
module.exports.onRequest = function () {
  try {
    var asked = request();
    if (asked.action === "wake") wake(asked.mac);
    if (asked.action === "learn") {
      var mac = macFor(require("fs").readFileSync("/proc/net/arp", "utf8"), asked.ip);
      if (mac) reply(asked.ip, mac);
    }
  } catch (_) {}
  // Nothing to do between requests, so do not stay in the TV's memory.
  clearTimeout(exitTimer);
  exitTimer = setTimeout(function () {
    try { tizen.application.getCurrentApplication().exit(); } catch (_) {}
  }, IDLE_EXIT_MS);
};
module.exports.onExit = function () { clearTimeout(exitTimer); };
module.exports._test = { magicPacket: magicPacket, macFor: macFor, broadcasts: broadcasts };
