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
import json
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
# GPL-2.0 binaries are fetched from the official mirror, not kept in this public repository.
NOT_VENDORED = {"busybox", "busybox-binsh", "ssl_client", "socat"}


def fake_apk(name: str, version: str, arch: str, salt: str = "") -> bytes:
    return b"".join(gzip.compress(part.encode(), mtime=0) for part in (
        f"signature {name}", f"control {name} {version} {arch} {salt}", f"data {name} {version} {arch} {salt}"))


def index_entry(name: str, version: str, apk: bytes) -> str:
    control = ap.gzip_members(apk)[1]
    checksum = "Q1" + base64.b64encode(hashlib.sha1(control).digest()).decode()
    return f"C:{checksum}\nP:{name}\nV:{version}\nS:{len(apk)}\n"


def index_archive(entries: list[str]) -> bytes:
    text = "\n".join(entries).encode()
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        info = tarfile.TarInfo("APKINDEX")
        info.size = len(text)
        archive.addfile(info, io.BytesIO(text))
    return buffer.getvalue()


class Fixture:
    """A one-image repository and a file:// mirror that serves a newer index."""

    def __init__(self, base: Path):
        self.root = base / "repo"
        self.mirror = base / "mirror"
        (self.root / "vendor").mkdir(parents=True)
        (self.root / "Dockerfile").write_text(f"FROM alpine\nUSER root\n{ap.BEGIN}\n{ap.END}\nCMD [\"true\"]\n", encoding="utf-8")
        self.lock = {"schema": 1, "mirror": ap.OFFICIAL_MIRROR, "images": {"demo": {
            "dockerfile": "Dockerfile", "context": ".", "vendor": "vendor", "alpine": "3.24",
            "packages": {}, "retained": {}}}}
        self.pin("foo", "1.0.0-r0", vendored=True)
        self.pin("bar", "2.0-r1", vendored=False)
        self.save()
        ap.write(self.root, self.lock)
        self.serve({"foo": "1.0.0-r0", "bar": "2.0-r1"})

    def pin(self, name: str, version: str, vendored: bool) -> None:
        digests = {}
        for arch in ap.ARCHITECTURES:
            data = fake_apk(name, version, arch)
            digests[arch] = hashlib.sha256(data).hexdigest()
            if vendored:
                (self.root / "vendor" / arch).mkdir(parents=True, exist_ok=True)
                (self.root / "vendor" / arch / f"{name}-{version}.apk").write_bytes(data)
        self.lock["images"]["demo"]["packages"][name] = {
            "repository": "main", "version": version, "vendored": vendored, "minimum": version, "sha256": digests}

    def save(self) -> None:
        ap.save_lock(self.root, self.lock)

    def serve(self, versions: dict[str, str], bad: set[tuple[str, str]] = frozenset(), arch_versions=None) -> None:
        for arch in ap.ARCHITECTURES:
            directory = self.mirror / "v3.24" / "main" / arch
            directory.mkdir(parents=True, exist_ok=True)
            entries = []
            for name, version in versions.items():
                version = (arch_versions or {}).get((name, arch), version)
                data = fake_apk(name, version, arch)
                entries.append(index_entry(name, version, data))
                served = fake_apk(name, version, arch, salt="tampered") if (name, arch) in bad else data
                (directory / f"{name}-{version}.apk").write_bytes(served)
            (directory / "APKINDEX.tar.gz").write_bytes(index_archive(entries))

    def load(self) -> dict:
        return ap.load_lock(self.root)

    def bump(self, *names: str) -> list[str]:
        lock = self.load()
        changes = ap.bump(self.root, lock, set(names), self.mirror.as_uri())
        ap.save_lock(self.root, lock)
        ap.write(self.root, lock)
        return changes

    def snapshot(self) -> dict[str, bytes]:
        return {path.relative_to(self.root).as_posix(): path.read_bytes() for path in self.root.rglob("*") if path.is_file()}


