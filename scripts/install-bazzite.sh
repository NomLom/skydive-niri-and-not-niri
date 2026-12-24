#!/usr/bin/env bash
# Per-user native build. No rpm-ostree layering, no root and no changes to /usr.
set -euo pipefail
umask 077
fail() { printf 'Installation stopped. %s\n' "$*" >&2; exit 1; }
cd "$(dirname "$0")/.."
[[ $EUID != 0 ]] || fail "Run as your desktop user without sudo."
source /etc/os-release
[[ $ID == bazzite && $(uname -m) == x86_64 ]] || fail "This installer targets Bazzite x86_64. See docs/install.md for other Linux systems."
case ${1:-} in
  '') ;;
  --current-headers) ;;
  *) fail "Usage: bash scripts/install-bazzite.sh [--current-headers]" ;;
esac
if [[ $VERSION_ID != 45 && -z ${1:-} ]]; then
    fail "Pinned build headers are for Bazzite 45. Read docs/install.md before using --current-headers."
fi
for tool in git curl tar rpmkeys rpm2cpio cpio dnf5 cc make pkg-config msgfmt sha256sum python3; do
    command -v "$tool" >/dev/null || fail "Missing $tool. See docs/install.md."
done
[[ -z $(git status --porcelain --untracked-files=no) ]] || fail "Commit or set aside tracked changes first. Only the committed snapshot is installed."
rev=$(git rev-parse HEAD)
data="${XDG_DATA_HOME:-$HOME/.local/share}/skydive-niri"
cache="${XDG_CACHE_HOME:-$HOME/.cache}/skydive-niri/build"
mkdir -p "$data/builds" "$cache"
work=$(mktemp -d "$cache/stage.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/app" "$work/sys" "$work/app/bin"
git archive "$rev" | tar -xf - -C "$work/app"
cd "$work/app"
echo "Preparing Skydive Voice from $rev"
echo "$rev" > REVISION
python3 -B tray/doctor.py --before-build

bun_file="$cache/bun-linux-x64-1.5.0.tgz"
bun_sha=ad27ca7de655a39872dbc6827bb41cd1bdc321eeeacb6d84861d28908784f7b6
verify_bun() { printf '%s  %s\n' "$bun_sha" "$1" | sha256sum -c --status; }
if ! verify_bun "$bun_file" 2>/dev/null; then
    curl -fLsS --proto '=https' --proto-redir '=https' --retry 2 \
        https://registry.npmjs.org/@oven/bun-linux-x64/-/bun-linux-x64-1.5.0.tgz -o "$work/bun.tgz"
    verify_bun "$work/bun.tgz" || fail "Bun checksum mismatch."
    mv "$work/bun.tgz" "$bun_file"
fi
tar -xOzf "$bun_file" package/bin/bun > bin/bun
chmod 755 bin/bun
export PATH="$PWD/bin:$PATH"
[[ $(bun --version) == 1.5.0 ]] || fail "Cannot run the pinned Bun executable."
manifest="$PWD/scripts/bazzite-45.sha256"
mapfile -t packages < scripts/bazzite-packages.txt
headers="$cache/headers-$VERSION_ID"
mkdir -p "$headers"
if [[ ${1:-} == --current-headers ]]; then
    headers="$work/current"
    mkdir "$headers"
    specs=("${packages[@]}")
else
    mapfile -t specs < <(awk '{sub(/\.rpm$/, "", $2); print $2}' "$manifest")
fi
if [[ ${1:-} == --current-headers ]] || ! (cd "$headers" && sha256sum --status -c "$manifest" 2>/dev/null); then
    echo "Downloading development files from the configured Fedora and multimedia repositories"
    dnf5 --setopt=cachedir="$cache/dnf" --setopt=logdir="$cache" \
        --repo=fedora --repo=updates --repo=fedora-multimedia download \
        --destdir="$headers" --arch=x86_64 --arch=noarch "${specs[@]}" ||
        fail "Could not download development files. See docs/install.md for repository and version checks."
fi
if [[ ${1:-} == --current-headers ]]; then
    (cd "$headers" && sha256sum ./*.rpm) > HEADERS.sha256
else
    cp "$manifest" HEADERS.sha256
fi
(cd "$headers" && sha256sum -c --quiet "$OLDPWD/HEADERS.sha256") || fail "Header checksum mismatch."
while read -r hash name; do
    rpm="$headers/$name"
    LC_ALL=C rpmkeys --checksig "$rpm" | grep -q 'signatures OK' || fail "Unverified RPM $name"
    (cd "$work/sys" && rpm2cpio "$rpm" > "$work/header.cpio" && cpio --quiet -idmu --no-absolute-filenames < "$work/header.cpio")
done < HEADERS.sha256
# Development packages use relative links to the runtime already shipped by Bazzite.
prefix="$work/sys/usr"
# Only shared libraries are linked. Leave private/static dependencies out
# of these temporary .pc copies so the host needs no static development stack.
sed -i '/^Requires[.]private:/d' "$prefix"/lib64/pkgconfig/*.pc
for link in "$prefix"/lib64/*.so; do
    [[ -L $link && ! -e $link ]] || continue
    target=$(basename "$(readlink "$link")")
    if [[ -f /usr/lib64/$target ]]; then
        ln -sfn "/usr/lib64/$target" "$link"
    fi
done
(
    export PATH="$prefix/bin:$PATH" CPATH="$prefix/include" LIBRARY_PATH="$prefix/lib64"
    export PKG_CONFIG_PATH="$prefix/lib64/pkgconfig:$prefix/share/pkgconfig" PKG_CONFIG_SYSROOT_DIR="$work/sys"
    bun install --frozen-lockfile
    bun run build
    bun run typecheck
    bun run test:ui
    make -s -C native/desktop test-capture
)
python3 -B tray/doctor.py
# Finish the new snapshot before changing the menu. Earlier builds stay in place.
dest=$(mktemp -d "$data/builds/${rev:0:12}.XXXXXXXX")
cp -a "$work/app/." "$dest/"
cd "$dest"
python3 -B tray/install.py --replace-managed
printf 'Ready. Quit any old tray and open Skydive Voice from the application menu.\nBuild: %s\n' "$dest"
