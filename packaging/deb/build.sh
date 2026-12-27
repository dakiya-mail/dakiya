#!/bin/sh
# Builds dakiya_<version>_amd64.deb, and puts it in packaging/deb/dist with install.sh beside it.
#
#   packaging/deb/build.sh
#
# It builds into apps/web/dist and apps/gateway/dist, which a Dakiya run from this folder serves: restart it after.
#
# The package carries its own Node.js (official build, checked against nodejs.org's published checksums), the
# built server with exactly the dependencies in package-lock.json, and the built web app.
set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HERE="$ROOT/packaging/deb"
NODE_VERSION="${DAKIYA_NODE_VERSION:-26.15.1}"
VERSION="$(sed -n "s/^export const VERSION = '\(.*\)';/\1/p" "$ROOT/apps/gateway/src/app.ts")"
[ -n "$VERSION" ] || { echo "build.sh: no VERSION in apps/gateway/src/app.ts" >&2; exit 1; }
WORK="$HERE/build"
PKG="$WORK/dakiya"
OUT="$HERE/dist"
CACHE="$HERE/cache"
LIB="$PKG/usr/lib/dakiya"

rm -rf "$WORK"
mkdir -p "$LIB/server" "$LIB/node/bin" "$LIB/backup" "$PKG/usr/sbin" "$PKG/usr/lib/systemd/system" "$PKG/usr/share/doc/dakiya" "$PKG/usr/share/dakiya" "$PKG/DEBIAN" "$OUT" "$CACHE"

echo "== Building the web app and the server"
(cd "$ROOT" && npm run build -w @dakiya/web > /dev/null && npm run build -w @dakiya/gateway > /dev/null)

echo "== Node.js $NODE_VERSION"
tarball="node-v$NODE_VERSION-linux-x64.tar.xz"
if [ ! -f "$CACHE/$tarball" ]; then
  curl -fsSL -o "$CACHE/$tarball.partial" "https://nodejs.org/dist/v$NODE_VERSION/$tarball"
  mv "$CACHE/$tarball.partial" "$CACHE/$tarball"
fi
curl -fsSL -o "$CACHE/SHASUMS256-$NODE_VERSION.txt" "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
(cd "$CACHE" && grep " $tarball\$" "SHASUMS256-$NODE_VERSION.txt" | sha256sum -c --quiet -) || { echo "build.sh: $tarball does not match its checksum" >&2; rm -f "$CACHE/$tarball"; exit 1; }
tar -xJf "$CACHE/$tarball" -C "$WORK" "node-v$NODE_VERSION-linux-x64/bin/node" "node-v$NODE_VERSION-linux-x64/LICENSE"
install -m 755 "$WORK/node-v$NODE_VERSION-linux-x64/bin/node" "$LIB/node/bin/node"
install -m 644 "$WORK/node-v$NODE_VERSION-linux-x64/LICENSE" "$PKG/usr/share/dakiya/node-LICENSE"

