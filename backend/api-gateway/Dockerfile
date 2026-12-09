FROM haproxy:3.0-alpine@sha256:34cc7d1f6142464d7d2b73e2a1eef7392556dbf304160aef543e513cfd9e5162

ARG HAPROXY_CONFIG=haproxy.cfg
USER root
# CVE-2026-107891: upgrade the pinned Alpine runtime with signed, checksummed APKs.
RUN set -eux; \
    case "$(cat /etc/alpine-release)" in 3.24.*) ;; *) exit 1 ;; esac; \
    arch="$(apk --print-arch)"; \
    case "$arch" in \
      x86_64) musl_sha=e142255d0fa397f14318996bc10378093dcc069dc3dd1b6818c8f28a789c21da; musl_utils_sha=47263d05842c5e12d01e0369e5b5bea51733323501c00ca21968a5102de137ca ;; \
      aarch64) musl_sha=2e17864102278d9049c3a56f1bceed9e8cf287065617e579325123443daed8a5; musl_utils_sha=bb460bdc009e88989bd5adca8a7c8298c339cba99da11c6196c818e042fbaf49 ;; \
      *) exit 1 ;; \
    esac; \
    wget -O /tmp/musl.apk "https://dl-cdn.alpinelinux.org/alpine/v3.24/main/$arch/musl-1.2.6-r3.apk"; \
    echo "$musl_sha  /tmp/musl.apk" | sha256sum -c -; \
    wget -O /tmp/musl-utils.apk "https://dl-cdn.alpinelinux.org/alpine/v3.24/main/$arch/musl-utils-1.2.6-r3.apk"; \
    echo "$musl_utils_sha  /tmp/musl-utils.apk" | sha256sum -c -; \
    apk add --no-network /tmp/musl.apk /tmp/musl-utils.apk; \
    for package in musl musl-utils; do \
      test "$(awk -F: -v package="$package" '$1=="P"{p=($2==package);next} p && $1=="V"{print $2;exit}' /lib/apk/db/installed)" = 1.2.6-r3; \
    done; \
    rm /tmp/musl.apk /tmp/musl-utils.apk
# Bind the ARM and x86 packages independently; the pinned base has old PCRE2 (ARM), zlib
# and OpenSSL 3.5.8-r0. OpenSSL uses the same signed APKs as the Web and API images.
COPY vendor/ /tmp/diva-security/
RUN set -eux; \
    case "$(cat /etc/alpine-release)" in 3.24.*) ;; *) exit 1 ;; esac; \
    arch="$(apk --print-arch)"; \
    case "$arch" in \
      x86_64) package_sha=2919897914820f42a17a8d7d37df310d2dfad1c82ebe5f539cc5c765f916752a; zlib_sha=63aeea03c15a2f9018f81805cfc8aa926bdf5cd68921f22149c2fbb5d0ee9f47; crypto_sha=4d83ddbbfb98473a7a203abcef0388a1ded210d9e08d9605cc3efb1f5904c817; ssl_sha=f854b75592662f5cf4057386deda2af70b88cf24c688ab516c45bb08039534a4 ;; \
      aarch64) package_sha=03efd0b29f7f38deb10a9ccb54f56e19683eb7ac27eb1f347e6dbd2e59ea000d; zlib_sha=1f77a542ac6634761b9fe38d8bdca19b154071dcfa25432e73f2bc8a0740a33f; crypto_sha=98038bb712e8e3e9c89e892760c509c4ae2f48a8052d5a5d10973b69c0379ee2; ssl_sha=48f49e5943321632c10d331fe6b27e4e5340df1573f5ee3a42fbe37b63311dc4 ;; \
      *) exit 1 ;; \
    esac; \
    wget -O /tmp/pcre2.apk "https://dl-cdn.alpinelinux.org/alpine/v3.24/main/$(apk --print-arch)/pcre2-10.49-r0.apk"; \
    echo "$package_sha  /tmp/pcre2.apk" | sha256sum -c -; \
    cp "/tmp/diva-security/$arch/zlib-1.3.2-r1.apk" /tmp/zlib.apk; \
    echo "$zlib_sha  /tmp/zlib.apk" | sha256sum -c -; \
    apk add --no-network /tmp/pcre2.apk /tmp/zlib.apk; \
    test "$(awk '$0=="P:pcre2"{p=1;next} p && /^V:/{print substr($0,3);exit}' /lib/apk/db/installed)" = 10.49-r0; \
    test "$(awk '$0=="P:zlib"{p=1;next} p && /^V:/{print substr($0,3);exit}' /lib/apk/db/installed)" = 1.3.2-r1; \
    rm /tmp/pcre2.apk /tmp/zlib.apk; \
    crypto_apk="/tmp/diva-security/$arch/libcrypto3-3.5.10-r0.apk"; \
    ssl_apk="/tmp/diva-security/$arch/libssl3-3.5.10-r0.apk"; \
    echo "$crypto_sha  $crypto_apk" | sha256sum -c -; \
    echo "$ssl_sha  $ssl_apk" | sha256sum -c -; \
    apk add --no-network "$crypto_apk" "$ssl_apk"; \
    for package in libcrypto3 libssl3; do \
      test "$(awk -F: -v package="$package" '$1=="P"{p=($2==package);next} p && $1=="V"{print $2;exit}' /lib/apk/db/installed)" = 3.5.10-r0; \
    done; \
    rm -r /tmp/diva-security
