#!/bin/sh
set -eu

[ "$#" -eq 2 ]
architecture=$1
busybox_sha256=$2

case "$architecture" in
    x86_64)
        expected_busybox=9434432b3b184080cacbe77d8976408198a0cafdcb193ed7043be6b1113afac5
        ;;
    aarch64)
        expected_busybox=b6989432104031b25ad2633660a3b2f3f6db6caf46944b215df437e470823194
        ;;
    *) exit 64 ;;
esac
[ "$busybox_sha256" = "$expected_busybox" ]

# This is the sole byte builder for the audit contract.  The Docker build,
# privileged hardener and deterministic tests all execute this exact tracked
# file instead of independently assembling equivalent-looking text.
printf '%s\n' \
    'schema=4' \
    'alpine_index_digest=sha256:25109184c71bdad752c8312a8623239686a9a2071e8825f20acb8f2198c3f659' \
    'alpine_release=3.23.3' \
    'alpine_inventory_sha256=20334dfcd15a5f9b173b75fbed74ca61c923a4128c73370124b3bdb455215bfa' \
    "architecture=$architecture" \
    "busybox_binary_sha256=$busybox_sha256" \
    'busybox_package_version=1.37.0-r31' \
    'user=65534:65534' \
    'busybox_link_count=12' \
    'hardlink_owner=0:0' \
    'hardlink_mode=755' \
    'sh_symlink=/bin/busybox' \
    'apk_database=/lib/apk/db/installed' \
    'directory_ancestry=/,/bin,/etc,/lib,/lib/apk,/lib/apk/db,/usr,/usr/share,/usr/share/diva-qdrant' \
    'directory_owner=0:0' \
    'directory_mode=755' \
    'applets=awk,chown,cp,find,readlink,sh,sha256sum,sort,stat,tr,wc,xargs' \
    'links=awk:hardlink,chown:hardlink,cp:hardlink,find:hardlink,readlink:hardlink,sh:symlink,sha256sum:hardlink,sort:hardlink,stat:hardlink,tr:hardlink,wc:hardlink,xargs:hardlink'
