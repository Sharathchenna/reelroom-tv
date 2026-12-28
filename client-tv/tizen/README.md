# Reelroom for Samsung TV (unofficial)

A Samsung Tizen client for a [Velvet](https://github.com/getvelvet/velvet) Brain. It is an **unofficial** fork: not affiliated with, endorsed by or maintained by BREAD (`0xBreadguy`) or the Velvet project.

**Status: not yet run on a real Samsung TV.** It is tested in Chromium against a real Brain with a strict stand-in for Samsung's video player. Expect problems on hardware.

## What you need

- A Samsung TV from 2020 or later (Tizen 5.5+).
- The Brain **from this fork**, with one setting on (below). The official release refuses Samsung apps.
- A computer with Zig 0.17.1, Python 3, the [Tizen CLI](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/installing-tv-sdk.html) and a free Samsung account for signing.

## 1. Run the Brain

Build it from this checkout, for example `docker compose up -d --build`, then let the TV connect:

```bash
velvet-brain config set brain.allow_tizen_tv true   # or VELVET_ALLOW_TIZEN_TV=1
```

Restart the Brain afterwards.

Every packaged Samsung app sends the same origin, `file://`, so this setting trusts them all rather than only this one. A web page opened from a file on a computer can use that origin for WebSockets too. It covers the TV API and never the admin or setup checks. Turn on `brain.require_auth` if you want the TV to need a pairing code as well.

## 2. Prepare the TV (once)

1. On the TV open **Apps**, press `1 2 3 4 5` on the remote, turn on **Developer mode** and enter your computer's IP address. Restart the TV.
2. Run `sdb connect <TV_IP>`.
3. In the Tizen Certificate Manager create a **Samsung** certificate profile of type **TV**. It ties the package to your TV's ID, so a package signed by someone else will not install on yours.
4. Use **Permit to install applications** in Device Manager, or `tizen install-permit -s <TV_IP>:26101`.

## 3. Build and install

```bash
python3 scripts/build-tizen.py --build --sign <PROFILE> --tv <TV_IP>
```

Leave out `--sign` and `--tv` to get only `client-tv/tizen/dist/Reelroom-unsigned.wgt`, which TVs refuse until it is signed. On first start, enter the Brain's address, such as `http://192.168.1.50:7420`.

## Limits

- **No Dolby Vision.** No Samsung TV has it. Files with an HDR10 base layer play as HDR10; Profile 5 files show wrong colours.
- **No DTS or TrueHD.** Samsung dropped both in 2018. The Brain is told, so it ranks other copies higher.
- **Soundbars are not detected.** Tizen does not say where sound goes. Choose yours under Settings > Audio.
- **Fill** crops by drawing past the screen edges. Models that refuse this keep the whole picture.

## If it cannot connect

Open `http://<brain>:7420/health` in the TV's browser. If that works but the app does not connect, check that `brain.allow_tizen_tv` is on and the Brain was restarted. If it still fails, the TV may be sending `Origin: null`. The Brain always refuses that, because any website can send it. Please report the model and Tizen version.

## How it works

`scripts/build-tizen.py` copies the webOS shell and adds:

| File | Role |
| --- | --- |
| `js/avplay-video.js` | Makes Samsung's AVPlay behave like the `<video>` element the shared player expects |
| `js/platform.js` | Remote keys, TV capabilities, network, screen saver and exit; the counterpart of `luna.js` |
| `tizen.css`, `config.xml`, `icon.svg` | Transparent video layer, package manifest, own branding |

The build stops if an upstream change moves something it replaces.

```bash
node --test client-tv/tizen/tests/*.test.mjs
node client-tv/tizen/tests/e2e.mjs "Film title"   # needs a running Brain; see the file header
```
