#!/bin/sh
# Puts a pinned Zig in the cache of scripts/cache.sh and prints its path. scripts/link.sh links with it.
set -eu
version=0.17.1
root=$("$(dirname "$0")/cache.sh")/zig/$version
if [ -x "$root/ziglang/zig" ]; then echo "$root/ziglang/zig"; exit; fi
# From PyPI, which asks no one to mirror it for CI.
case $(uname -sm) in
  "Darwin arm64") sum=09953b6af7f64168b915180a42774f520f92d86ef6331b28e33915c7e1f0bb23
    url=ea/e1/4a9a97324fcf2d292c14a2e0121ea0df86c01d0c307ea24fa35aebaccd15/ziglang-$version-py3-none-macosx_13_0_arm64.whl ;;
  "Linux x86_64") sum=ea6cc5d87b033cf0aedfbc8f9549a908cae6c50ac31f1698188fa48a74524b54
    url=59/e3/2a34676370a11c36b7cd04ffb2439c1089c0530cf4b01408c77cf7f8d9c3/ziglang-$version-py3-none-manylinux_2_12_x86_64.manylinux2010_x86_64.musllinux_1_1_x86_64.whl ;;
  *) echo "no pinned Zig for $(uname -sm)" >&2; exit 1 ;;
esac
mkdir -p "$(dirname "$root")"
tmp=$(mktemp -d "$(dirname "$root")/get.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
curl -fsSL "https://files.pythonhosted.org/packages/$url" -o "$tmp/zig.zip"
if command -v sha256sum > /dev/null; then got=$(sha256sum "$tmp/zig.zip"); else got=$(shasum -a 256 "$tmp/zig.zip"); fi
if [ "${got%% *}" != "$sum" ]; then echo "Zig's archive does not match its checksum" >&2; exit 1; fi
unzip -q "$tmp/zig.zip" -d "$tmp/ziglang"
# Another checkout may have been quicker. Then this fails, as its `ziglang` is in the way.
mv "$tmp/ziglang" "$root" 2> /dev/null || [ -x "$root/ziglang/zig" ]
echo "$root/ziglang/zig"
