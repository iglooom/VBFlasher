#!/bin/bash
# Hand the gs_usb adapter to the browser, or back to the kernel.
#   sudo ./adapter.sh browser    can0..can2 disappear
#   sudo ./adapter.sh kernel     can0..can2 come back
set -euo pipefail
DRV=/sys/bus/usb/drivers/gs_usb
[ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }
dev=""
for d in /sys/bus/usb/devices/*; do
    [ -f "$d/idVendor" ] || continue
    [ "$(cat "$d/idVendor"):$(cat "$d/idProduct")" = "1d50:606f" ] || continue
    [ -z "$dev" ] || { echo "more than one gs_usb adapter plugged in; leave only one" >&2; exit 1; }
    dev=${d##*/}
done
[ -n "$dev" ] || { echo "no gs_usb adapter (1d50:606f) found" >&2; exit 1; }
ifc="$dev:1.0"
node=$(printf '/dev/bus/usb/%03d/%03d' "$(cat /sys/bus/usb/devices/"$dev"/busnum)" "$(cat /sys/bus/usb/devices/"$dev"/devnum)")
user=${SUDO_USER:?run through sudo, not from a root shell}
case "${1:-}" in
browser)
    [ ! -e "$DRV/$ifc" ] || echo "$ifc" > "$DRV/unbind"
    udevadm settle
    setfacl -m "u:$user:rw" "$node"
    echo "adapter $dev is free for the browser ($node, user $user)"
    ;;
kernel)
    setfacl -x "u:$user" "$node" 2>/dev/null || true
    [ -e "$DRV/$ifc" ] || echo "$ifc" > "$DRV/bind"
    udevadm settle
    # can-up-i leaves channel 2 down on purpose; wait for it, then bring it up.
    for _ in $(seq 1 60); do
        systemctl is-active --quiet can-up-i@can2.service && break
        sleep 0.2
    done
    ip link set can2 up
    ip -br link show type can
    ;;
*) echo "usage: sudo $0 browser|kernel" >&2; exit 2 ;;
esac
