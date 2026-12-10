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
        "busybox": "1.37.0-r32", "busybox-binsh": "1.37.0-r32", "ssl_client": "1.37.0-r32",
        "musl": "1.2.6-r3", "musl-utils": "1.2.6-r3", "libcrypto3": "3.5.10-r0", "libssl3": "3.5.10-r0",
        "pcre2": "10.49-r0", "zlib": "1.3.2-r1", "libexpat": "2.10.0-r0", "libx11": "1.8.14-r0",
        "libxml2": "2.13.9-r5", "libxslt": "1.1.43-r4", "brotli-libs": "1.2.1-r0", "curl": "8.23.0-r0",
        "libcurl": "8.23.0-r0", "libuuid": "2.42.3-r1", "tiff": "4.7.2-r0",
    },
    "api": {
        "busybox": "1.37.0-r32", "busybox-binsh": "1.37.0-r32", "ssl_client": "1.37.0-r32",
        "musl": "1.2.6-r3", "musl-utils": "1.2.6-r3", "libcrypto3": "3.5.10-r0", "libssl3": "3.5.10-r0",
    },
    "gateway": {
        "busybox": "1.37.0-r32", "busybox-binsh": "1.37.0-r32", "ssl_client": "1.37.0-r32",
        "musl": "1.2.6-r3", "musl-utils": "1.2.6-r3", "libcrypto3": "3.5.10-r0", "libssl3": "3.5.10-r0",
        "pcre2": "10.49-r0", "zlib": "1.3.2-r1", "socat": "1.8.1.3-r0",
    },
}
COMMIT_A = "a" * 40
COMMIT_B = "b" * 40


def fake_apk(name: str, version: str, arch: str, salt: str = "") -> bytes:
    return b"".join(gzip.compress(part.encode(), mtime=0) for part in (
        f"signature {name}", f"control {name} {version} {arch} {salt}", f"data {name} {version} {arch} {salt}"))


