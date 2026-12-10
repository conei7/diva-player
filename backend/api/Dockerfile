FROM mcr.microsoft.com/dotnet/aspnet:10.0-alpine-extra@sha256:84b15b63c7852525262cc51a5bdd03739fb255c55e42107d8cc314740a83b36a AS base
USER root
RUN dotnet --list-runtimes | grep -F 'Microsoft.AspNetCore.App 10.0.16 ' && \
    dotnet --list-runtimes | grep -F 'Microsoft.NETCore.App 10.0.16 '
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
# Use the same signed OpenSSL packages as the Web image.
COPY vendor/alpine/v3.24/ /tmp/diva-openssl/
RUN set -eux; \
    case "$(cat /etc/alpine-release)" in 3.24.*) ;; *) exit 1 ;; esac; \
    arch="$(apk --print-arch)"; \
    case "$arch" in \
      x86_64) crypto_sha=4d83ddbbfb98473a7a203abcef0388a1ded210d9e08d9605cc3efb1f5904c817; ssl_sha=f854b75592662f5cf4057386deda2af70b88cf24c688ab516c45bb08039534a4 ;; \
      aarch64) crypto_sha=98038bb712e8e3e9c89e892760c509c4ae2f48a8052d5a5d10973b69c0379ee2; ssl_sha=48f49e5943321632c10d331fe6b27e4e5340df1573f5ee3a42fbe37b63311dc4 ;; \
      *) exit 1 ;; \
    esac; \
    crypto_apk="/tmp/diva-openssl/$arch/libcrypto3-3.5.10-r0.apk"; \
    ssl_apk="/tmp/diva-openssl/$arch/libssl3-3.5.10-r0.apk"; \
    echo "$crypto_sha  $crypto_apk" | sha256sum -c -; \
    echo "$ssl_sha  $ssl_apk" | sha256sum -c -; \
    apk add --no-network "$crypto_apk" "$ssl_apk"; \
    rm -r /tmp/diva-openssl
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
# The immutable base predates the Alpine fix for CVE-2026-14456.
RUN apk add --no-cache \
      libcrypto3=3.5.10-r0 \
      libssl3=3.5.10-r0
WORKDIR /app
EXPOSE 5000

FROM mcr.microsoft.com/dotnet/sdk:10.0-alpine@sha256:0294f285d062afacc8b5f6d7febb0cd4ee879320e5585fa15f2f4ebf1feb9ba7 AS build
WORKDIR /src
RUN test "$(dotnet --version)" = "10.0.404"
COPY ["VocadbRecommender/VocadbRecommender.csproj", "VocadbRecommender/packages.lock.json", "VocadbRecommender/"]
RUN dotnet restore "VocadbRecommender/VocadbRecommender.csproj" --locked-mode
COPY . .
WORKDIR "/src/VocadbRecommender"
RUN dotnet build "VocadbRecommender.csproj" -c Release -o /app/build --no-restore

FROM build AS publish
RUN dotnet publish "VocadbRecommender.csproj" -c Release -o /app/publish /p:UseAppHost=false --no-restore

FROM base AS final
WORKDIR /app
COPY --from=publish /app/publish .
RUN mkdir -p /var/cache/diva-player/group-map && chown "$APP_UID:$APP_UID" /var/cache/diva-player/group-map
USER $APP_UID
ENTRYPOINT ["dotnet", "VocadbRecommender.dll"]
