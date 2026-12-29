#!/usr/bin/env python3
"""Static fail-closed contracts for the two PostgreSQL deployment images."""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
DATABASE = ROOT / "backend" / "database"
POSTGRES_DOCKERFILE = DATABASE / "Dockerfile.pgvector"
MIGRATE_DOCKERFILE = DATABASE / "Dockerfile.migrate"
DOCKERIGNORE = DATABASE / ".dockerignore"
SCHEMA = DATABASE / "schema.sql"
WORKFLOW = ROOT / ".github" / "workflows" / "deploy.yml"
GITATTRIBUTES = ROOT / ".gitattributes"
LOCK = ROOT / "alpine-packages.lock.json"
PGVECTOR_ARCHIVE = DATABASE / "vendor" / "pgvector" / "pgvector-8ee86c96f0fd72390f890aa8a336fda6d3ab4c6c.tar.gz"
BEGIN = "# BEGIN alpine-packages:"
END = "# END alpine-packages"

POSTGRES_BASE = (
    "postgres:16-alpine3.23@sha256:"
    "9afe26709faad4c173fea5380b215bd6eb9691b05aa1be5b86cec8e0285da914"
)
MIGRATE_BASE = (
    "alpine:3.23.3@sha256:"
    "25109184c71bdad752c8312a8623239686a9a2071e8825f20acb8f2198c3f659"
)
OLD_VULNERABLE_DIGESTS = (
    "ccc6e83d6e35e931dc7c5def2022729d5a6c370318d099181995567ff1fb4d6b",
    "cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685",
)


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def outside_block(dockerfile: str) -> str:
    """The Dockerfile without the block that scripts/alpine-packages.py generates."""
    start = dockerfile.index(BEGIN)
    end = dockerfile.index(END) + len(END)
    return dockerfile[:start] + dockerfile[end:]


def stages(dockerfile: str) -> list[str]:
    return re.split(r"(?m)^(?=FROM )", dockerfile)[1:]


class PostgresContainerContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.postgres = read(POSTGRES_DOCKERFILE)
        cls.migrate = read(MIGRATE_DOCKERFILE)
        cls.workflow = read(WORKFLOW)
        images = json.loads(read(LOCK))["images"]
        cls.locked = {
            name: {package: (entry["version"], entry["sha256"]["aarch64"], entry["sha256"]["x86_64"])
                   for package, entry in images[name]["packages"].items()}
            for name in ("postgres", "migrate")
        }
        cls.lists = {
            name: read(DATABASE / "vendor" / "alpine" / "v3.23" / name / "apk-packages.list").splitlines()
            for name in ("postgres", "migrate")
        }
        cls.images = images

    def assert_pinned(self, image: str, package: str, version: str, aarch64: str, x86_64: str) -> None:
        # The SHA-256 the Dockerfiles pinned for their downloads now live in the lock, and the
        # build checks each APK against apk-packages.list, which the lock generates.
        self.assertEqual(self.locked[image][package], (version, aarch64, x86_64), f"{image}/{package}")
        self.assertIn(f"aarch64 {package} {version} {aarch64}", self.lists[image])
        self.assertIn(f"x86_64 {package} {version} {x86_64}", self.lists[image])

    def test_build_context_is_an_exact_non_secret_allowlist(self) -> None:
        self.assertEqual(
            read(DOCKERIGNORE).splitlines(),
            [
                "*",
                "!Dockerfile.pgvector",
                "!Dockerfile.migrate",
                "!schema.sql",
                "# vendor/ holds only the APKs that alpine-packages.lock.json pins and the pgvector archive",
                "# whose SHA-256 Dockerfile.pgvector checks; the tests fail on any other file there.",
                "!vendor/",
            ],
        )
        self.assertNotIn("!migrate.sh", read(DOCKERIGNORE))
        self.assertNotIn("!migrations", read(DOCKERIGNORE))
        self.assertIn("backend/database/schema.sql text eol=lf", read(GITATTRIBUTES))
        self.assertIn("backend/database/Dockerfile.* text eol=lf", read(GITATTRIBUTES))
        self.assertIn("backend/database/.dockerignore text eol=lf", read(GITATTRIBUTES))
        self.assertIn("backend/database/vendor/pgvector/*.tar.gz binary", read(GITATTRIBUTES))
        vendor = {
            path.relative_to(DATABASE / "vendor").as_posix()
            for path in (DATABASE / "vendor").rglob("*")
            if path.is_file()
        }
        expected = {f"pgvector/{PGVECTOR_ARCHIVE.name}"}
        for image in ("postgres", "migrate"):
            expected.add(f"alpine/v3.23/{image}/apk-packages.list")
            for package, (version, _, _) in self.locked[image].items():
                for arch in ("aarch64", "x86_64"):
                    expected.add(f"alpine/v3.23/{image}/{arch}/{package}-{version}.apk")
        self.assertEqual(vendor, expected)
        for path in (DATABASE / "vendor").rglob("*"):
            self.assertFalse(path.is_symlink(), path)
        schema_stat = os.lstat(SCHEMA)
        self.assertTrue(stat.S_ISREG(schema_stat.st_mode))
        self.assertFalse(SCHEMA.is_symlink())

    def test_postgres_image_is_pinned_and_has_no_live_upgrade(self) -> None:
        self.assertEqual(self.postgres.count(f"FROM {POSTGRES_BASE}"), 2)
        self.assertNotRegex(self.postgres, r"(?m)^\s*(?:RUN\s+)?apk\s+upgrade\b")
        self.assertNotRegex(self.postgres, r"(?m)^\s*(?:RUN\s+)?apk\s+update\b")
        self.assertNotIn("latest", self.postgres.lower())
        builder, runtime = stages(self.postgres)
        # The owner decided on 2026-12-10 not to vendor the pgvector build tools; they stay
        # pinned, are installed only in the builder stage and never reach the runtime image.
        self.assertIn(
            "RUN apk add --no-cache \\\n      build-base=0.5-r3 \\\n      postgresql16-dev=16.16-r0\n",
            builder,
        )
        self.assertEqual(
            self.images["postgres"]["unbundled"]["packages"],
            {"build-base": "0.5-r3", "postgresql16-dev": "16.16-r0"},
        )
        self.assertNotIn(BEGIN, builder)
        runtime_outside = outside_block(runtime)
        self.assertNotRegex(runtime_outside, r"\bapk\s+(?:-\S+\s+)*(?:add|update|upgrade|fix)\b")
        self.assertNotIn("wget", self.postgres)
        self.assertNotIn("dl-cdn.alpinelinux.org", self.postgres)
        self.assertNotIn("https://", self.postgres)
        self.assertEqual(
            re.findall(r"(?m)^COPY vendor/.*$", runtime),
            ["COPY vendor/alpine/v3.23/postgres/ /tmp/diva-apk/"],
        )
        self.assertIn("    apk add --no-network /tmp/diva-apk/install/*.apk; \\\n", runtime)
        for package, version in (
            ("libcrypto3", "3.5.10-r0"),
            ("libssl3", "3.5.10-r0"),
            ("libuuid", "2.41.6-r1"),
            ("su-exec", "0.3-r0"),
        ):
            self.assertEqual(self.locked["postgres"][package][0], version, package)
        # CVE-2026-85091: the pinned base ships zlib 1.3.2-r0; the checksummed fix must stay installed.
        self.assert_pinned(
            "postgres", "zlib", "1.4-r0",
            "c9bc3c75104ffba5785277b38eb83bf90ea83539e3bb26c617864fb78dcb4462",
            "22ff5ae6b704ac1786d6565dcb3f5dde489e44a5038297a565382b76f656ee08",
        )
        self.assertIn("/lib/apk/db/installed)\" = 1.4-r0;", self.postgres)
        self.assertNotIn("zlib=1.3.2-r0", self.postgres)
        self.assertIn("x86_64) vector_libc=libc.musl-x86_64.so.1", self.postgres)
        self.assertIn("aarch64) vector_libc=libc.musl-aarch64.so.1", self.postgres)
        self.assertIn("*) echo \"unsupported architecture:", self.postgres)

    def test_openssl_apks_are_pinned_to_the_published_hashes(self) -> None:
        # By 2026-12-09 Alpine v3.23 had replaced OpenSSL 3.5.9-r1 with 3.5.10-r0 and the
        # old URLs returned 404. Both images install the same hash-pinned APKs, now kept in
        # the repository.
        for image in ("postgres", "migrate"):
            self.assert_pinned(
                image, "libcrypto3", "3.5.10-r0",
                "233e91c5384879545d29a74188591e6e8022936715703ca5bbb39035ef821650",
                "e36330f81a5177dcb9d77d14ea8a19563269a45d5bf7e8f8b6f4d54d4a51f86f",
            )
            self.assert_pinned(
                image, "libssl3", "3.5.10-r0",
                "ff7acc47c314b825b88f64b9dcbb79fa59d679bca04a27bb311412adb9b0863b",
                "789b9a61675f4c0318818a892b3d5764837d3e9d72683cd86b92d392385c4fa3",
            )
            self.assert_pinned(
                image, "musl", "1.2.5-r24",
                "d7043c549029c98d438e9bc94213b006e5c88540eb58d1f5b0f0d1d56dbf9c98",
                "d49d703392f1a6d2fe822db1b57e61735063077e1ad846d5f40d79fe507ec727",
            )
            self.assert_pinned(
                image, "musl-utils", "1.2.5-r24",
                "df4a9a4bb81a76af36779d2c5ef28ac5a1778670788bb4cd152def522904df8f",
                "ee9a8106067ead36b8930f5ccdb3e515574871ac8e07f88cc7bab7049effc945",
            )
        for dockerfile in (self.postgres, self.migrate):
            self.assertNotIn("3.5.9-r1", dockerfile)
            # The block checks each APK against its pinned SHA-256 before apk sees it, and
            # each installed version afterwards.
            block = dockerfile[dockerfile.index(BEGIN):dockerfile.index(END)]
            self.assertIn('      echo "$sha256  $apk_file" | sha256sum -c -; \\\n', block)
            self.assertLess(block.index("sha256sum -c -"), block.index("apk add --no-network"))
            self.assertIn(
                "/lib/apk/db/installed)\" = \"$version\"; \\\n    done < /tmp/diva-apk/selected; \\\n",
                block,
            )

    def test_busybox_and_libxml2_fixes_are_pinned_to_the_published_hashes(self) -> None:
        # CVE-2026-140044 is fixed in busybox 1.37.0-r31 on Alpine v3.23, and
        # CVE-2026-38754 and CVE-2026-124747 in 1.37.0-r34; the pgvector runtime
        # also needs libxml2 2.13.9-r2. Both images install the
        # same hash-pinned busybox APKs and assert the installed versions.
        for image in ("postgres", "migrate"):
            self.assert_pinned(
                image, "busybox", "1.37.0-r34",
                "1bb067732f47015db667dea7150e42e2162d8310151331e45d2f869ed56b8752",
                "fa7fad070289ba79cc3c776f0f4155213a9dc004832ffea9bb8a780ca37ed163",
            )
            self.assert_pinned(
                image, "busybox-binsh", "1.37.0-r34",
                "ecc2e1a7b5f84718d6dd61f15d67f10cf01ab744d97372500dc74931e88f07b8",
                "c05e9ff1e83dcaafa69e8b2cddd20d14333efd261b21942cd25eae91b73c6ec4",
            )
            self.assert_pinned(
                image, "ssl_client", "1.37.0-r34",
                "882c7a4eb35c98871f40844d44968e25d9a39118f87c5d061aad99d9e472af04",
                "3b9f089cdf83b7191dd3f78ddfdc164d9e2f877df08948b712d91a95c2badc26",
            )
        for dockerfile in (self.postgres, self.migrate):
            self.assertNotIn("1.37.0-r30", dockerfile)
        self.assert_pinned(
            "postgres", "libxml2", "2.13.9-r2",
            "f21b68c3f42e80886c16777fd9b7a83ddff96ea6c31a60db90f3c52f4936766d",
            "53cd72242e178e4887431abaf6c04f21307f406d578781f290f691569e8c7f0a",
        )
        self.assertNotIn("libxml2", self.locked["migrate"])

    def test_november_library_security_fixes_are_architecture_bound(self) -> None:
        self.assert_pinned(
            "postgres", "krb5-libs", "1.22.5-r0",
            "56b0f65336480b55ad2d638b108cdcec54f0aba82107b79243d3f358173c9de4",
            "094a628d0b12a9770aad1aca555e9f50da479995fbf07fdccd9978e90ad65ea3",
        )
        self.assert_pinned(
            "postgres", "libxslt", "1.1.43-r4",
            "25bbedc83e8cc4bcfbf3b8ec7f5cea9d732f0a9c0cc193558952d44b379c07b2",
            "0469e5c1ebc5f9d07c260f403b8bc7faaf65f8672a1f113fda9d34ab5b6701a0",
        )
        # Each line of the list is selected by the build architecture alone.
        for image in ("postgres", "migrate"):
            self.assertEqual(
                sorted(line.split()[0] for line in self.lists[image] if not line.startswith("#")),
                sorted(["aarch64", "x86_64"] * len(self.locked[image])),
            )

    def test_pgvector_download_and_entrypoint_patch_are_fail_closed(self) -> None:
        self.assertIn(
            "PGVECTOR_COMMIT=8ee86c96f0fd72390f890aa8a336fda6d3ab4c6c",
            self.postgres,
        )
        self.assertIn(
            "PGVECTOR_ARCHIVE_SHA256=d076a3098010905fd60256649327809651f6288327db6413f0938305f62ea299",
            self.postgres,
        )
        # The archive GitHub served for the pinned commit stays in the build context.
        self.assertIn(
            f"COPY vendor/pgvector/{PGVECTOR_ARCHIVE.name} /tmp/pgvector.tar.gz",
            self.postgres,
        )
        self.assertEqual(
            hashlib.sha256(PGVECTOR_ARCHIVE.read_bytes()).hexdigest(),
            "d076a3098010905fd60256649327809651f6288327db6413f0938305f62ea299",
        )
        self.assertNotIn("github.com", self.postgres)
        self.assertIn('echo "$PGVECTOR_ARCHIVE_SHA256  /tmp/pgvector.tar.gz" | sha256sum -c -;', self.postgres)
        self.assertLess(
            self.postgres.index("sha256sum -c -"),
            self.postgres.index("tar -xzf /tmp/pgvector.tar.gz"),
        )
        self.assertIn(
            "= 9c440299ae04a0a79d55b8bf03307036d890a40979d2fb698073c9050d4b20a5",
            self.postgres,
        )
        for path in (
            "/usr/local/bin/docker-entrypoint.sh",
            "/usr/local/bin/gosu",
            "/sbin/su-exec",
        ):
            self.assertIn(f"test -f {path}", self.postgres)
            self.assertIn(f"test ! -L {path}", self.postgres)
        self.assertIn("test -L /usr/local/bin/su-exec", self.postgres)
        self.assertIn(
            '[ "$(readlink /usr/local/bin/su-exec)" = gosu ]',
            self.postgres,
        )
        self.assertIn(
            '[ "$(stat -c \'%u:%g\' /usr/local/bin/su-exec)" = 0:0 ]',
            self.postgres,
        )
        self.assertIn("rm /usr/local/bin/su-exec", self.postgres)
        self.assertIn("test ! -e /usr/local/bin/su-exec", self.postgres)
        self.assertIn("test ! -L /usr/local/bin/su-exec", self.postgres)
        self.assertIn("test ! -L /usr/local/bin/gosu", self.postgres)
        self.assertLess(
            self.postgres.index("test -L /usr/local/bin/su-exec"),
            self.postgres.index("rm /usr/local/bin/su-exec"),
        )
        self.assertLess(
            self.postgres.index("rm /usr/local/bin/su-exec"),
            self.postgres.index('[ "$(command -v su-exec)" = /sbin/su-exec ]'),
        )
        # su-exec comes from the vendored APKs, which the block installs before this step.
        self.assertLess(
            self.postgres.index(END),
            self.postgres.index('[ "$(command -v su-exec)" = /sbin/su-exec ]'),
        )
        self.assertIn("exec su-exec postgres", self.postgres)
        self.assertIn("! command -v gosu", self.postgres)
        self.assertIn("\\( -user 70 -o -group 70 \\)", self.postgres)
        self.assertIn('legacy_owner="$(find ', self.postgres)
        self.assertIn('[ -z "$legacy_owner" ]', self.postgres)
        self.assertIn("[ \"$(id -u postgres):$(id -g postgres)\" = 999:999 ]", self.postgres)

    def test_schema_and_source_identity_are_baked_and_attested(self) -> None:
        self.assertIn(
            "COPY --chown=0:0 schema.sql /docker-entrypoint-initdb.d/01_schema.sql",
            self.postgres,
        )
        self.assertIn("chmod 0444 /docker-entrypoint-initdb.d/01_schema.sql", self.postgres)
        for argument in (
            "DIVA_POSTGRES_DOCKERFILE_SHA256",
            "DIVA_POSTGRES_SCHEMA_SHA256",
            "DIVA_POSTGRES_SOURCE_BUNDLE_SHA256",
        ):
            self.assertIn(f"ARG {argument}", self.postgres)
            self.assertRegex(
                self.postgres,
                rf'printf \'%s\\n\' "\${argument}"\s+\\\n\s+\| grep -Eq \'\^\[0-9a-f\]\{{64\}}\$\'',
            )
        self.assertIn("source-bundle.attestation", self.postgres)
        source_fields = (
            "dockerfile.sha256=",
            "pgvector.archive.sha256=",
            "pgvector.commit=",
            "schema.sha256=",
        )
        postgres_positions = [self.postgres.index(field) for field in source_fields]
        workflow_positions = [self.workflow.index(field) for field in source_fields]
        self.assertEqual(postgres_positions, sorted(postgres_positions))
        self.assertEqual(workflow_positions, sorted(workflow_positions))
        for label in (
            "com.diva.postgres.dockerfile-sha256",
            "com.diva.postgres.schema-sha256",
            "com.diva.postgres.source-bundle-sha256",
            "com.diva.postgres.build-timestamp",
            "com.diva.postgres.runtime-contract",
        ):
            self.assertIn(label, self.postgres)

    def test_migrate_image_is_only_a_pinned_rootless_psql_client(self) -> None:
        self.assertTrue(self.migrate.startswith(f"FROM {MIGRATE_BASE}\n"))
        # The only file the image takes from its build context is the vendored APKs, which
        # the same step deletes again.
        self.assertEqual(
            re.findall(r"(?m)^(?:COPY|ADD)\b.*$", self.migrate),
            ["COPY vendor/alpine/v3.23/migrate/ /tmp/diva-apk/"],
        )
        self.assertIn("    rm -r /tmp/diva-apk\n# END alpine-packages\n", self.migrate)
        self.assertNotIn("migrate.sh", self.migrate)
        self.assertNotIn("/migrations", self.migrate)
        self.assertNotRegex(self.migrate, r"(?m)^\s*(?:RUN\s+)?apk\s+(?:update|upgrade)\b")
        self.assertNotRegex(outside_block(self.migrate), r"\bapk\s+(?:-\S+\s+)*(?:add|update|upgrade|fix)\b")
        self.assertNotIn("wget", self.migrate)
        self.assertNotIn("https://", self.migrate)
        for package, version in (
            ("musl", "1.2.5-r24"),
            ("musl-utils", "1.2.5-r24"),
            ("postgresql16-client", "16.16-r0"),
        ):
            self.assertEqual(self.locked["migrate"][package][0], version, package)
        self.assert_pinned(
            "migrate", "zlib", "1.4-r0",
            "c9bc3c75104ffba5785277b38eb83bf90ea83539e3bb26c617864fb78dcb4462",
            "22ff5ae6b704ac1786d6565dcb3f5dde489e44a5038297a565382b76f656ee08",
        )
        self.assertIn("apk add --no-network /tmp/diva-apk/install/*.apk;", self.migrate)
        self.assertNotIn("libcrypto3=3.5.10-r0", self.migrate)
        self.assertNotIn("libssl3=3.5.10-r0", self.migrate)
        self.assertIn(
            "awk -F: -v package=\"$package\" -v version=\"$version\"",
            self.migrate,
        )
        for package_version in (
            "'libcrypto3:3.5.10-r0'",
            "'libssl3:3.5.10-r0'",
            "'zlib:1.4-r0'",
        ):
            self.assertIn(package_version, self.migrate)
        self.assertNotIn("zlib=1.3.2-r0", self.migrate)
        self.assertIn("case \"$(apk --print-arch)\" in x86_64|aarch64)", self.migrate)
        self.assertIn("ENV HOME=/tmp", self.migrate)
        self.assertIn("USER 65534:65534", self.migrate)
        self.assertIn('ENTRYPOINT ["psql"]', self.migrate)
        self.assertIn("rootless-readonly-psql-client-v1", self.migrate)
        self.assertIn("DIVA_POSTGRES_MIGRATE_DOCKERFILE_SHA256", self.migrate)
        self.assertIn("DIVA_POSTGRES_MIGRATE_BUILD_TIMESTAMP", self.migrate)

    def test_workflow_builds_runs_and_scans_the_exact_local_images(self) -> None:
        # The workflow checks its own database smoke tests when it runs them.
        # These guard what a passing run would not show: which Dockerfile is
        # built, that nothing pulled replaces it, how the migration container
        # is confined, and that the scan covers the exact local image.
        for digest in OLD_VULNERABLE_DIGESTS:
            self.assertNotIn(digest, self.workflow)
        self.assertNotIn("PGVECTOR_RUNTIME_IMAGE", self.workflow)
        self.assertNotIn("POSTGRES_MIGRATE_IMAGE", self.workflow)
        self.assertNotRegex(self.workflow, r"(?m)^    services:\s*$")
        for dockerfile in (
            "backend/database/Dockerfile.pgvector",
            "backend/database/Dockerfile.migrate",
        ):
            self.assertIn(f"--file {dockerfile}", self.workflow)
        self.assertIn("--read-only --cap-drop ALL", self.workflow)
        self.assertIn("--security-opt no-new-privileges", self.workflow)
        self.assertIn('"pgvector-runtime|diva-player-ci-postgres:current|alpine|', self.workflow)
        self.assertIn(
            '"postgres-migrate-helper|diva-player-ci-postgres-migrate:current|alpine|',
            self.workflow,
        )
        self.assertNotIn("pull_first", self.workflow)
        self.assertNotRegex(self.workflow, r"docker pull \"\$source_reference\"")
        self.assertIn("source reference moved while its exact image ID was scanned", self.workflow)
        self.assertIn("source reference moved before the receipt gate completed", self.workflow)

    def test_postgres_inventory_bounds_are_exactly_calibrated(self) -> None:
        expected = {
            "pgvector-runtime": 46,
            "postgres-migrate-helper": 24,
        }
        for service, package_count in expected.items():
            self.assertRegex(
                self.workflow,
                rf'"{service}\|[^|]+\|alpine\|os-pkgs:alpine:'
                rf'{package_count}:{package_count}:1"',
            )


if __name__ == "__main__":
    unittest.main(verbosity=2)