def targz(members: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        for name, data in members.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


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

    def index(self, packages: dict[str, tuple], bad=frozenset(), arch_versions=None) -> None:
        """packages: name -> (version, origin, license, commit)."""
        for arch in ap.ARCHITECTURES:
            entries = []
            for name, (version, origin, license_expression, commit) in packages.items():
                version = (arch_versions or {}).get((name, arch), version)
                data = fake_apk(name, version, arch)
                checksum = "Q1" + base64.b64encode(hashlib.sha1(ap.gzip_members(data)[1]).digest()).decode()
                entries.append(f"C:{checksum}\nP:{name}\nV:{version}\nS:{len(data)}\no:{origin}\nL:{license_expression}\nc:{commit}\n")
                served = fake_apk(name, version, arch, salt="tampered") if (name, arch) in bad else data
                self.files[f"{ap.OFFICIAL_MIRROR}/v3.24/main/{arch}/{name}-{version}.apk"] = served
            self.files[f"{ap.OFFICIAL_MIRROR}/v3.24/main/{arch}/APKINDEX.tar.gz"] = targz({"APKINDEX": "\n".join(entries).encode()})

    def source(self, origin: str, version: str, commit: str, extra: dict[str, bytes] | None = None,
               bad_distfile: bool = False, apkbuild_version: str | None = None) -> None:
        pkgver, _, pkgrel = (apkbuild_version or version).rpartition("-r")
        tarball = f"upstream {origin} {pkgver}".encode()
        patch = f"patch for {origin}".encode()
        sums = "".join(f"{hashlib.sha512(data).hexdigest()}  {name}\n"
                       for name, data in ((f"{origin}-{pkgver}.tar.gz", tarball), ("fix.patch", patch)))
        apkbuild = f'pkgname={origin}\npkgver={pkgver}\npkgrel={pkgrel}\nsource="..."\nsha512sums="\n{sums}"\n'.encode()
        top = f"aports-{commit}-main-{origin}"
        members = {f"{top}/main/{origin}/APKBUILD": apkbuild, f"{top}/main/{origin}/fix.patch": patch, **(extra or {})}
        self.files[f"{ap.APORTS}/{commit}/aports-{commit}.tar.gz?path=main/{origin}"] = targz(members)
        self.files[f"{ap.DISTFILES}/v3.24/{origin}-{pkgver}.tar.gz"] = tarball + (b"x" if bad_distfile else b"")


class Fixture:
    """A one-image repository with an MIT package (foo) and a GPL package (bar) plus its source."""

    def __init__(self, base: Path):
        self.root = base / "repo"
        self.vendor = self.root / "vendor/alpine/v3.24"
        self.vendor.mkdir(parents=True)
        (self.root / "Dockerfile").write_text(f"FROM alpine\nUSER root\n{ap.BEGIN}\n{ap.END}\nCMD [\"true\"]\n", encoding="utf-8")
        self.net = FakeNet()
        self.lock = {"schema": 1, "mirror": ap.OFFICIAL_MIRROR, "sources": {}, "images": {"demo": {
            "dockerfile": "Dockerfile", "context": ".", "vendor": "vendor/alpine/v3.24", "alpine": "3.24",
            "packages": {}, "retained": {}}}}
        self.pin("foo", "1.0.0-r0", "foo", "MIT")
        self.pin("bar", "2.0-r1", "bar", "GPL-2.0-only")
        self.net.source("bar", "2.0-r1", COMMIT_A)
        files = ap.fetch_source(self.net, "v3.24", "main", "bar", "2.0-r1", COMMIT_A)
        for relative, data in files.items():
            (self.root / ap.SOURCE_ROOT / "v3.24/bar-2.0-r1" / relative).parent.mkdir(parents=True, exist_ok=True)
            (self.root / ap.SOURCE_ROOT / "v3.24/bar-2.0-r1" / relative).write_bytes(data)
        self.lock["sources"]["v3.24/bar-2.0-r1"] = {"commit": COMMIT_A, "files": {r: ap.sha256(d) for r, d in sorted(files.items())}}
        ap.save_lock(self.root, self.lock)
        ap.write(self.root, self.lock)
        self.serve(foo=("1.0.0-r0", "foo", "MIT", COMMIT_A), bar=("2.0-r1", "bar", "GPL-2.0-only", COMMIT_A))
        self.net.requests.clear()

    def pin(self, name: str, version: str, origin: str, license_expression: str) -> None:
        digests = {}
        for arch in ap.ARCHITECTURES:
            data = fake_apk(name, version, arch)
            digests[arch] = hashlib.sha256(data).hexdigest()
            (self.vendor / arch).mkdir(parents=True, exist_ok=True)
            (self.vendor / arch / f"{name}-{version}.apk").write_bytes(data)
        self.lock["images"]["demo"]["packages"][name] = {
            "repository": "main", "version": version, "origin": origin, "license": license_expression,
            "minimum": version, "sha256": digests}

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

    def snapshot(self) -> dict[str, bytes]:
        return {path.relative_to(self.root).as_posix(): path.read_bytes() for path in self.root.rglob("*") if path.is_file()}


class RepositoryLockTest(unittest.TestCase):
    def test_lock_list_dockerfiles_vendor_and_sources_agree(self):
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

    def test_copyleft_packages_ship_their_alpine_source(self):
        lock = ap.load_lock(ROOT)
        copyleft = set()
        for image in lock["images"].values():
            for name, package in image["packages"].items():
                if ap.needs_source(package["license"]):
                    copyleft.add(name)
                    files = lock["sources"][ap.source_key(image, package)]["files"]
                    self.assertIn("APKBUILD", files)
                    self.assertTrue(any(name.endswith((".tar.gz", ".tar.bz2", ".tar.xz")) for name in files), files)
        self.assertTrue({"busybox", "busybox-binsh", "ssl_client", "socat", "musl-utils"} <= copyleft)

    def test_images_build_from_the_expected_vendor_folders(self):
        lock = ap.load_lock(ROOT)
        self.assertEqual({name: (image["dockerfile"], image["vendor"]) for name, image in lock["images"].items()}, {
            "web": ("Dockerfile.web", "vendor/alpine/v3.24"),
            "api": ("backend/api/Dockerfile", "backend/api/vendor/alpine/v3.24"),
            "gateway": ("backend/api-gateway/Dockerfile", "backend/api-gateway/vendor"),
        })
        dockerignore = (ROOT / "backend/api-gateway/.dockerignore").read_text(encoding="utf-8").split()
        self.assertIn("!vendor/", dockerignore)
        self.assertNotIn("vendor/**", dockerignore)
        root_ignore = [line.strip() for line in (ROOT / ".dockerignore").read_text(encoding="utf-8").splitlines()]
        self.assertIn(ap.SOURCE_ROOT, root_ignore)
        for pattern in root_ignore:
            self.assertNotIn(pattern, {"vendor", "vendor/", "vendor/alpine", "vendor/alpine/v3.24", "*.list"})
        attributes = (ROOT / ".gitattributes").read_text(encoding="utf-8").splitlines()
        self.assertIn(f"{ap.SOURCE_ROOT}/** -text", attributes)
        self.assertIn("*.apk binary", attributes)

    def test_rendered_block_installs_only_checked_vendored_files(self):
        block = ap.render_block(ROOT, ap.load_lock(ROOT)["images"]["web"])
        self.assertIn("COPY vendor/alpine/v3.24/ /tmp/diva-apk/", block)
        self.assertIn('echo "$sha256  $apk_file" | sha256sum -c -;', block)
        self.assertIn("apk add --no-network /tmp/diva-apk/install/*.apk;", block)
        self.assertNotIn("wget", block)
        self.assertNotIn("https://", block)
        self.assertNotIn("--allow-untrusted", block)
        self.assertLess(block.index("sha256sum -c -"), block.index("apk add --no-network"))


class VersionTest(unittest.TestCase):
    def test_order(self):
        ordered = ["1.2.6-r2", "1.2.6-r3", "1.2.6a-r0", "1.2.7-r0", "1.10.0-r0", "10.49-r0"]
        self.assertEqual(sorted(ordered, key=ap.version_key), ordered)

    def test_unsupported_formats_fail(self):
        for version in ("1.2.6", "1.2.6_p1-r0", "1.2.6-r", "v1.2-r0", "1.2.6-r1 "):
            with self.assertRaises(ap.LockError):
                ap.version_key(version)

    def test_copyleft_detection(self):
        for expression in ("GPL-2.0-only", "LGPL-2.1-or-later", "AGPL-3.0-only", "MIT AND BSD-2-Clause AND GPL-2.0-or-later",
                           "GPL-2.0-only WITH OpenSSL-Exception"):
            self.assertTrue(ap.needs_source(expression), expression)
        for expression in ("MIT", "Apache-2.0", "BSD-3-Clause", "curl", "libtiff", "Zlib", "X11"):
            self.assertFalse(ap.needs_source(expression), expression)


class BumpTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.fixture = Fixture(Path(self.temp.name))
        self.net = self.fixture.net

    def tearDown(self):
        self.temp.cleanup()

    def assert_bump_fails_untouched(self, message: str, *names: str):
        before = self.fixture.snapshot()
        with self.assertRaisesRegex(ap.LockError, message):
            self.fixture.bump(*names)
        self.assertEqual(self.fixture.snapshot(), before)

    def test_fixture_starts_clean_and_bump_without_news_changes_nothing(self):
        self.assertEqual(ap.check(self.fixture.root, self.fixture.load()), [])
        before = self.fixture.snapshot()
        self.assertEqual(self.fixture.bump(), [])
        self.assertEqual(self.fixture.snapshot(), before)

    def test_package_moves_forward_and_keeps_the_old_file(self):
        self.fixture.serve(foo=("1.0.1-r0", "foo", "MIT", COMMIT_A), bar=("2.0-r1", "bar", "GPL-2.0-only", COMMIT_A))
        old = {arch: hashlib.sha256(fake_apk("foo", "1.0.0-r0", arch)).hexdigest() for arch in ap.ARCHITECTURES}
        self.assertEqual(self.fixture.bump(), ["demo: foo 1.0.0-r0 -> 1.0.1-r0"])
        lock = self.fixture.load()
        foo = lock["images"]["demo"]["packages"]["foo"]
        self.assertEqual((foo["version"], foo["minimum"]), ("1.0.1-r0", "1.0.0-r0"))
        for arch in ap.ARCHITECTURES:
            data = (self.fixture.vendor / arch / "foo-1.0.1-r0.apk").read_bytes()
            self.assertEqual(data, fake_apk("foo", "1.0.1-r0", arch))
            self.assertEqual(foo["sha256"][arch], hashlib.sha256(data).hexdigest())
            self.assertEqual(lock["images"]["demo"]["retained"][f"{arch}/foo-1.0.0-r0.apk"], old[arch])
        listing = (self.fixture.vendor / ap.LIST_NAME).read_text(encoding="utf-8")
        self.assertIn(f"x86_64 foo 1.0.1-r0 {foo['sha256']['x86_64']}\n", listing)
        self.assertFalse(any("aports" in url or "distfiles" in url for url in self.net.requests))
        self.assertEqual(ap.check(self.fixture.root, lock), [])

    def test_copyleft_package_brings_its_new_source_and_keeps_the_old_one(self):
        self.fixture.serve(foo=("1.0.0-r0", "foo", "MIT", COMMIT_A), bar=("2.0-r2", "bar", "GPL-2.0-only", COMMIT_B))
        self.net.source("bar", "2.0-r2", COMMIT_B)
        self.assertEqual(self.fixture.bump("bar"), ["demo: bar 2.0-r1 -> 2.0-r2"])
        lock = self.fixture.load()
        self.assertEqual(set(lock["sources"]), {"v3.24/bar-2.0-r1", "v3.24/bar-2.0-r2"})
        self.assertEqual(lock["sources"]["v3.24/bar-2.0-r2"]["commit"], COMMIT_B)
        source = self.fixture.root / ap.SOURCE_ROOT / "v3.24/bar-2.0-r2"
        self.assertEqual(sorted(path.name for path in source.iterdir()), ["APKBUILD", "bar-2.0.tar.gz", "fix.patch"])
        self.assertEqual(ap.check(self.fixture.root, lock), [])

    def test_license_turning_copyleft_fetches_the_source(self):
        self.fixture.serve(foo=("1.0.0-r0", "foo", "MIT OR GPL-2.0-or-later", COMMIT_B),
                           bar=("2.0-r1", "bar", "GPL-2.0-only", COMMIT_A))
        self.net.source("foo", "1.0.0-r0", COMMIT_B)
        self.assertEqual(self.fixture.bump("foo"), ["demo: foo origin or license changed to foo / MIT OR GPL-2.0-or-later"])
        lock = self.fixture.load()
        self.assertIn("v3.24/foo-1.0.0-r0", lock["sources"])
        self.assertEqual(ap.check(self.fixture.root, lock), [])

    def test_download_that_differs_from_the_index_is_rejected(self):
        self.net.index({"foo": ("1.0.1-r0", "foo", "MIT", COMMIT_A), "bar": ("2.0-r1", "bar", "GPL-2.0-only", COMMIT_A)},
                       bad={("foo", "aarch64")})
        self.assert_bump_fails_untouched("does not match the size and checksum")

    def test_architectures_must_agree(self):
        self.net.index({"foo": ("1.0.1-r0", "foo", "MIT", COMMIT_A), "bar": ("2.0-r1", "bar", "GPL-2.0-only", COMMIT_A)},
                       arch_versions={("foo", "aarch64"): "1.0.0-r0"})
        self.assert_bump_fails_untouched("disagree")

    def test_downgrade_is_refused(self):
        self.fixture.serve(foo=("0.9.0-r0", "foo", "MIT", COMMIT_A), bar=("2.0-r1", "bar", "GPL-2.0-only", COMMIT_A))
        self.assert_bump_fails_untouched("older than the pinned")

    def test_package_missing_from_index_is_refused(self):
        self.fixture.serve(bar=("2.0-r1", "bar", "GPL-2.0-only", COMMIT_A))
        self.assert_bump_fails_untouched("not in the v3.24 main index")

    def test_unknown_package_name_is_refused(self):
        self.assert_bump_fails_untouched("no image pins", "baz")

    def test_source_failures_leave_the_repository_untouched(self):
        cases = {
            "builds 2.0-r1, not 2.0-r2": dict(apkbuild_version="2.0-r1"),
            "does not match the APKBUILD's SHA-512": dict(bad_distfile=True),
            "unexpected aports entry": dict(extra={f"aports-{COMMIT_B}-main-bar/main/bar/../../evil": b"x"}),
        }
        for message, options in cases.items():
            with self.subTest(message):
                self.fixture.serve(foo=("1.0.0-r0", "foo", "MIT", COMMIT_A), bar=("2.0-r2", "bar", "GPL-2.0-only", COMMIT_B))
                self.net.source("bar", "2.0-r2", COMMIT_B, **options)
                self.assert_bump_fails_untouched(message, "bar")

    def test_missing_commit_is_refused(self):
        self.fixture.serve(foo=("1.0.0-r0", "foo", "MIT", COMMIT_A), bar=("2.0-r2", "bar", "GPL-2.0-only", ""))
        self.assert_bump_fails_untouched("names no aports commit", "bar")

    def test_only_official_alpine_hosts_are_fetched(self):
        for url in ("https://example.com/alpine/v3.24/main/x86_64/APKINDEX.tar.gz", "file:///etc/passwd",
                    "https://dl-cdn.alpinelinux.org.example.com/alpine/x"):
            with self.subTest(url), self.assertRaisesRegex(ap.LockError, "refusing"):
                ap.fetch(url)


class CheckTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.fixture = Fixture(Path(self.temp.name))
        self.root = self.fixture.root

    def tearDown(self):
        self.temp.cleanup()

    def problems(self) -> str:
        return "\n".join(ap.check(self.root, self.fixture.load()))

    def test_tampered_missing_and_extra_vendor_files_fail(self):
        apk = self.fixture.vendor / "x86_64/foo-1.0.0-r0.apk"
        apk.write_bytes(apk.read_bytes() + b"x")
        (self.fixture.vendor / "aarch64/foo-1.0.0-r0.apk").unlink()
        (self.fixture.vendor / "x86_64/extra-1.0-r0.apk").write_bytes(b"extra")
        problems = self.problems()
        self.assertIn("x86_64/foo-1.0.0-r0.apk does not match its SHA-256", problems)
        self.assertIn("aarch64/foo-1.0.0-r0.apk is missing", problems)
        self.assertIn("x86_64/extra-1.0-r0.apk is not in the lock", problems)

    def test_tampered_missing_and_extra_source_files_fail(self):
        source = self.root / ap.SOURCE_ROOT / "v3.24/bar-2.0-r1"
        (source / "fix.patch").write_bytes(b"changed")
        (source / "bar-2.0.tar.gz").unlink()
        (source / "notes.txt").write_bytes(b"extra")
        problems = self.problems()
        self.assertIn("bar-2.0-r1/fix.patch does not match its SHA-256", problems)
        self.assertIn("bar-2.0-r1/bar-2.0.tar.gz is missing", problems)
        self.assertIn("bar-2.0-r1/notes.txt is not in the lock", problems)

    def test_source_apkbuild_must_build_its_version(self):
        lock = self.fixture.load()
        apkbuild = self.root / ap.SOURCE_ROOT / "v3.24/bar-2.0-r1/APKBUILD"
        apkbuild.write_bytes(apkbuild.read_bytes().replace(b"pkgrel=1", b"pkgrel=7"))
        lock["sources"]["v3.24/bar-2.0-r1"]["files"]["APKBUILD"] = ap.sha256(apkbuild.read_bytes())
        ap.save_lock(self.root, lock)
        self.assertIn("its APKBUILD builds 2.0-r7", self.problems())

    def test_stale_list_and_edited_block_fail(self):
        listing = self.fixture.vendor / ap.LIST_NAME
        listing.write_text(listing.read_text(encoding="utf-8").replace("1.0.0-r0", "1.0.0-r9"), encoding="utf-8")
        dockerfile = self.root / "Dockerfile"
        dockerfile.write_text(dockerfile.read_text(encoding="utf-8").replace("sha256sum -c -", "true"), encoding="utf-8")
        problems = self.problems()
        self.assertIn("apk-packages.list is not what the lock renders", problems)
        self.assertIn("the Dockerfile block is not what the lock renders", problems)

    def test_package_steps_outside_the_block_fail(self):
        dockerfile = self.root / "Dockerfile"
        clean = dockerfile.read_text(encoding="utf-8")
        for extra in ("RUN apk add --no-cache socat=1.8.1.3-r0", "RUN apk upgrade",
                      "RUN wget -O /tmp/x.apk https://example.com/x.apk"):
            with self.subTest(extra):
                dockerfile.write_text(clean.replace("USER root\n", f"USER root\n{extra}\n"), encoding="utf-8")
                self.assertIn("outside the generated block", self.problems())
        dockerfile.write_text(clean, encoding="utf-8")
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
            "invalid retained path": lambda lock: lock["images"]["demo"]["retained"].update({"../x.apk": "0" * 64}),
            "vendor must be inside": lambda lock: lock["images"]["demo"].update(vendor="../outside"),
            "overlaps the source folder": lambda lock: lock["images"]["demo"].update(vendor="vendor/alpine"),
            "invalid entry": lambda lock: lock["sources"]["v3.24/bar-2.0-r1"]["files"].update({"../evil": "0" * 64}),
            "40-character commit": lambda lock: lock["sources"]["v3.24/bar-2.0-r1"].update(commit="main"),
        }
        for message, mutate in cases.items():
            lock = copy.deepcopy(good)
            mutate(lock)
            with self.subTest(message), self.assertRaisesRegex(ap.LockError, message):
                ap.validate_lock(self.root, lock)

    def test_same_apk_must_have_one_hash_across_images(self):
        lock = self.fixture.load()
        twin = copy.deepcopy(lock["images"]["demo"])
        twin["packages"]["foo"]["sha256"]["x86_64"] = "0" * 64
        lock["images"]["twin"] = twin
        with self.assertRaisesRegex(ap.LockError, "differs from another image"):
            ap.validate_lock(self.root, lock)

    def test_cli_reports_problems_with_exit_code_one(self):
        (self.fixture.vendor / "x86_64/extra-1.0-r0.apk").write_bytes(b"extra")
        result = subprocess.run([sys.executable, "-B", str(SCRIPTS / "alpine-packages.py"), "--root", str(self.root), "check"],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn("is not in the lock", result.stderr)


if __name__ == "__main__":
    with contextlib.redirect_stderr(sys.stdout):
        unittest.main(verbosity=1)