echo "== The server and its dependencies"
install -m 644 "$ROOT/apps/gateway/dist/server.js" "$LIB/server/server.js"
printf '{ "private": true, "type": "module" }\n' > "$LIB/server/package.json"
# Every package the server needs at run time, as installed from the lockfile; the workspace's own are bundled in.
# A version pinned for the server alone sits in apps/gateway/node_modules and wins over the shared one, so those go first.
(cd "$ROOT" && npm ls -w @dakiya/gateway --omit=dev --all --parseable 2> /dev/null) |
  awk -v g="$ROOT/apps/gateway/node_modules/" '{ print (index($0, g) == 1 ? 0 : 1), $0 }' | sort -s -k1,1n | cut -d' ' -f2- |
  while read -r path; do
  case "$path" in
    "$ROOT"/apps/gateway/node_modules/*) rel="node_modules/${path#"$ROOT"/apps/gateway/node_modules/}" ;;
    "$ROOT"/node_modules/*) rel="${path#"$ROOT"/}" ;;
    *) continue ;;
  esac
  case "$rel" in node_modules/@dakiya/*) continue ;; esac
  mkdir -p "$LIB/server/$(dirname "$rel")"
  [ -e "$LIB/server/$rel" ] || cp -a "$path" "$LIB/server/$rel"
done
# better-sqlite3-multiple-ciphers brings its compiled part for every system, held to package-lock.json's checksum with the
# rest of it; only this system's is kept. The check below starts it.
sqlite="$LIB/server/node_modules/better-sqlite3-multiple-ciphers"
find "$sqlite/prebuilds" -type f ! -name linux-x64.node -delete
rm -rf "$sqlite/deps" "$sqlite/src"
# Tests, sources and type files are not needed to run.
find "$LIB/server/node_modules" \( -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -name '*.ts.map' -o -name '*.js.map' -o -name '*.md' -o -name 'CHANGELOG*' \) -type f ! -iname 'license*' -delete
find "$LIB/server/node_modules" -depth -type d \( -name test -o -name tests -o -name __tests__ -o -name example -o -name examples -o -name docs -o -name .github \) -exec rm -rf {} +
# The server must start with what was copied.
"$LIB/node/bin/node" --input-type=module -e "
  import { createRequire } from 'node:module';
  const require = createRequire('$LIB/server/server.js');
  for (const dep of Object.keys(JSON.parse(require('node:fs').readFileSync('$ROOT/apps/gateway/package.json','utf8')).dependencies)) {
    if (dep.startsWith('@dakiya/')) continue;
    await import(require.resolve(dep));
  }
  const Database = require('better-sqlite3-multiple-ciphers');
  new Database(':memory:').exec('CREATE VIRTUAL TABLE t USING fts5(x)');
" || { echo "build.sh: a dependency is missing from the package" >&2; exit 1; }

# And the server itself: without settings it stops at once, saying which it lacks, but only after everything loaded.
(cd "$WORK" && env -i "$LIB/node/bin/node" "$LIB/server/server.js" 2>&1 || true) | grep -q 'Invalid configuration' ||
  { echo "build.sh: the packaged server does not start:" >&2; (cd "$WORK" && env -i "$LIB/node/bin/node" "$LIB/server/server.js" 2>&1 | head -n 8 >&2) || true; exit 1; }

echo "== The web app, backups, services and documents"
cp -a "$ROOT/apps/web/dist" "$LIB/web"
install -m 755 "$ROOT"/packaging/backup/*.sh "$LIB/backup/"
for unit in "$ROOT"/packaging/backup/*.service "$ROOT"/packaging/backup/*.timer "$ROOT"/packaging/backup/*.path; do
  sed 's#/opt/dakiya/packaging/backup/#/usr/lib/dakiya/backup/#' "$unit" > "$PKG/usr/lib/systemd/system/$(basename "$unit")"
done
install -m 644 "$HERE/dakiya.service" "$PKG/usr/lib/systemd/system/dakiya.service"
install -m 755 "$HERE/dakiya-setup" "$PKG/usr/sbin/dakiya-setup"
install -m 755 "$HERE/dakiya-public" "$PKG/usr/sbin/dakiya-public"
install -m 755 "$HERE/dakiya-restore" "$PKG/usr/sbin/dakiya-restore"
install -m 755 "$HERE/dakiya-backup-copy" "$PKG/usr/sbin/dakiya-backup-copy"
# Kept out of /usr/share/doc, which minimal images (cloud machines, containers) leave out when installing.
install -m 644 "$HERE/README" "$PKG/usr/share/dakiya/README"
install -m 644 "$ROOT/LICENSE" "$ROOT/NOTICE" "$PKG/usr/share/dakiya/"
sed 's#WEB_DIST=<path to the built web app>#WEB_DIST=/usr/lib/dakiya/web (already set by the package)#' "$ROOT/packaging/nginx/dakiya.conf" > "$PKG/usr/share/dakiya/nginx.conf"
printf 'Dakiya\nCopyright %s Manjot Singh\n\nLicensed under the GNU Affero General Public License, version 3 or later: /usr/share/dakiya/LICENSE\n\nNode.js is included under its own licence: /usr/share/dakiya/node-LICENSE.\n' "$(date +%Y)" > "$PKG/usr/share/doc/dakiya/copyright"

for script in postinst prerm postrm; do install -m 755 "$HERE/$script" "$PKG/DEBIAN/$script"; done
size="$(du -sk --apparent-size --exclude=DEBIAN "$PKG" | cut -f1)"
sed -e "s/@VERSION@/$VERSION/" -e "s/@SIZE@/$size/" "$HERE/control.in" > "$PKG/DEBIAN/control"

deb="$OUT/dakiya_${VERSION}_amd64.deb"
dpkg-deb --root-owner-group -Zxz --build "$PKG" "$deb" > /dev/null
install -m 755 "$HERE/install.sh" "$OUT/install.sh"
rm -rf "$WORK"
echo "== Built $deb ($(du -h --apparent-size "$deb" | cut -f1))"
