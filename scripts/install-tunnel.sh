#!/bin/sh
# Run inside a single sudo invocation. All destinations are owned by root.
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
umask 022

fail() {
    printf 'RoutePick: %s\n' "$1" >&2
    exit 1
}

core=$1
destination=$2
tun=$3
uid=${SUDO_UID:?Run the RoutePick installer as the user who will use it}

case "$uid" in ''|*[!0-9]*|0) fail 'Invalid installing user ID.' ;; esac
case "$destination" in /usr/local/lib/routepick/"$uid"/xray-*) ;; *) fail 'Invalid Xray installation path.' ;; esac
case "${destination##*/xray-}" in ''|*[!0-9.]*) fail 'Invalid Xray version in installation path.' ;; esac
[ "$tun" = "$(printf 'rpick%x' "$uid")" ] || fail 'Invalid RoutePick interface name.'

if [ ! -c /dev/net/tun ] && command -v modprobe >/dev/null; then
    modprobe tun || :
fi
if [ ! -c /dev/net/tun ]; then
    fail 'Tunnel requires /dev/net/tun. Enable TUN on the host or use bun run install:local --proxy-only.'
fi

set --
if ! command -v setcap >/dev/null; then set -- "$@" libcap2-bin; fi
if ! command -v setfacl >/dev/null; then set -- "$@" acl; fi
if [ "$#" -gt 0 ]; then
    if ! command -v apt-get >/dev/null; then
        fail 'Tunnel requires setcap and setfacl. Install the libcap and ACL tools for your distribution.'
    fi
    printf 'Installing Linux tunnel prerequisites: %s\n' "$*"
    if ! apt-get install -y --no-install-recommends "$@"; then
        apt-get update && apt-get install -y --no-install-recommends "$@" ||
            fail 'Could not install the Linux tunnel prerequisites with apt-get.'
    fi
    command -v setcap >/dev/null && command -v setfacl >/dev/null ||
        fail 'setcap or setfacl is still unavailable after installing the prerequisites.'
fi

base=/usr/local/lib/routepick
directory=$base/$uid
install -d -m 0755 "$base"
if [ ! -d "$directory" ]; then
    mkdir -m 0700 "$directory" || test -d "$directory"
fi
setfacl -m "u:$uid:rx" "$directory" || fail "Could not grant user $uid access to $directory."

staged=$(mktemp -d "$directory/.install.XXXXXXXX")
rule=
trap 'rm -rf -- "$staged"; if [ -n "$rule" ]; then rm -f -- "$rule"; fi' EXIT
trap 'exit 1' HUP INT TERM
install -m 0755 "$core" "$staged/xray"
setcap cap_net_admin,cap_net_raw=ep "$staged/xray" || fail "Could not set Xray network capabilities in $directory."

if resolvectl=$(command -v resolvectl); then
    sudo=$(command -v sudo)
    # Xray starts resolvectl as a separate process. Only these exact operations
    # on this user's RoutePick interface may run without another password.
    rule=$(mktemp /etc/sudoers.d/.routepick.XXXXXXXX)
    for args in "dns $tun 198.18.0.2" "domain $tun ~." "default-route $tun true" "revert $tun"; do
        printf '#%s ALL=(root) NOPASSWD: %s %s\n' "$uid" "$resolvectl" "$args"
    done > "$rule"
    chmod 0440 "$rule"
    visudo -cf "$rule"
    printf '#!/bin/sh\nexec %s -n -- %s "$@"\n' "$sudo" "$resolvectl" > "$staged/resolvectl"
    chmod 0755 "$staged/resolvectl"
    mv -fT -- "$rule" "/etc/sudoers.d/routepick-$uid"
    mv -fT -- "$staged/resolvectl" "$directory/resolvectl"
fi

mv -fT -- "$staged/xray" "$destination"
