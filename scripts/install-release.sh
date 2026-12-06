#!/bin/sh
set -eu

main() {
    tag=v0.1.0-beta.1
    case "$(uname -s):$(uname -m)" in
        Linux:x86_64) target=linux-x64 ;;
        Linux:aarch64|Linux:arm64) target=linux-arm64 ;;
        Darwin:x86_64) target=darwin-x64 ;;
        Darwin:arm64) target=darwin-arm64 ;;
        *) echo 'RoutePick supports Linux and macOS on x86-64 and ARM64.' >&2; exit 1 ;;
    esac

    bundle="routepick-${tag#v}-$target"
    archive="$bundle.tar.gz"
    release="https://github.com/Jenison4ik/RoutePick/releases/download/$tag"
    temporary=$(mktemp -d "${TMPDIR:-/tmp}/routepick.XXXXXXXX")
    trap 'rm -rf -- "$temporary"' EXIT
    trap 'exit 1' HUP INT TERM
    curl --proto '=https' -fsSL --retry 3 "$release/SHA256SUMS" -o "$temporary/SHA256SUMS"
    awk -v file="$archive" '$2 == file { print; found++ } END { exit found != 1 }' \
        "$temporary/SHA256SUMS" > "$temporary/archive.sha256" || {
        printf 'Missing or duplicate checksum for %s.\n' "$archive" >&2
        exit 1
    }
    printf 'Downloading %s…\n' "$archive"
    curl --proto '=https' -fsSL --retry 3 "$release/$archive" -o "$temporary/$archive"
    if command -v sha256sum >/dev/null 2>&1; then
        (cd -- "$temporary" && sha256sum -c archive.sha256)
    else
        (cd -- "$temporary" && shasum -a 256 -c archive.sha256)
    fi

    tar -xzf "$temporary/$archive" -C "$temporary"
    "$temporary/$bundle/install.sh" "$@"
}

main "$@"
