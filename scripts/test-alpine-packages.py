#!/usr/bin/env python3
"""Tests for scripts/alpine-packages.py and the lock it keeps."""
from __future__ import annotations

import base64
import contextlib
import copy
import gzip
import hashlib
import importlib.util
import io
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent
ROOT = SCRIPTS.parent
spec = importlib.util.spec_from_file_location("alpine_packages", SCRIPTS / "alpine-packages.py")
ap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ap)

# Fixed CVE floors. Removing a package from the lock or pinning an older one must fail here,
# independent of the "minimum" fields in the lock.
REQUIRED = {
    "web": {
        "busybox": "1.37.0-r35", "busybox-binsh": "1.37.0-r35", "ssl_client": "1.37.0-r35",
        "musl": "1.2.6-r3", "musl-utils": "1.2.6-r3", "libcrypto3": "3.5.10-r0", "libssl3": "3.5.10-r0",
        "pcre2": "10.49-r0", "zlib": "1.4-r0", "libexpat": "2.11.0-r0", "libx11": "1.8.14-r0",
        "libxml2": "2.13.9-r5", "libxslt": "1.1.43-r4", "brotli-libs": "1.2.1-r0", "curl": "8.23.0-r0",
        "libcurl": "8.23.0-r0", "libuuid": "2.42.3-r1", "tiff": "4.7.2-r0",
    },
    "api": {
        "busybox": "1.37.0-r35", "busybox-binsh": "1.37.0-r35", "ssl_client": "1.37.0-r35",
        "musl": "1.2.6-r3", "musl-utils": "1.2.6-r3", "libcrypto3": "3.5.10-r0", "libssl3": "3.5.10-r0",
    },
    "gateway": {
        "busybox": "1.37.0-r35", "busybox-binsh": "1.37.0-r35", "ssl_client": "1.37.0-r35",
        "musl": "1.2.6-r3", "musl-utils": "1.2.6-r3", "libcrypto3": "3.5.10-r0", "libssl3": "3.5.10-r0",
        "pcre2": "10.49-r0", "zlib": "1.4-r0", "socat": "1.8.1.3-r0",
    },
    "postgres": {
        "busybox": "1.37.0-r34", "busybox-binsh": "1.37.0-r34", "ssl_client": "1.37.0-r34",
        "musl": "1.2.5-r24", "musl-utils": "1.2.5-r24", "libcrypto3": "3.5.10-r0", "libssl3": "3.5.10-r0",
        "zlib": "1.4-r0", "krb5-libs": "1.22.3-r0", "libxslt": "1.1.43-r4", "libxml2": "2.13.9-r2",
        "libuuid": "2.41.6-r1", "su-exec": "0.3-r0",
    },
    "migrate": {
        "busybox": "1.37.0-r34", "busybox-binsh": "1.37.0-r34", "ssl_client": "1.37.0-r34",
        "musl": "1.2.5-r24", "musl-utils": "1.2.5-r24", "libcrypto3": "3.5.10-r0", "libssl3": "3.5.10-r0",
        "zlib": "1.4-r0", "postgresql16-client": "16.16-r0",
    },
    "qdrant-audit": {"busybox": "1.37.0-r34", "busybox-binsh": "1.37.0-r34", "musl": "1.2.5-r24"},
}
# The v3.23 images install exactly what they installed before their APKs were vendored: the
# names and versions their Dockerfiles pinned, and for migrate the dependencies of
# postgresql16-client that alpine:3.23.3 lacks (24 packages with the base's 16). A change here
# changes the stateful images and needs the owner's review.
STATEFUL_PACKAGES = {
    "postgres": {
        "busybox": "1.37.0-r34", "busybox-binsh": "1.37.0-r34", "krb5-libs": "1.22.5-r0", "libcrypto3": "3.5.10-r0",
        "libssl3": "3.5.10-r0", "libuuid": "2.41.6-r1", "libxml2": "2.13.9-r2", "libxslt": "1.1.43-r4",
        "musl": "1.2.5-r24", "musl-utils": "1.2.5-r24", "ssl_client": "1.37.0-r34", "su-exec": "0.3-r0", "zlib": "1.4-r0",
    },
    "migrate": {
        "busybox": "1.37.0-r34", "busybox-binsh": "1.37.0-r34", "libcrypto3": "3.5.10-r0",
        "libncursesw": "6.5_p20251123-r0", "libpq": "18.7-r0", "libssl3": "3.5.10-r0", "lz4-libs": "1.10.0-r0",
        "musl": "1.2.5-r24", "musl-utils": "1.2.5-r24", "ncurses-terminfo-base": "6.5_p20251123-r0",
        "postgresql-common": "1.2-r2", "postgresql16-client": "16.16-r0", "readline": "8.3.1-r0",
        "ssl_client": "1.37.0-r34", "zlib": "1.4-r0", "zstd-libs": "1.6.0-r1",
    },
    "qdrant-audit": {"busybox": "1.37.0-r34", "busybox-binsh": "1.37.0-r34", "musl": "1.2.5-r24"},
}
# The SHA-256 that Dockerfile.pgvector, Dockerfile.migrate and the Qdrant audit stage pinned
# for their downloads before the APKs moved into the repository: (aarch64, x86_64). busybox,
# busybox-binsh, ssl_client (1.37.0-r34, CVE-2026-38754 and CVE-2026-124747) and krb5-libs
# (1.22.5-r0) were later bumped with alpine-packages.py bump, which checked them against the
# official index.
DOCKERFILE_PINS = {
    "musl": ("d7043c549029c98d438e9bc94213b006e5c88540eb58d1f5b0f0d1d56dbf9c98",
             "d49d703392f1a6d2fe822db1b57e61735063077e1ad846d5f40d79fe507ec727"),
    "musl-utils": ("df4a9a4bb81a76af36779d2c5ef28ac5a1778670788bb4cd152def522904df8f",
                   "ee9a8106067ead36b8930f5ccdb3e515574871ac8e07f88cc7bab7049effc945"),
    "libcrypto3": ("233e91c5384879545d29a74188591e6e8022936715703ca5bbb39035ef821650",
                   "e36330f81a5177dcb9d77d14ea8a19563269a45d5bf7e8f8b6f4d54d4a51f86f"),
    "libssl3": ("ff7acc47c314b825b88f64b9dcbb79fa59d679bca04a27bb311412adb9b0863b",
                "789b9a61675f4c0318818a892b3d5764837d3e9d72683cd86b92d392385c4fa3"),
    "zlib": ("c9bc3c75104ffba5785277b38eb83bf90ea83539e3bb26c617864fb78dcb4462",
             "22ff5ae6b704ac1786d6565dcb3f5dde489e44a5038297a565382b76f656ee08"),
    "krb5-libs": ("56b0f65336480b55ad2d638b108cdcec54f0aba82107b79243d3f358173c9de4",
                  "094a628d0b12a9770aad1aca555e9f50da479995fbf07fdccd9978e90ad65ea3"),
    "libxslt": ("25bbedc83e8cc4bcfbf3b8ec7f5cea9d732f0a9c0cc193558952d44b379c07b2",
                "0469e5c1ebc5f9d07c260f403b8bc7faaf65f8672a1f113fda9d34ab5b6701a0"),
    "busybox": ("1bb067732f47015db667dea7150e42e2162d8310151331e45d2f869ed56b8752",
                "fa7fad070289ba79cc3c776f0f4155213a9dc004832ffea9bb8a780ca37ed163"),
    "busybox-binsh": ("ecc2e1a7b5f84718d6dd61f15d67f10cf01ab744d97372500dc74931e88f07b8",
                      "c05e9ff1e83dcaafa69e8b2cddd20d14333efd261b21942cd25eae91b73c6ec4"),
    "ssl_client": ("882c7a4eb35c98871f40844d44968e25d9a39118f87c5d061aad99d9e472af04",
                   "3b9f089cdf83b7191dd3f78ddfdc164d9e2f877df08948b712d91a95c2badc26"),
    "libxml2": ("f21b68c3f42e80886c16777fd9b7a83ddff96ea6c31a60db90f3c52f4936766d",
                "53cd72242e178e4887431abaf6c04f21307f406d578781f290f691569e8c7f0a"),
}
PINNED_BY = {
    "postgres": {"musl", "musl-utils", "libcrypto3", "libssl3", "zlib", "krb5-libs", "libxslt", "busybox",
                 "busybox-binsh", "ssl_client", "libxml2"},
    "migrate": {"musl", "musl-utils", "libcrypto3", "libssl3", "zlib", "busybox", "busybox-binsh", "ssl_client"},
    "qdrant-audit": {"musl", "busybox", "busybox-binsh"},
}
PGVECTOR_ARCHIVE = "backend/database/vendor/pgvector/pgvector-8ee86c96f0fd72390f890aa8a336fda6d3ab4c6c.tar.gz"
PGVECTOR_ARCHIVE_SHA256 = "d076a3098010905fd60256649327809651f6288327db6413f0938305f62ea299"
COMMIT_A = "a" * 40
COMMIT_B = "b" * 40


