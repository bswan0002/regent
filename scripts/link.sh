#!/bin/sh
# Blood's C compiler (BLOOD_CC) for scripts/npm-package.sh. Clang compiles, as it does for any build.
# Zig links, because it has the system libraries of every target, so one machine makes them all.
# The versions below are the oldest macOS and glibc that a release runs on.
for a; do
  case $a in -c | --version) exec clang "$@" ;; esac
done
n=$#
while [ "$n" -gt 0 ]; do
  a=$1; shift; n=$((n - 1))
  case $a in
    --target=arm64-apple-macosx*) set -- "$@" -target aarch64-macos.15.0 ;;
    --target=x86_64-*-linux-gnu) set -- "$@" -target x86_64-linux-gnu.2.31 ;;
    --target=aarch64-*-linux-gnu) set -- "$@" -target aarch64-linux-gnu.2.31 ;;
    # Zig does not know these. They only scope --as-needed, and choose a relocation format that needs a newer glibc.
    -Wl,--push-state | -Wl,--pop-state | -Wl,-z,nopack-relative-relocs | -Wl,-z,pack-relative-relocs) ;;
    *) set -- "$@" "$a" ;;
  esac
done
exec "$ZIG" cc "$@"