# CVE-2026-140044: busybox, its /bin/sh package and ssl_client come from one fixed source release.
RUN set -eux; \
    case "$(cat /etc/alpine-release)" in 3.24.*) ;; *) exit 1 ;; esac; \
    arch="$(apk --print-arch)"; \
    case "$arch" in \
      x86_64) busybox_sha=5aa726009dd00e4b0f07cc78b8ed7310c02dd628e2cc093cd8d2af577538b88b; binsh_sha=d07c503fd58968b3246c37a03084f053e58aaa81e7317a89983e603e93c30b8b; ssl_client_sha=4e3079af6bfb7ff406283fca446100744543defdbae4baa61b1787028e4d7739 ;; \
      aarch64) busybox_sha=eaeb4010d202044699cf0d58dcf4359bc05091d30cc32f1697daa984a7ec1d00; binsh_sha=532756e34e7416f67a49a95823a37930657edb122b59c43f4c30488558ad52c5; ssl_client_sha=35ae2327d35ec12592ee3e46718dbcb42cac665ec16a1b0b430c331cd4628a97 ;; \
      *) exit 1 ;; \
    esac; \
    for package in busybox busybox-binsh ssl_client; do \
      wget -O "/tmp/$package.apk" "https://dl-cdn.alpinelinux.org/alpine/v3.24/main/$arch/$package-1.37.0-r32.apk"; \
    done; \
    echo "$busybox_sha  /tmp/busybox.apk" | sha256sum -c -; \
    echo "$binsh_sha  /tmp/busybox-binsh.apk" | sha256sum -c -; \
    echo "$ssl_client_sha  /tmp/ssl_client.apk" | sha256sum -c -; \
    apk add --no-network /tmp/busybox.apk /tmp/busybox-binsh.apk /tmp/ssl_client.apk; \
    for package in busybox busybox-binsh ssl_client; do \
      test "$(awk -F: -v package="$package" '$1=="P"{p=($2==package);next} p && $1=="V"{print $2;exit}' /lib/apk/db/installed)" = 1.37.0-r32; \
    done; \
    rm /tmp/busybox.apk /tmp/busybox-binsh.apk /tmp/ssl_client.apk
RUN apk add --no-cache socat=1.8.1.3-r0
COPY --chown=haproxy:haproxy ${HAPROXY_CONFIG} /usr/local/etc/haproxy/haproxy.cfg
RUN chmod 0644 /usr/local/etc/haproxy/haproxy.cfg

EXPOSE 5000
USER haproxy
RUN GATEWAY_PROXY_KEY=build-time-config-validation-only \
    haproxy -c -f /usr/local/etc/haproxy/haproxy.cfg