def tar_bytes(members: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as archive:
        for name, data in members.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


def targz(members: dict[str, bytes]) -> bytes:
    return gzip.compress(tar_bytes(members), mtime=0)


def fake_apk(name: str, version: str, arch: str, origin: str, license_expression: str, commit: str, salt: str = "") -> bytes:
    pkginfo = (f"# Generated by abuild\npkgname = {name}\npkgver = {version}\narch = {arch}\n"
               f"origin = {origin}\nlicense = {license_expression}\ncommit = {commit}\n").encode()
    return (gzip.compress(f"signature {name}".encode(), mtime=0)
            + gzip.compress(tar_bytes({".PKGINFO": pkginfo}), mtime=0)
            + gzip.compress(f"data {name} {version} {arch} {salt}".encode(), mtime=0))


class FakeNet:
    """The official Alpine mirror, distfiles and aports, served from a dict."""

    def __init__(self):
        self.files: dict[str, bytes] = {}
        self.requests: list[str] = []

    def __call__(self, url: str) -> bytes:
        self.requests.append(url)
        if not url.startswith(ap.ALLOWED_PREFIXES):
            raise ap.LockError(f"refusing to fetch from {url}")
        if url not in self.files:
            raise OSError(f"404 {url}")
        return self.files[url]

    def index(self, packages: dict[str, tuple], bad=frozenset(), arch_versions=None, liar=frozenset(),
              repository: str = "main") -> None:
        """packages: name -> (version, origin, license, commit). The other repository's index stays as it is."""
        for arch in ap.ARCHITECTURES:
            entries = []
            for name, (version, origin, license_expression, commit) in packages.items():
                version = (arch_versions or {}).get((name, arch), version)
                data = fake_apk(name, version, arch, origin, license_expression, commit)
                if (name, arch) in liar:
                    data = fake_apk(name, version, arch, origin, "Proprietary", commit)
                checksum = "Q1" + base64.b64encode(hashlib.sha1(ap.gzip_members(data)[1]).digest()).decode()
                entries.append(f"C:{checksum}\nP:{name}\nV:{version}\nS:{len(data)}\no:{origin}\nL:{license_expression}\nc:{commit}\n")
                served = fake_apk(name, version, arch, origin, license_expression, commit, salt="tampered") if (name, arch) in bad else data
                self.files[f"{ap.OFFICIAL_MIRROR}/v3.24/{repository}/{arch}/{name}-{version}.apk"] = served
            self.files[f"{ap.OFFICIAL_MIRROR}/v3.24/{repository}/{arch}/APKINDEX.tar.gz"] = targz({"APKINDEX": "\n".join(entries).encode()})
            community = f"{ap.OFFICIAL_MIRROR}/v3.24/community/{arch}/APKINDEX.tar.gz"
            self.files.setdefault(community, targz({"APKINDEX": b""}))

    def source(self, origin: str, version: str, commit: str, extra: dict[str, bytes] | None = None,
               bad_distfile: bool = False, apkbuild_version: str | None = None, license_file: bool = True,
               repository: str = "main") -> None:
        pkgver, _, pkgrel = (apkbuild_version or version).rpartition("-r")
        top = f"{origin}-{pkgver}"
        upstream = {f"{top}/src/main.c": b"int main(void) { return 0; }\n", f"{top}/README": b"readme\n"}
        if license_file:
            upstream[f"{top}/COPYING"] = f"license of {origin} {pkgver}\n".encode()
        tarball = targz(upstream)
        patch = f"patch for {origin}".encode()
        sums = "".join(f"{hashlib.sha512(data).hexdigest()}  {name}\n"
                       for name, data in ((f"{origin}-{pkgver}.tar.gz", tarball), ("fix.patch", patch)))
        apkbuild = f'pkgname={origin}\npkgver={pkgver}\npkgrel={pkgrel}\nsource="..."\nsha512sums="\n{sums}"\n'.encode()
        prefix = f"aports-{commit}-{repository}-{origin}"
        members = {f"{prefix}/{repository}/{origin}/APKBUILD": apkbuild, f"{prefix}/{repository}/{origin}/fix.patch": patch,
                   **(extra or {})}
        self.files[f"{ap.APORTS}/{commit}/aports-{commit}.tar.gz?path={repository}/{origin}"] = targz(members)
        self.files[f"{ap.DISTFILES}/v3.24/{origin}-{pkgver}.tar.gz"] = tarball + (b"x" if bad_distfile else b"")


FOO = ("1.0.0-r0", "foo", "MIT", COMMIT_A)
BAR = ("2.0-r1", "bar", "GPL-2.0-only", COMMIT_A)
BAZ = ("3.0_p20250101-r0", "baz", "LGPL-2.1-or-later", COMMIT_B)
QUX = ("1.0-r0", "qux", "MIT", COMMIT_B)


class Fixture:
    """A one-image repository with an MIT package (foo) and a GPL package (bar)."""

    def __init__(self, base: Path):
        self.root = base / "repo"
        self.vendor = self.root / "vendor/alpine/v3.24"
        self.vendor.mkdir(parents=True)
        (self.root / "Dockerfile").write_text(f"FROM alpine\nUSER root\n{ap.BEGIN}\n{ap.END}\nCMD [\"true\"]\n", encoding="utf-8")
        self.net = FakeNet()
        self.lock = {"schema": 1, "mirror": ap.OFFICIAL_MIRROR, "sources": {}, "licenses": {}, "images": {"demo": {
            "dockerfile": "Dockerfile", "context": ".", "vendor": "vendor/alpine/v3.24", "alpine": "3.24",
            "render": "mount", "packages": {}, "retained": {}}}}
        for name, spec_ in (("foo", FOO), ("bar", BAR)):
            self.pin(name, *spec_)
            self.net.source(spec_[1], spec_[0], spec_[3])
        self.save()
        self.assert_fill(["v3.24/bar-2.0-r1", "v3.24/foo-1.0.0-r0"])
        ap.write(self.root, self.load())
        self.serve(foo=FOO, bar=BAR)
        self.net.requests.clear()

    def pin(self, name: str, version: str, origin: str, license_expression: str, commit: str) -> None:
        digests = {}
        for arch in ap.ARCHITECTURES:
            data = fake_apk(name, version, arch, origin, license_expression, commit)
            digests[arch] = hashlib.sha256(data).hexdigest()
            (self.vendor / arch).mkdir(parents=True, exist_ok=True)
            (self.vendor / arch / f"{name}-{version}.apk").write_bytes(data)
        self.lock["images"]["demo"]["packages"][name] = {
            "repository": "main", "version": version, "origin": origin, "license": license_expression,
            "minimum": version, "sha256": digests}

    def save(self, lock: dict | None = None) -> None:
        ap.save_lock(self.root, lock or self.lock)

    def assert_fill(self, expected: list[str]) -> None:
        lock = ap.load_lock(self.root, complete=False)
        added = ap.fill(self.root, lock, self.net)
        assert added == expected, added
        ap.save_lock(self.root, lock)

    def serve(self, **packages) -> None:
        self.net.index(packages)

    def load(self) -> dict:
        return ap.load_lock(self.root)

    def bump(self, *names: str) -> list[str]:
        lock = self.load()
        changes = ap.bump(self.root, lock, set(names), self.net)
        ap.save_lock(self.root, lock)
        ap.write(self.root, lock)
        return changes

    def add(self, *specs: str) -> list[str]:
        lock = ap.load_lock(self.root, complete=False)
        changes = ap.add(self.root, lock, "demo", list(specs), self.net)
        ap.save_lock(self.root, lock)
        ap.write(self.root, lock)
        return changes

    def update_image(self, **changes) -> None:
        lock = self.load()
        lock["images"]["demo"].update(changes)
        self.save(lock)
        ap.write(self.root, self.load())

    def snapshot(self) -> dict[str, bytes]:
        return {path.relative_to(self.root).as_posix(): path.read_bytes() for path in self.root.rglob("*") if path.is_file()}


class RepositoryLockTest(unittest.TestCase):
    def test_lock_list_dockerfiles_vendor_sources_and_licenses_agree(self):
        result = subprocess.run([sys.executable, "-B", str(SCRIPTS / "alpine-packages.py"), "check"],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_required_packages_meet_their_floors(self):
        lock = ap.load_lock(ROOT)
        self.assertEqual(set(lock["images"]), set(REQUIRED))
        for image_name, floors in REQUIRED.items():
            packages = lock["images"][image_name]["packages"]
            for name, floor in floors.items():
                self.assertIn(name, packages, f"{image_name} must pin {name}")
                self.assertGreaterEqual(ap.version_key(packages[name]["version"]), ap.version_key(floor),
                                        f"{image_name} {name} must be at least {floor}")

    def test_every_package_ships_license_files_and_copyleft_ones_their_source(self):
        lock = ap.load_lock(ROOT)
        copyleft = set()
        for image in lock["images"].values():
            for name, package in image["packages"].items():
                key = ap.origin_key(image, package)
                self.assertTrue(lock["licenses"][key]["files"], key)
                if ap.needs_source(package["license"]):
                    copyleft.add(name)
                    files = lock["sources"][key]["files"]
                    self.assertIn("APKBUILD", files)
                    self.assertTrue(any(name.endswith(ap.ARCHIVE_SUFFIXES) for name in files), files)
        self.assertTrue({"busybox", "busybox-binsh", "ssl_client", "socat", "musl-utils", "readline", "lz4-libs",
                         "zstd-libs"} <= copyleft)
        # postgresql-common has no upstream archive: its aports files, whose APKBUILD states MIT, are kept.
        self.assertIn("APKBUILD", lock["licenses"]["v3.23/postgresql-common-1.2-r2"]["files"])

    def test_images_build_from_the_expected_vendor_folders(self):
        lock = ap.load_lock(ROOT)
        self.assertEqual({name: (image["dockerfile"], image["vendor"], image["render"])
                          for name, image in lock["images"].items()}, {
            "web": ("Dockerfile.web", "vendor/alpine/v3.24", "mount"),
            "api": ("backend/api/Dockerfile", "backend/api/vendor/alpine/v3.24", "mount"),
            "gateway": ("backend/api-gateway/Dockerfile", "backend/api-gateway/vendor", "mount"),
            "postgres": ("backend/database/Dockerfile.pgvector", "backend/database/vendor/alpine/v3.23/postgres", "copy"),
            "migrate": ("backend/database/Dockerfile.migrate", "backend/database/vendor/alpine/v3.23/migrate", "copy"),
            "qdrant-audit": ("backend/qdrant/Dockerfile", "backend/qdrant/vendor", "copy"),
        })
        for context in ("backend/api-gateway", "backend/database", "backend/qdrant"):
            dockerignore = (ROOT / context / ".dockerignore").read_text(encoding="utf-8").split()
            self.assertIn("!vendor/", dockerignore, context)
            self.assertNotIn("vendor/**", dockerignore, context)
        root_ignore = [line.strip() for line in (ROOT / ".dockerignore").read_text(encoding="utf-8").splitlines()]
        self.assertIn(ap.SOURCE_ROOT, root_ignore)
        self.assertIn(ap.LICENSE_ROOT, root_ignore)
        for pattern in root_ignore:
            self.assertNotIn(pattern, {"vendor", "vendor/", "vendor/alpine", "vendor/alpine/v3.24", "*.list"})
        attributes = (ROOT / ".gitattributes").read_text(encoding="utf-8").splitlines()
        self.assertIn(f"{ap.SOURCE_ROOT}/** -text", attributes)
        self.assertIn(f"{ap.LICENSE_ROOT}/** -text", attributes)
        self.assertIn("*.apk binary", attributes)

    def test_stateful_build_contexts_hold_only_pinned_vendor_files(self):
        # Two images share backend/database, so check covers each vendor folder but not their
        # parent. Nothing else may sit under vendor/ in the stateful build contexts.
        lock = ap.load_lock(ROOT)
        expected = {PGVECTOR_ARCHIVE}
        for name in STATEFUL_PACKAGES:
            image = lock["images"][name]
            expected.add(f"{image['vendor']}/{ap.LIST_NAME}")
            for package_name, package in image["packages"].items():
                for arch in ap.ARCHITECTURES:
                    expected.add(f"{image['vendor']}/{arch}/{ap.apk_name(package_name, package['version'])}")
        present = {path.relative_to(ROOT).as_posix() for context in ("backend/database", "backend/qdrant")
                   for path in (ROOT / context / "vendor").rglob("*") if path.is_file()}
        self.assertEqual(present, expected)
        self.assertEqual(ap.sha256((ROOT / PGVECTOR_ARCHIVE).read_bytes()), PGVECTOR_ARCHIVE_SHA256)

    def test_rendered_block_installs_only_checked_vendored_files(self):
        block = ap.render_block(ROOT, ap.load_lock(ROOT)["images"]["web"])
        self.assertIn("RUN --mount=type=bind,source=vendor/alpine/v3.24,target=/tmp/diva-apk-vendor", block)
        # The APKs are mounted, not copied, so no image layer keeps them.
        self.assertNotIn("COPY", block)
        self.assertIn('echo "$sha256  $apk_file" | sha256sum -c -;', block)
        self.assertIn("apk add --no-network /tmp/diva-apk/install/*.apk;", block)
        self.assertNotIn("wget", block)
        self.assertNotIn("https://", block)
        self.assertNotIn("--allow-untrusted", block)
        self.assertLess(block.index("sha256sum -c -"), block.index("apk add --no-network"))

    def test_stateful_images_copy_their_apks_for_the_classic_builder(self):
        # The SBC builds PostgreSQL, migrate and Qdrant with DOCKER_BUILDKIT=0, which has no RUN --mount.
        lock = ap.load_lock(ROOT)
        for name, (copy_line, install, database) in {
            "postgres": ("COPY vendor/alpine/v3.23/postgres/ /tmp/diva-apk/",
                         "    apk add --no-network /tmp/diva-apk/install/*.apk; \\", "/lib/apk/db/installed"),
            "migrate": ("COPY vendor/alpine/v3.23/migrate/ /tmp/diva-apk/",
                        "    apk add --no-network /tmp/diva-apk/install/*.apk; \\", "/lib/apk/db/installed"),
            "qdrant-audit": ("COPY vendor/ /tmp/diva-apk/",
                             "    apk --root /opt/diva-audit-root --keys-dir /etc/apk/keys --initdb --no-network --no-cache "
                             "--no-scripts add \\\n      /tmp/diva-apk/install/*.apk; \\",
                             "/opt/diva-audit-root/lib/apk/db/installed"),
        }.items():
            with self.subTest(name):
                image = lock["images"][name]
                block = ap.render_block(ROOT, image)
                lines = block.splitlines()
                self.assertEqual(lines[lines.index(copy_line) + 1], "RUN set -eux; \\")
                self.assertEqual([line for line in lines if line.startswith("COPY")], [copy_line])
                self.assertNotIn("--mount", block)
                self.assertIn('    case "$(cat /etc/alpine-release)" in 3.23.*) ;; *) exit 1 ;; esac; \\', lines)
                self.assertIn(install, block)
                self.assertIn(f"{database})\" = \"$version\"; \\", block)
                self.assertEqual(lines[-2:], ["    rm -r /tmp/diva-apk", ap.END])
                self.assertLess(block.index("sha256sum -c -"), block.index(install))
                for forbidden in ("wget", "https://", "--allow-untrusted", "--repositor"):
                    self.assertNotIn(forbidden, block)
                dockerfile = ap.read_text(ROOT / image["dockerfile"])
                self.assertEqual(dockerfile.count(block), 1)

    def test_stateful_images_install_exactly_their_previous_packages(self):
        lock = ap.load_lock(ROOT)
        for name, packages in STATEFUL_PACKAGES.items():
            image = lock["images"][name]
            self.assertEqual(image["alpine"], "3.23")
            self.assertEqual({package: entry["version"] for package, entry in image["packages"].items()}, packages, name)
            self.assertEqual(image["retained"], {})
        self.assertEqual(lock["images"]["qdrant-audit"]["root"], "/opt/diva-audit-root")

    def test_stateful_apks_keep_the_hashes_their_dockerfiles_pinned(self):
        lock = ap.load_lock(ROOT)
        for image_name, names in PINNED_BY.items():
            packages = lock["images"][image_name]["packages"]
            for name in names:
                aarch64, x86_64 = DOCKERFILE_PINS[name]
                self.assertEqual(packages[name]["sha256"], {"aarch64": aarch64, "x86_64": x86_64}, f"{image_name}/{name}")

    def test_pgvector_build_tools_stay_unbundled_and_pinned(self):
        unbundled = ap.load_lock(ROOT)["images"]["postgres"]["unbundled"]
        self.assertEqual((unbundled["stage"], unbundled["packages"]),
                         ("pgvector-builder", {"build-base": "0.5-r3", "postgresql16-dev": "16.16-r0"}))


class VersionTest(unittest.TestCase):
    def test_order(self):
        ordered = ["1.0_alpha1-r0", "1.0_beta1-r0", "1.0_pre1-r0", "1.0_rc1-r0", "1.0-r0", "1.0_p1-r0", "1.0_p2-r0",
                   "1.0.1-r0", "1.2.6-r2", "1.2.6-r3", "1.2.6a-r0", "1.2.7-r0", "1.10.0-r0", "6.5-r0",
                   "6.5_p20251123-r0", "6.5_p20251124-r0", "10.49-r0"]
        self.assertEqual(sorted(reversed(ordered), key=ap.version_key), ordered)

    def test_unsupported_formats_fail(self):
        for version in ("1.2.6", "1.2.6_x1-r0", "1.2.6_p1", "1.2.6-r", "v1.2-r0", "1.2.6-r1 ", "1.2.6_-r0p"):
            with self.assertRaises(ap.LockError):
                ap.version_key(version)

    def test_copyleft_detection(self):
        for expression in ("GPL-2.0-only", "LGPL-2.1-or-later", "AGPL-3.0-only", "MIT AND BSD-2-Clause AND GPL-2.0-or-later",
                           "GPL-2.0-only WITH OpenSSL-Exception", "BSD-3-Clause OR GPL-2.0-or-later"):
            self.assertTrue(ap.needs_source(expression), expression)
        for expression in ("MIT", "Apache-2.0", "BSD-3-Clause", "curl", "libtiff", "Zlib", "X11", "PostgreSQL"):
            self.assertFalse(ap.needs_source(expression), expression)


class IndexTest(unittest.TestCase):
    def test_a_name_listed_twice_is_refused_only_when_used(self):
        index = ap.parse_index(targz({"APKINDEX": b"P:dup\nV:1-r0\n\nP:dup\nV:2-r0\n\nP:one\nV:1-r0\n"}))
        self.assertEqual(index.get("one")["V"], "1-r0")
        self.assertIsNone(index.get("missing"))
        self.assertIn("dup", index)
        with self.assertRaisesRegex(ap.LockError, "lists dup twice"):
            index.get("dup")


class ExtractLicensesTest(unittest.TestCase):
    def test_license_files_near_the_top_are_kept(self):
        archive = targz({
            "pkg-1.0/COPYING": b"gpl", "pkg-1.0/LICENCE.md": b"bsd", "pkg-1.0/Copyright": b"mit",
            "pkg-1.0/lib/COPYING.LIB": b"lgpl", "pkg-1.0/Documentation/licenses/COPYING.MIT": b"mit",
            "pkg-1.0/LICENSES/Apache-2.0.txt": b"apache", "pkg-1.0/src/license.c": b"code",
            "pkg-1.0/a/b/c/LICENSE": b"too deep", "pkg-1.0/README": b"readme", "COPYING": b"no top folder",
        })
        found = ap.extract_licenses("pkg", {"pkg-1.0.tar.gz": archive, "fix.patch": b"patch"})
        self.assertEqual(sorted(found), ["pkg-1.0/COPYING", "pkg-1.0/Copyright", "pkg-1.0/Documentation/licenses/COPYING.MIT",
                                         "pkg-1.0/LICENCE.md", "pkg-1.0/LICENSES/Apache-2.0.txt", "pkg-1.0/lib/COPYING.LIB"])

    def test_an_archive_without_license_files_fails(self):
        with self.assertRaisesRegex(ap.LockError, "no license file"):
            ap.extract_licenses("pkg", {"pkg-1.0.tar.gz": targz({"pkg-1.0/README": b"x"}), "COPYING": b"not in an archive"})

    def test_a_package_without_upstream_archive_keeps_its_aports_files(self):
        files = {"APKBUILD": b'license="MIT"\n', "tool.sh": b"#!/bin/sh\n"}
        self.assertEqual(ap.extract_licenses("pkg", files), files)
        for refused in ({"tool.sh": b"x"}, {"APKBUILD": b"x", "big.bin": b"x" * (ap.APORTS_ONLY_LIMIT + 1)}):
            with self.assertRaisesRegex(ap.LockError, "no upstream archive"):
                ap.extract_licenses("pkg", refused)


class FixtureTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.fixture = Fixture(Path(self.temp.name))
        self.root = self.fixture.root
        self.net = self.fixture.net

    def tearDown(self):
        self.temp.cleanup()

    def problems(self) -> str:
        return "\n".join(ap.check(self.root, self.fixture.load()))

    def assert_bump_fails_untouched(self, message: str, *names: str):
        before = self.fixture.snapshot()
        with self.assertRaisesRegex(ap.LockError, message):
            self.fixture.bump(*names)
        self.assertEqual(self.fixture.snapshot(), before)

    def assert_add_fails_untouched(self, message: str, *specs: str):
        before = self.fixture.snapshot()
        with self.assertRaisesRegex(ap.LockError, message):
            self.fixture.add(*specs)
        self.assertEqual(self.fixture.snapshot(), before)


class BumpTest(FixtureTest):
    def test_fixture_starts_clean_and_bump_without_news_changes_nothing(self):
        self.assertEqual(self.problems(), "")
        before = self.fixture.snapshot()
        self.assertEqual(self.fixture.bump(), [])
        self.assertEqual(self.fixture.snapshot(), before)

    def test_package_moves_forward_with_its_license_and_keeps_the_old_files(self):
        self.fixture.serve(foo=("1.0.1-r0", "foo", "MIT", COMMIT_B), bar=BAR)
        self.net.source("foo", "1.0.1-r0", COMMIT_B)
        old = {arch: ap.sha256((self.fixture.vendor / arch / "foo-1.0.0-r0.apk").read_bytes()) for arch in ap.ARCHITECTURES}
        self.assertEqual(self.fixture.bump(), ["demo: foo 1.0.0-r0 -> 1.0.1-r0"])
        lock = self.fixture.load()
        foo = lock["images"]["demo"]["packages"]["foo"]
        self.assertEqual((foo["version"], foo["minimum"]), ("1.0.1-r0", "1.0.0-r0"))
        for arch in ap.ARCHITECTURES:
            data = (self.fixture.vendor / arch / "foo-1.0.1-r0.apk").read_bytes()
            self.assertEqual(foo["sha256"][arch], ap.sha256(data))
            self.assertEqual(lock["images"]["demo"]["retained"][f"{arch}/foo-1.0.0-r0.apk"], old[arch])
        self.assertEqual(set(lock["licenses"]), {"v3.24/foo-1.0.0-r0", "v3.24/foo-1.0.1-r0", "v3.24/bar-2.0-r1"})
        self.assertEqual(lock["licenses"]["v3.24/foo-1.0.1-r0"]["commit"], COMMIT_B)
        self.assertEqual((self.root / ap.LICENSE_ROOT / "v3.24/foo-1.0.1-r0/foo-1.0.1/COPYING").read_bytes(), b"license of foo 1.0.1\n")
        self.assertNotIn("v3.24/foo-1.0.1-r0", lock["sources"])
        listing = (self.fixture.vendor / ap.LIST_NAME).read_text(encoding="utf-8")
        self.assertIn(f"x86_64 foo 1.0.1-r0 {foo['sha256']['x86_64']}\n", listing)
        self.assertEqual(self.problems(), "")

    def test_copyleft_package_brings_its_new_source_and_keeps_the_old_one(self):
        self.fixture.serve(foo=FOO, bar=("2.0-r2", "bar", "GPL-2.0-only", COMMIT_B))
        self.net.source("bar", "2.0-r2", COMMIT_B)
        self.assertEqual(self.fixture.bump("bar"), ["demo: bar 2.0-r1 -> 2.0-r2"])
        lock = self.fixture.load()
        self.assertEqual(set(lock["sources"]), {"v3.24/bar-2.0-r1", "v3.24/bar-2.0-r2"})
        self.assertEqual(lock["sources"]["v3.24/bar-2.0-r2"]["commit"], COMMIT_B)
        source = self.root / ap.SOURCE_ROOT / "v3.24/bar-2.0-r2"
        self.assertEqual(sorted(path.name for path in source.iterdir()), ["APKBUILD", "bar-2.0.tar.gz", "fix.patch"])
        self.assertIn("v3.24/bar-2.0-r2", lock["licenses"])
        self.assertEqual(self.problems(), "")

    def test_license_turning_copyleft_fetches_the_source(self):
        self.fixture.serve(foo=("1.0.1-r0", "foo", "MIT OR GPL-2.0-or-later", COMMIT_B), bar=BAR)
        self.net.source("foo", "1.0.1-r0", COMMIT_B)
        self.assertEqual(self.fixture.bump("foo"), ["demo: foo 1.0.0-r0 -> 1.0.1-r0"])
        lock = self.fixture.load()
        self.assertEqual(lock["images"]["demo"]["packages"]["foo"]["license"], "MIT OR GPL-2.0-or-later")
        self.assertIn("v3.24/foo-1.0.1-r0", lock["sources"])
        self.assertNotIn("v3.24/foo-1.0.0-r0", lock["sources"])
        self.assertEqual(self.problems(), "")

    def test_another_build_of_the_pinned_version_is_refused(self):
        self.fixture.serve(foo=("1.0.0-r0", "foo", "MIT OR GPL-2.0-or-later", COMMIT_B), bar=BAR)
        self.net.source("foo", "1.0.0-r0", COMMIT_B)
        self.assert_bump_fails_untouched("another build of 1.0.0-r0", "foo")

    def test_download_that_differs_from_the_index_is_rejected(self):
        self.net.index({"foo": ("1.0.1-r0", "foo", "MIT", COMMIT_B), "bar": BAR}, bad={("foo", "aarch64")})
        self.net.source("foo", "1.0.1-r0", COMMIT_B)
        self.assert_bump_fails_untouched("does not match the size and checksum")

    def test_apk_that_describes_itself_differently_is_rejected(self):
        self.net.index({"foo": ("1.0.1-r0", "foo", "MIT", COMMIT_B), "bar": BAR}, liar={("foo", "x86_64")})
        self.net.source("foo", "1.0.1-r0", COMMIT_B)
        self.assert_bump_fails_untouched("describes itself differently")

    def test_architectures_must_agree(self):
        self.net.index({"foo": ("1.0.1-r0", "foo", "MIT", COMMIT_B), "bar": BAR}, arch_versions={("foo", "aarch64"): "1.0.0-r0"})
        self.assert_bump_fails_untouched("disagree")

    def test_downgrade_is_refused(self):
        self.fixture.serve(foo=("0.9.0-r0", "foo", "MIT", COMMIT_A), bar=BAR)
        self.assert_bump_fails_untouched("older than the pinned")

    def test_package_missing_from_index_is_refused(self):
        self.fixture.serve(bar=BAR)
        self.assert_bump_fails_untouched("not in the v3.24 main index")

    def test_unknown_package_name_is_refused(self):
        self.assert_bump_fails_untouched("no image pins", "baz")

    def test_source_and_license_failures_leave_the_repository_untouched(self):
        cases = {
            "builds 2.0-r1, not 2.0-r2": dict(apkbuild_version="2.0-r1"),
            "does not match the APKBUILD's SHA-512": dict(bad_distfile=True),
            "unexpected aports entry": dict(extra={f"aports-{COMMIT_B}-main-bar/main/bar/../../evil": b"x"}),
            "no license file found": dict(license_file=False),
        }
        for message, options in cases.items():
            with self.subTest(message):
                self.fixture.serve(foo=FOO, bar=("2.0-r2", "bar", "GPL-2.0-only", COMMIT_B))
                self.net.source("bar", "2.0-r2", COMMIT_B, **options)
                self.assert_bump_fails_untouched(message, "bar")

    def test_missing_commit_is_refused(self):
        self.fixture.serve(foo=("1.0.1-r0", "foo", "MIT", ""), bar=BAR)
        self.assert_bump_fails_untouched("no aports commit is known", "foo")

    def test_only_official_alpine_hosts_are_fetched(self):
        for url in ("https://example.com/alpine/v3.24/main/x86_64/APKINDEX.tar.gz", "file:///etc/passwd",
                    "https://dl-cdn.alpinelinux.org.example.com/alpine/x"):
            with self.subTest(url), self.assertRaisesRegex(ap.LockError, "refusing"):
                ap.fetch(url)


class AddTest(FixtureTest):
    def serve_new(self, baz=BAZ, **options) -> None:
        self.fixture.serve(foo=FOO, bar=BAR, baz=baz)
        self.net.index({"qux": QUX}, repository="community")
        self.net.source("baz", baz[0], baz[3], **options)
        self.net.source("qux", QUX[0], QUX[3], repository="community")

    def test_new_packages_are_pinned_at_the_index_version_with_license_and_source(self):
        self.serve_new()
        self.assertEqual(self.fixture.add("qux=1.0-r0", "baz=3.0_p20250101-r0"),
                         ["demo: baz 3.0_p20250101-r0", "demo: qux 1.0-r0"])
        lock = self.fixture.load()
        packages = lock["images"]["demo"]["packages"]
        self.assertEqual(list(packages), ["bar", "baz", "foo", "qux"])
        self.assertEqual({key: packages["baz"][key] for key in ("repository", "version", "origin", "license", "minimum")},
                         {"repository": "main", "version": "3.0_p20250101-r0", "origin": "baz",
                          "license": "LGPL-2.1-or-later", "minimum": "3.0_p20250101-r0"})
        self.assertEqual(packages["qux"]["repository"], "community")
        for arch in ap.ARCHITECTURES:
            self.assertEqual(packages["baz"]["sha256"][arch],
                             ap.sha256((self.fixture.vendor / arch / "baz-3.0_p20250101-r0.apk").read_bytes()))
        self.assertIn("v3.24/baz-3.0_p20250101-r0", lock["sources"])
        self.assertIn("v3.24/qux-1.0-r0", lock["licenses"])
        self.assertNotIn("v3.24/qux-1.0-r0", lock["sources"])
        self.assertIn("x86_64 qux 1.0-r0 ", (self.fixture.vendor / ap.LIST_NAME).read_text(encoding="utf-8"))
        self.assertEqual(self.problems(), "")

    def test_a_version_other_than_the_index_is_refused(self):
        self.serve_new()
        self.assert_add_fails_untouched("the index has 3.0_p20250101-r0, not 3.0-r0", "baz=3.0-r0")

    def test_pinned_unknown_and_malformed_names_are_refused(self):
        self.serve_new()
        self.assert_add_fails_untouched("already names foo", "foo=1.0.0-r0")
        self.assert_add_fails_untouched("must be in exactly one v3.24 repository", "nothing=1.0-r0")
        self.assert_add_fails_untouched("expected name=version", "baz")

    def test_a_download_that_differs_from_the_index_is_refused(self):
        self.serve_new()
        self.net.index({"foo": FOO, "bar": BAR, "baz": BAZ}, bad={("baz", "x86_64")})
        self.assert_add_fails_untouched("does not match the size and checksum", "baz=3.0_p20250101-r0")

    def test_a_source_failure_leaves_the_repository_untouched(self):
        self.serve_new(bad_distfile=True)
        self.assert_add_fails_untouched("does not match the APKBUILD's SHA-512", "baz=3.0_p20250101-r0")

    def test_an_empty_image_is_filled_by_add(self):
        lock = self.fixture.load()
        lock["images"]["second"] = {"dockerfile": "Dockerfile.second", "context": ".", "vendor": "second",
                                    "alpine": "3.24", "render": "copy", "packages": {}, "retained": {}}
        (self.root / "Dockerfile.second").write_text(f"FROM alpine\n{ap.BEGIN}\n{ap.END}\n", encoding="utf-8")
        self.fixture.save(lock)
        with self.assertRaisesRegex(ap.LockError, "pins no packages"):
            self.fixture.load()
        self.serve_new()
        lock = ap.load_lock(self.root, complete=False)
        self.assertEqual(ap.add(self.root, lock, "second", ["foo=1.0.0-r0"], self.net), ["second: foo 1.0.0-r0"])
        ap.save_lock(self.root, lock)
        ap.write(self.root, lock)
        self.assertEqual(self.problems(), "")
        self.assertIn("COPY second/ /tmp/diva-apk/", (self.root / "Dockerfile.second").read_text(encoding="utf-8"))


class FillTest(FixtureTest):
    def test_complete_lock_needs_nothing(self):
        before = self.fixture.snapshot()
        self.fixture.assert_fill([])
        self.assertEqual(self.net.requests, [])
        self.assertEqual(self.fixture.snapshot(), before)

    def test_missing_license_and_source_are_fetched_again_from_the_apk_commit(self):
        before = self.fixture.snapshot()
        lock = self.fixture.load()
        del lock["licenses"]["v3.24/foo-1.0.0-r0"]
        del lock["sources"]["v3.24/bar-2.0-r1"]
        self.fixture.save(lock)
        shutil.rmtree(self.root / ap.LICENSE_ROOT / "v3.24/foo-1.0.0-r0")
        shutil.rmtree(self.root / ap.SOURCE_ROOT / "v3.24/bar-2.0-r1")
        with self.assertRaisesRegex(ap.LockError, "needs its license files"):
            self.fixture.load()
        self.fixture.assert_fill(["v3.24/bar-2.0-r1", "v3.24/foo-1.0.0-r0"])
        self.assertEqual(self.fixture.snapshot(), before)

    def test_fill_refuses_a_tampered_apk(self):
        lock = self.fixture.load()
        del lock["licenses"]["v3.24/foo-1.0.0-r0"]
        self.fixture.save(lock)
        apk = self.fixture.vendor / "x86_64/foo-1.0.0-r0.apk"
        apk.write_bytes(apk.read_bytes() + b"x")
        with self.assertRaisesRegex(ap.LockError, "does not match the lock"):
            ap.fill(self.root, ap.load_lock(self.root, complete=False), self.net)


class CheckTest(FixtureTest):
    def test_tampered_missing_and_extra_vendor_files_fail(self):
        apk = self.fixture.vendor / "x86_64/foo-1.0.0-r0.apk"
        apk.write_bytes(apk.read_bytes() + b"x")
        (self.fixture.vendor / "aarch64/foo-1.0.0-r0.apk").unlink()
        (self.fixture.vendor / "x86_64/extra-1.0-r0.apk").write_bytes(b"extra")
        problems = self.problems()
        self.assertIn("x86_64/foo-1.0.0-r0.apk does not match its SHA-256", problems)
        self.assertIn("aarch64/foo-1.0.0-r0.apk is missing", problems)
        self.assertIn("x86_64/extra-1.0-r0.apk is not in the lock", problems)

    def test_tampered_missing_and_extra_source_and_license_files_fail(self):
        source = self.root / ap.SOURCE_ROOT / "v3.24/bar-2.0-r1"
        (source / "fix.patch").write_bytes(b"changed")
        (source / "bar-2.0.tar.gz").unlink()
        (source / "notes.txt").write_bytes(b"extra")
        licenses = self.root / ap.LICENSE_ROOT / "v3.24/foo-1.0.0-r0"
        (licenses / "foo-1.0.0/COPYING").write_bytes(b"changed")
        (licenses / "NOTICE").write_bytes(b"extra")
        problems = self.problems()
        self.assertIn("bar-2.0-r1/fix.patch does not match its SHA-256", problems)
        self.assertIn("bar-2.0-r1/bar-2.0.tar.gz is missing", problems)
        self.assertIn("bar-2.0-r1/notes.txt is not in the lock", problems)
        self.assertIn("foo-1.0.0-r0/foo-1.0.0/COPYING does not match its SHA-256", problems)
        self.assertIn("foo-1.0.0-r0/NOTICE is not in the lock", problems)

    def test_source_apkbuild_must_build_its_version(self):
        lock = self.fixture.load()
        apkbuild = self.root / ap.SOURCE_ROOT / "v3.24/bar-2.0-r1/APKBUILD"
        apkbuild.write_bytes(apkbuild.read_bytes().replace(b"pkgrel=1", b"pkgrel=7"))
        lock["sources"]["v3.24/bar-2.0-r1"]["files"]["APKBUILD"] = ap.sha256(apkbuild.read_bytes())
        self.fixture.save(lock)
        self.assertIn("its APKBUILD builds 2.0-r7", self.problems())

    def test_lock_must_agree_with_the_apk_metadata(self):
        lock = self.fixture.load()
        lock["images"]["demo"]["packages"]["foo"]["license"] = "MIT OR Apache-2.0"
        lock["licenses"]["v3.24/foo-1.0.0-r0"]["commit"] = COMMIT_B
        self.fixture.save(lock)
        problems = self.problems()
        self.assertIn("x86_64/foo-1.0.0-r0.apk names a different package, version, origin or license", problems)
        self.assertIn("the license v3.24/foo-1.0.0-r0 is from another aports commit", problems)

    def test_stale_list_and_edited_block_fail(self):
        listing = self.fixture.vendor / ap.LIST_NAME
        listing.write_text(listing.read_text(encoding="utf-8").replace("1.0.0-r0", "1.0.0-r9"), encoding="utf-8")
        dockerfile = self.root / "Dockerfile"
        dockerfile.write_text(dockerfile.read_text(encoding="utf-8").replace("sha256sum -c -", "true"), encoding="utf-8")
        problems = self.problems()
        self.assertIn("apk-packages.list is not what the lock renders", problems)
        self.assertIn("the Dockerfile block is not what the lock renders", problems)

    def test_copy_and_root_renders_are_checked_as_strictly_as_mount(self):
        dockerfile = self.root / "Dockerfile"
        mounted = dockerfile.read_text(encoding="utf-8")
        lock = self.fixture.load()
        lock["images"]["demo"]["render"] = "copy"
        self.fixture.save(lock)
        self.assertIn("the Dockerfile block is not what the lock renders", self.problems())
        ap.write(self.root, self.fixture.load())
        copied = dockerfile.read_text(encoding="utf-8")
        self.assertNotEqual(copied, mounted)
        self.assertIn("COPY vendor/alpine/v3.24/ /tmp/diva-apk/\nRUN set -eux; \\\n", copied)
        self.assertNotIn("--mount", copied)
        self.assertEqual(self.problems(), "")
        for edit in (("COPY vendor/alpine/v3.24/", "COPY vendor/alpine/"), ("--no-network ", ""),
                     ("    rm -r /tmp/diva-apk\n", "    true\n")):
            with self.subTest(edit):
                dockerfile.write_text(copied.replace(*edit), encoding="utf-8")
                self.assertIn("the Dockerfile block is not what the lock renders", self.problems())
        dockerfile.write_text(copied, encoding="utf-8")
        self.fixture.update_image(root="/opt/audit-root")
        rooted = dockerfile.read_text(encoding="utf-8")
        self.assertIn("apk --root /opt/audit-root --keys-dir /etc/apk/keys --initdb --no-network --no-cache --no-scripts add",
                      rooted)
        self.assertIn("/opt/audit-root/lib/apk/db/installed)", rooted)
        self.assertEqual(self.problems(), "")
        dockerfile.write_text(rooted.replace(" --no-scripts", ""), encoding="utf-8")
        self.assertIn("the Dockerfile block is not what the lock renders", self.problems())

    def test_write_keeps_crlf_line_endings(self):
        dockerfile = self.root / "Dockerfile"
        dockerfile.write_bytes(dockerfile.read_bytes().replace(b"\n", b"\r\n"))
        self.fixture.update_image(render="copy")
        raw = dockerfile.read_bytes()
        self.assertEqual(raw.count(b"\r\n"), raw.count(b"\n"))
        self.assertEqual(self.problems(), "")

    def test_package_steps_outside_the_block_fail(self):
        dockerfile = self.root / "Dockerfile"
        clean = dockerfile.read_text(encoding="utf-8")
        for extra in ("RUN apk add --no-cache socat=1.8.1.3-r0", "RUN apk upgrade",
                      "RUN wget -O /tmp/x.apk https://example.com/x.apk",
                      'RUN apk --root "$audit" --keys-dir /etc/apk/keys \\\n      --initdb add /tmp/x.apk',
                      "RUN apk -U add curl"):
            with self.subTest(extra):
                dockerfile.write_text(clean.replace("USER root\n", f"USER root\n{extra}\n"), encoding="utf-8")
                self.assertIn("outside the generated block", self.problems())
        dockerfile.write_text(clean.replace("USER root\n", 'USER root\nRUN apk --print-arch; apk --root /x info -vv\n'),
                              encoding="utf-8")
        self.assertEqual(self.problems(), "")
        dockerfile.write_text(clean, encoding="utf-8")
        self.assertEqual(self.problems(), "")

    def test_only_the_exact_unbundled_build_stage_install_is_accepted(self):
        dockerfile = self.root / "Dockerfile"
        final = dockerfile.read_text(encoding="utf-8")
        builder = "FROM alpine AS builder\nRUN apk add --no-cache \\\n      gcc=14.2.0-r6 \\\n      make=4.4.1-r3\nRUN make\n\n"
        lock = self.fixture.load()
        lock["images"]["demo"]["unbundled"] = {"stage": "builder", "packages": {"make": "4.4.1-r3", "gcc": "14.2.0-r6"}}
        self.fixture.save(lock)
        dockerfile.write_text(builder + final, encoding="utf-8")
        self.assertEqual(self.problems(), "")
        cases = {
            "must install exactly": [builder.replace("make=4.4.1-r3", "make=4.4.1-r4"),
                                     builder.replace("make=4.4.1-r3", "make=4.4.1-r3 \\\n      bash=5.2-r0"),
                                     builder.replace("RUN make\n", "RUN make; apk add curl\n"),
                                     builder.replace("RUN apk add --no-cache", "RUN apk add")],
            "exactly one stage builder": [builder.replace("AS builder", "AS compiler")],
        }
        for message, builders in cases.items():
            for variant in builders:
                with self.subTest(variant):
                    dockerfile.write_text(variant + final, encoding="utf-8")
                    self.assertIn(message, self.problems())
        dockerfile.write_text(builder + final.replace("USER root\n", "USER root\nRUN apk add --no-cache gcc=14.2.0-r6 make=4.4.1-r3\n"),
                              encoding="utf-8")
        self.assertIn("outside the generated block", self.problems())
        dockerfile.write_text(final + builder, encoding="utf-8")
        self.assertIn("must be a build stage without the block", self.problems())
        dockerfile.write_text(builder + final, encoding="utf-8")
        self.assertEqual(self.problems(), "")

    def test_missing_or_duplicated_markers_fail(self):
        dockerfile = self.root / "Dockerfile"
        dockerfile.write_text(dockerfile.read_text(encoding="utf-8") + ap.END + "\n", encoding="utf-8")
        self.assertIn("exactly one alpine-packages block", self.problems())

    def test_lock_validation(self):
        good = self.fixture.load()
        cases = {
            "older than the minimum": lambda lock: lock["images"]["demo"]["packages"]["foo"].update(minimum="1.0.1-r0"),
            "mirror must be": lambda lock: lock.update(mirror="https://example.com/alpine"),
            "sha256 must cover": lambda lock: lock["images"]["demo"]["packages"]["foo"]["sha256"].pop("aarch64"),
            "unexpected keys": lambda lock: lock["images"]["demo"]["packages"]["foo"].update(vendored=True),
            "origin and license are required": lambda lock: lock["images"]["demo"]["packages"]["foo"].update(license=" "),
            "needs its source": lambda lock: lock["sources"].clear(),
            "needs its license files": lambda lock: lock["licenses"].pop("v3.24/foo-1.0.0-r0"),
            "invalid retained path": lambda lock: lock["images"]["demo"]["retained"].update({"../x.apk": "0" * 64}),
            "vendor must be inside": lambda lock: lock["images"]["demo"].update(vendor="../outside"),
            "overlaps the folder": lambda lock: lock["images"]["demo"].update(vendor="vendor/alpine"),
            "invalid entry": lambda lock: lock["sources"]["v3.24/bar-2.0-r1"]["files"].update({"../evil": "0" * 64}),
            "40-character commit": lambda lock: lock["licenses"]["v3.24/foo-1.0.0-r0"].update(commit="main"),
            "has no files": lambda lock: lock["licenses"]["v3.24/foo-1.0.0-r0"].update(files={}),
            "render must be one of": lambda lock: lock["images"]["demo"].update(render="bind"),
            "must contain exactly": lambda lock: lock["images"]["demo"].pop("render"),
            "root must be an absolute path": lambda lock: lock["images"]["demo"].update(root="opt/x"),
            "unbundled must contain": lambda lock: lock["images"]["demo"].update(unbundled={"stage": "b"}),
            "also vendored": lambda lock: lock["images"]["demo"].update(unbundled={"stage": "b", "packages": {"foo": "1-r0"}}),
            "unsupported Alpine version": lambda lock: lock["images"]["demo"].update(
                unbundled={"stage": "b", "packages": {"gcc": "latest"}}),
            "pins no packages": lambda lock: lock["images"]["demo"].update(packages={}),
        }
        for message, mutate in cases.items():
            lock = copy.deepcopy(good)
            mutate(lock)
            with self.subTest(message), self.assertRaisesRegex(ap.LockError, message):
                ap.validate_lock(self.root, lock)
        for root in ("/", "/opt/../etc", "/opt/x y"):
            lock = copy.deepcopy(good)
            lock["images"]["demo"]["root"] = root
            with self.subTest(root), self.assertRaisesRegex(ap.LockError, "root must be"):
                ap.validate_lock(self.root, lock)

    def test_same_apk_must_have_one_hash_across_images(self):
        lock = self.fixture.load()
        twin = copy.deepcopy(lock["images"]["demo"])
        twin["packages"]["foo"]["sha256"]["x86_64"] = "0" * 64
        twin["vendor"] = "vendor/twin"
        lock["images"]["twin"] = twin
        with self.assertRaisesRegex(ap.LockError, "differs from another image"):
            ap.validate_lock(self.root, lock)

    def test_images_need_vendor_folders_of_their_own(self):
        lock = self.fixture.load()
        for vendor in ("vendor/alpine/v3.24", "vendor/alpine/v3.24/inner"):
            twin = copy.deepcopy(lock["images"]["demo"])
            twin["vendor"] = vendor
            with self.subTest(vendor), self.assertRaisesRegex(ap.LockError, "overlaps the vendor of image demo"):
                ap.validate_lock(self.root, {**lock, "images": {**lock["images"], "twin": twin}})

    def test_cli_reports_problems_with_exit_code_one(self):
        (self.fixture.vendor / "x86_64/extra-1.0-r0.apk").write_bytes(b"extra")
        result = subprocess.run([sys.executable, "-B", str(SCRIPTS / "alpine-packages.py"), "--root", str(self.root), "check"],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn("is not in the lock", result.stderr)


if __name__ == "__main__":
    with contextlib.redirect_stderr(sys.stdout):
        unittest.main(verbosity=1)
