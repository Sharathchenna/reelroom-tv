#!/usr/bin/env python3
"""Build the unofficial Samsung Tizen client from the webOS shell plus client-tv/tizen.

  scripts/build-tizen.py --build              compile the Wasm core (needs Zig), then stage
  scripts/build-tizen.py                      stage dist/app and an unsigned .wgt
  scripts/build-tizen.py --sign PROFILE       also sign it (needs the Tizen CLI and a
                                              Samsung certificate profile)
  scripts/build-tizen.py --sign PROFILE --tv IP   sign, install and start it on a TV

TVs refuse unsigned packages. See client-tv/tizen/README.md.
"""
import argparse
import re
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SHELL = ROOT / "client-tv/webos"
TIZEN = ROOT / "client-tv/tizen"
DIST = TIZEN / "dist"
APP = DIST / "app"
APP_ID = "ReelRoomTV.Reelroom"
CORES = ("velvet_core.wasm", "velvet_core_simd.wasm")


def swap(text, old, new, count=1):
    """Replace exactly `count` times, so an upstream edit fails the build instead of the TV."""
    found = text.count(old)
    if found != count:
        sys.exit(f"build-tizen: expected {count} of {old!r} in the webOS shell, found {found}")
    return text.replace(old, new)


def build_core():
    engine = ROOT / "client-tv/engine"
    subprocess.run(["zig", "build", "wasm"], cwd=engine, check=True)
    (SHELL / "wasm").mkdir(exist_ok=True)
    for name in CORES:
        shutil.copy2(engine / "zig-out/web" / name, SHELL / "wasm" / name)
    shutil.copy2(engine / "zig-out/web/abi_layout.js", SHELL / "js/abi_layout.js")


def index_html():
    html = (SHELL / "index.html").read_text(encoding="utf-8")
    html, logos = re.subn(
        r'<svg class="brand-lockup-svg".*?</svg>', '<span class="reelroom-wordmark">reelroom</span>', html, flags=re.S
    )
    if logos != 2:
        sys.exit(f"build-tizen: expected 2 logos in the webOS shell, found {logos}")
    html = swap(html, 'aria-label="Velvet"', 'aria-label="Reelroom"', 2)
    html = swap(html, "<title>Velvet</title>", "<title>Reelroom</title>")
    html = swap(html, "VELVET FOR LG WEBOS", "REELROOM FOR SAMSUNG TV")
    # No default-src: it would also govern the <object> AVPlay draws through.
    html = swap(html, "default-src 'self'; script-src 'self'", "script-src 'self' file:")
    html = swap(
        html,
        '<link rel="stylesheet" href="styles.css">',
        '<link rel="stylesheet" href="styles.css">\n  <link rel="stylesheet" href="tizen.css">\n'
        '  <script src="$WEBAPIS/webapis/webapis.js"></script>',
    )
    html = swap(
        html,
        '<video id="starfish-video" class="starfish-video" playsinline hidden></video>',
        '<div id="starfish-video"></div>',
    )
    return swap(
        html,
        '<script src="js/luna.js"></script>',
        '<script src="js/avplay-video.js"></script>\n  <script src="js/platform.js"></script>',
    )


def app_js():
    js = (SHELL / "js/app.js").read_text(encoding="utf-8")
    js = swap(js, '"LG webOS TV"', '"Samsung TV"', js.count('"LG webOS TV"') or 1)
    return swap(js, '"lg-webos-tv"', '"samsung-tizen-tv"', js.count('"lg-webos-tv"') or 1)


def stage():
    missing = [n for n in CORES if not (SHELL / "wasm" / n).is_file()]
    if missing:
        sys.exit(f"build-tizen: missing {', '.join(missing)}. Run with --build (needs Zig 0.17.1).")
    shutil.rmtree(DIST, ignore_errors=True)
    (APP / "js").mkdir(parents=True)
    for folder in ("audio", "fonts", "wasm"):
        shutil.copytree(SHELL / folder, APP / folder)
    for name in ("abi_layout", "core-host", "brain", "captions", "nav-sounds", "player"):
        shutil.copy2(SHELL / f"js/{name}.js", APP / f"js/{name}.js")
    for name in ("avplay-video", "platform", "wake-service"):
        shutil.copy2(TIZEN / f"js/{name}.js", APP / f"js/{name}.js")
    shutil.copy2(SHELL / "styles.css", APP / "styles.css")
    for name in ("tizen.css", "config.xml", "icon.png"):
        shutil.copy2(TIZEN / name, APP / name)
    (APP / "js/app.js").write_text(app_js(), encoding="utf-8")
    (APP / "index.html").write_text(index_html(), encoding="utf-8")
    shutil.copy2(ROOT / "LICENSE", APP / "LICENSE")
    for name in ("LICENSE-MIT", "THIRD_PARTY_NOTICES.md"):
        if (ROOT / "docs/legal" / name).is_file():
            shutil.copy2(ROOT / "docs/legal" / name, APP / name)


def pack():
    wgt = DIST / "Reelroom-unsigned.wgt"
    with zipfile.ZipFile(wgt, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(APP.rglob("*")):
            if path.is_file():
                archive.write(path, path.relative_to(APP).as_posix())
    return wgt


def tool(name):
    found = shutil.which(name)
    if not found:
        sys.exit(f"build-tizen: `{name}` is not on PATH. Install the Tizen CLI; see client-tv/tizen/README.md.")
    return found


def sign(profile):
    subprocess.run([tool("tizen"), "package", "-t", "wgt", "-s", profile, "-o", str(DIST), "--", str(APP)], check=True)
    signed = DIST / "Reelroom.wgt"
    if not signed.is_file():
        sys.exit("build-tizen: the Tizen CLI finished without writing dist/Reelroom.wgt")
    return signed


def install(wgt, address):
    target = address if ":" in address else address + ":26101"
    subprocess.run([tool("sdb"), "connect", target], check=True)
    subprocess.run([tool("tizen"), "install", "-s", target, "-n", wgt.name, "--", str(wgt.parent)], check=True)
    subprocess.run([tool("tizen"), "run", "-s", target, "-p", APP_ID], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--build", action="store_true", help="compile the Wasm core first")
    parser.add_argument("--sign", metavar="PROFILE", help="Tizen certificate profile to sign with")
    parser.add_argument("--tv", metavar="IP", help="install on this TV (needs --sign)")
    args = parser.parse_args()
    if args.tv and not args.sign:
        parser.error("--tv needs --sign: a TV refuses unsigned packages")
    if args.build:
        build_core()
    stage()
    print(f"unsigned: {pack().relative_to(ROOT)}")
    if args.sign:
        signed = sign(args.sign)
        print(f"signed: {signed.relative_to(ROOT)}")
        if args.tv:
            install(signed, args.tv)


if __name__ == "__main__":
    main()
