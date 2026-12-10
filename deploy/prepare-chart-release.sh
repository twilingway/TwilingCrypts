#!/bin/sh
set -eu
stage=/root/twilingcrypts-charts-20261210
release=/opt/twilingcrypts-bot/releases/20261210-charts-r1
install -d -m 755 "$release"
tar -xzf "$stage/runtime.tgz" -C "$release"
python3 - <<'PY'
import json
from pathlib import Path
base = json.loads(Path('/opt/twilingcrypts-bot/current/package-lock.json').read_text())
candidate = json.loads(Path('/opt/twilingcrypts-bot/releases/20261210-charts-r1/package-lock.json').read_text())
changed = [name for name, value in base['packages'].items() if name and candidate['packages'].get(name) != value]
if changed:
    raise SystemExit('Existing dependencies changed; refusing reuse')
print('Existing locked dependencies are unchanged')
PY
if test -e "$release/node_modules"; then
    test ! -e "$stage/incomplete-node_modules"
    mv "$release/node_modules" "$stage/incomplete-node_modules"
fi
cp -al /opt/twilingcrypts-bot/current/node_modules "$release/node_modules"
install -d -m 755 "$release/node_modules/@napi-rs/canvas" "$release/node_modules/@napi-rs/canvas-linux-x64-gnu"
tar -xzf "$stage/napi-rs-canvas-1.2.1.tgz" --strip-components=1 -C "$release/node_modules/@napi-rs/canvas"
tar -xzf "$stage/napi-rs-canvas-linux-x64-gnu-1.2.1.tgz" --strip-components=1 -C "$release/node_modules/@napi-rs/canvas-linux-x64-gnu"
chmod -R go-w "$release"
cd "$release"
node -e 'const {createCanvas}=require("@napi-rs/canvas");const c=createCanvas(8,8);console.log("Native canvas ready: "+c.toBuffer("image/png").length+" bytes");'
echo 'Candidate chart release prepared; running bot unchanged.'