class RepositoryLockTest(unittest.TestCase):
    def test_lock_list_dockerfiles_and_vendor_agree(self):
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

    def test_gpl_binaries_are_not_vendored(self):
        lock = ap.load_lock(ROOT)
        for image_name, image in lock["images"].items():
            for name in NOT_VENDORED & set(image["packages"]):
                self.assertFalse(image["packages"][name]["vendored"], f"{image_name} {name}")
            for path in (ROOT / image["vendor"]).rglob("*.apk"):
                self.assertNotIn(path.name.rsplit("-", 2)[0], NOT_VENDORED, path)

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
        root_ignore = (ROOT / ".dockerignore").read_text(encoding="utf-8").splitlines()
        for pattern in root_ignore:
            self.assertFalse(pattern.strip() in {"vendor", "vendor/", "*.list"}, pattern)

    def test_rendered_block_installs_only_checked_files(self):
        block = ap.render_block(ROOT, ap.load_lock(ROOT)["images"]["web"])
        self.assertIn("COPY vendor/alpine/v3.24/ /tmp/diva-apk/", block)
        self.assertIn('echo "$sha256  $apk_file" | sha256sum -c -;', block)
        self.assertIn("apk add --no-network /tmp/diva-apk/install/*.apk;", block)
        self.assertIn('https://dl-cdn.alpinelinux.org/alpine/*) wget -O "$apk_file" "$source" ;;', block)
        self.assertIn("*) exit 1 ;;", block)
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


class BumpTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.fixture = Fixture(Path(self.temp.name))

    def tearDown(self):
        self.temp.cleanup()

    def test_fixture_starts_clean_and_bump_without_news_changes_nothing(self):
        self.assertEqual(ap.check(self.fixture.root, self.fixture.load()), [])
        before = self.fixture.snapshot()
        self.assertEqual(self.fixture.bump(), [])
        self.assertEqual(self.fixture.snapshot(), before)

    def test_vendored_package_moves_forward_and_keeps_the_old_file(self):
        self.fixture.serve({"foo": "1.0.1-r0", "bar": "2.0-r1"})
        old = {arch: hashlib.sha256(fake_apk("foo", "1.0.0-r0", arch)).hexdigest() for arch in ap.ARCHITECTURES}
        self.assertEqual(self.fixture.bump(), ["demo: foo 1.0.0-r0 -> 1.0.1-r0"])
        lock = self.fixture.load()
        foo = lock["images"]["demo"]["packages"]["foo"]
        self.assertEqual(foo["version"], "1.0.1-r0")
        self.assertEqual(foo["minimum"], "1.0.0-r0")
        for arch in ap.ARCHITECTURES:
            data = (self.fixture.root / "vendor" / arch / "foo-1.0.1-r0.apk").read_bytes()
            self.assertEqual(data, fake_apk("foo", "1.0.1-r0", arch))
            self.assertEqual(foo["sha256"][arch], hashlib.sha256(data).hexdigest())
            self.assertEqual(lock["images"]["demo"]["retained"][f"{arch}/foo-1.0.0-r0.apk"], old[arch])
        listing = (self.fixture.root / "vendor" / ap.LIST_NAME).read_text(encoding="utf-8")
        self.assertIn(f"x86_64 foo 1.0.1-r0 {foo['sha256']['x86_64']} vendored", listing)
        self.assertEqual(ap.check(self.fixture.root, lock), [])

    def test_mirror_package_changes_only_the_lock_and_list(self):
        self.fixture.serve({"foo": "1.0.0-r0", "bar": "2.0-r2"})
        self.assertEqual(self.fixture.bump("bar"), ["demo: bar 2.0-r1 -> 2.0-r2"])
        self.assertFalse(list((self.fixture.root / "vendor").rglob("bar-*.apk")))
        listing = (self.fixture.root / "vendor" / ap.LIST_NAME).read_text(encoding="utf-8")
        self.assertIn("https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/bar-2.0-r2.apk", listing)
        self.assertEqual(ap.check(self.fixture.root, self.fixture.load()), [])

    def test_named_bump_leaves_other_packages(self):
        self.fixture.serve({"foo": "1.0.1-r0", "bar": "2.0-r2"})
        self.assertEqual(self.fixture.bump("bar"), ["demo: bar 2.0-r1 -> 2.0-r2"])
        self.assertEqual(self.fixture.load()["images"]["demo"]["packages"]["foo"]["version"], "1.0.0-r0")

    def assert_bump_fails_untouched(self, message: str, *names: str):
        before = self.fixture.snapshot()
        with self.assertRaisesRegex(ap.LockError, message):
            self.fixture.bump(*names)
        self.assertEqual(self.fixture.snapshot(), before)

    def test_download_that_differs_from_the_index_is_rejected(self):
        self.fixture.serve({"foo": "1.0.1-r0", "bar": "2.0-r2"}, bad={("foo", "aarch64")})
        self.assert_bump_fails_untouched("does not match the size and checksum")

    def test_architectures_must_agree(self):
        self.fixture.serve({"foo": "1.0.1-r0", "bar": "2.0-r1"}, arch_versions={("foo", "aarch64"): "1.0.0-r0"})
        self.assert_bump_fails_untouched("disagree")

    def test_downgrade_is_refused(self):
        self.fixture.serve({"foo": "0.9.0-r0", "bar": "2.0-r1"})
        self.assert_bump_fails_untouched("older than the pinned")

    def test_package_missing_from_index_is_refused(self):
        self.fixture.serve({"foo": "1.0.0-r0"})
        (self.fixture.mirror / "v3.24/main/x86_64/APKINDEX.tar.gz").write_bytes(index_archive([]))
        self.assert_bump_fails_untouched("not in the v3.24 main index")

    def test_unknown_package_name_is_refused(self):
        self.assert_bump_fails_untouched("no image pins", "baz")

    def test_only_the_official_mirror_or_local_files_are_fetched(self):
        with self.assertRaisesRegex(ap.LockError, "refusing"):
            ap.fetch("https://example.com/alpine/v3.24/main/x86_64/APKINDEX.tar.gz")


class CheckTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.fixture = Fixture(Path(self.temp.name))
        self.root = self.fixture.root

    def tearDown(self):
        self.temp.cleanup()

    def problems(self) -> list[str]:
        return ap.check(self.root, self.fixture.load())

    def test_tampered_missing_and_extra_files_fail(self):
        apk = self.root / "vendor/x86_64/foo-1.0.0-r0.apk"
        apk.write_bytes(apk.read_bytes() + b"x")
        (self.root / "vendor/aarch64/foo-1.0.0-r0.apk").unlink()
        (self.root / "vendor/x86_64/extra-1.0-r0.apk").write_bytes(b"extra")
        problems = "\n".join(self.problems())
        self.assertIn("x86_64/foo-1.0.0-r0.apk does not match its SHA-256", problems)
        self.assertIn("aarch64/foo-1.0.0-r0.apk is missing", problems)
        self.assertIn("x86_64/extra-1.0-r0.apk is not in the lock", problems)

    def test_stale_list_and_edited_block_fail(self):
        listing = self.root / "vendor" / ap.LIST_NAME
        listing.write_text(listing.read_text(encoding="utf-8").replace("1.0.0-r0", "1.0.0-r9"), encoding="utf-8")
        dockerfile = self.root / "Dockerfile"
        dockerfile.write_text(dockerfile.read_text(encoding="utf-8").replace("sha256sum -c -", "true"), encoding="utf-8")
        problems = "\n".join(self.problems())
        self.assertIn("apk-packages.list is not what the lock renders", problems)
        self.assertIn("the Dockerfile block is not what the lock renders", problems)

    def test_package_steps_outside_the_block_fail(self):
        dockerfile = self.root / "Dockerfile"
        for extra in ("RUN apk add --no-cache socat=1.8.1.3-r0", "RUN apk upgrade",
                      "RUN wget -O /tmp/x.apk https://example.com/x.apk"):
            dockerfile.write_text(f"FROM alpine\n{extra}\n" + dockerfile.read_text(encoding="utf-8").split("\n", 1)[1],
                                  encoding="utf-8")
            self.assertTrue(any("outside the generated block" in problem for problem in self.problems()), extra)
            ap.write(self.root, self.fixture.load())
            dockerfile.write_text(dockerfile.read_text(encoding="utf-8").replace(f"{extra}\n", ""), encoding="utf-8")

    def test_missing_or_duplicated_markers_fail(self):
        dockerfile = self.root / "Dockerfile"
        text = dockerfile.read_text(encoding="utf-8")
        dockerfile.write_text(text + ap.END + "\n", encoding="utf-8")
        self.assertTrue(any("exactly one alpine-packages block" in problem for problem in self.problems()))

    def test_lock_validation(self):
        good = self.fixture.load()
        cases = {
            "older than the minimum": lambda lock: lock["images"]["demo"]["packages"]["foo"].update(minimum="1.0.1-r0"),
            "mirror must be": lambda lock: lock.update(mirror="https://example.com/alpine"),
            "sha256 must cover": lambda lock: lock["images"]["demo"]["packages"]["foo"]["sha256"].pop("aarch64"),
            "unexpected keys": lambda lock: lock["images"]["demo"]["packages"]["foo"].update(url="x"),
            "invalid retained path": lambda lock: lock["images"]["demo"]["retained"].update({"../x.apk": "0" * 64}),
            "vendor must be inside": lambda lock: lock["images"]["demo"].update(vendor="../outside"),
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
        (self.root / "vendor/x86_64/extra-1.0-r0.apk").write_bytes(b"extra")
        result = subprocess.run([sys.executable, "-B", str(SCRIPTS / "alpine-packages.py"), "--root", str(self.root), "check"],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn("is not in the lock", result.stderr)


if __name__ == "__main__":
    with contextlib.redirect_stderr(sys.stdout):
        unittest.main(verbosity=1)
