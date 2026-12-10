#!/usr/bin/env python3
"""Static fail-closed contracts for the two PostgreSQL deployment images."""

from __future__ import annotations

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


class PostgresContainerContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.postgres = read(POSTGRES_DOCKERFILE)
        cls.migrate = read(MIGRATE_DOCKERFILE)
        cls.workflow = read(WORKFLOW)

    def test_build_context_is_an_exact_non_secret_allowlist(self) -> None:
        self.assertEqual(
            read(DOCKERIGNORE).splitlines(),
            ["*", "!Dockerfile.pgvector", "!Dockerfile.migrate", "!schema.sql"],
        )
        self.assertNotIn("!migrate.sh", read(DOCKERIGNORE))
        self.assertNotIn("!migrations", read(DOCKERIGNORE))
        self.assertIn("backend/database/schema.sql text eol=lf", read(GITATTRIBUTES))
        self.assertIn("backend/database/Dockerfile.* text eol=lf", read(GITATTRIBUTES))
        self.assertIn("backend/database/.dockerignore text eol=lf", read(GITATTRIBUTES))
        schema_stat = os.lstat(SCHEMA)
        self.assertTrue(stat.S_ISREG(schema_stat.st_mode))
        self.assertFalse(SCHEMA.is_symlink())

    def test_postgres_image_is_pinned_and_has_no_live_upgrade(self) -> None:
        self.assertEqual(self.postgres.count(f"FROM {POSTGRES_BASE}"), 2)
        self.assertNotRegex(self.postgres, r"(?m)^\s*(?:RUN\s+)?apk\s+upgrade\b")
        self.assertNotRegex(self.postgres, r"(?m)^\s*(?:RUN\s+)?apk\s+update\b")
        self.assertNotIn("latest", self.postgres.lower())
        for package in (
            "build-base=0.5-r3",
            "postgresql16-dev=16.16-r0",
            "libcrypto3=3.5.10-r0",
            "libssl3=3.5.10-r0",
            "libuuid=2.41.6-r1",
            "su-exec=0.3-r0",
        ):
            self.assertIn(package, self.postgres)
        # CVE-2026-85091: the pinned base ships zlib 1.3.2-r0; the checksummed fix must stay installed.
        for artifact in (
            "zlib-1.4-r0.apk",
            "zlib_sha=22ff5ae6b704ac1786d6565dcb3f5dde489e44a5038297a565382b76f656ee08",
            "zlib_sha=c9bc3c75104ffba5785277b38eb83bf90ea83539e3bb26c617864fb78dcb4462",
            "/tmp/libssl3-3.5.10-r0.apk /tmp/zlib-1.4-r0.apk;",
            "/lib/apk/db/installed)\" = 1.4-r0;",
        ):
            self.assertIn(artifact, self.postgres)
        self.assertNotIn("zlib=1.3.2-r0", self.postgres)
        self.assertIn("x86_64) vector_libc=libc.musl-x86_64.so.1", self.postgres)
        self.assertIn("aarch64) vector_libc=libc.musl-aarch64.so.1", self.postgres)
        self.assertIn("*) echo \"unsupported architecture:", self.postgres)

    def test_openssl_apks_are_pinned_to_the_published_hashes(self) -> None:
        # By 2026-12-09 Alpine v3.23 had replaced OpenSSL 3.5.9-r1 with 3.5.10-r0 and the
        # old URLs returned 404. Both images download the same hash-pinned APKs.
        for image in (self.postgres, self.migrate):
            for pin in (
                "x86_64) crypto_sha=e36330f81a5177dcb9d77d14ea8a19563269a45d5bf7e8f8b6f4d54d4a51f86f; "
                "ssl_sha=789b9a61675f4c0318818a892b3d5764837d3e9d72683cd86b92d392385c4fa3;",
                "aarch64) crypto_sha=233e91c5384879545d29a74188591e6e8022936715703ca5bbb39035ef821650; "
                "ssl_sha=ff7acc47c314b825b88f64b9dcbb79fa59d679bca04a27bb311412adb9b0863b;",
            ):
                self.assertIn(pin, image)
            self.assertNotIn("3.5.9-r1", image)

    def test_busybox_and_libxml2_fixes_are_pinned_to_the_published_hashes(self) -> None:
        # CVE-2026-140044 is fixed in busybox 1.37.0-r31 on Alpine v3.23; the
        # pgvector runtime also needs libxml2 2.13.9-r2. Both images download the
        # same hash-pinned busybox APKs and assert the installed versions.
        busybox_pins = (
            "x86_64) busybox_sha=7e668f45921f4924b1501ecd4a80bdac49e82b091bb88f012c3066dcc9325429; "
            "binsh_sha=33c47576eb08bf356bf933648585b06adcb03007d276e8b6afdd163fd860d966; "
            "ssl_client_sha=513ea9666801e180dbdd0027c35c8815256e15209032088ad0c85643a2ad5f85",
            "aarch64) busybox_sha=9bb7137e44588e72c42c8e2d013b940b0a6148fad06f17d1b22c5069ec689db4; "
            "binsh_sha=c2397c728822433cea79c986f68486147740b21ea7136da541b3dfc68829b9ea; "
            "ssl_client_sha=de5747b3f3193501d1ca7a52e7d1660543203da6cc107e76fac9c9cc7d85f0c4",
        )
        for image in (self.postgres, self.migrate):
            for pin in busybox_pins:
                self.assertIn(pin, image)
            self.assertIn(
                '"https://dl-cdn.alpinelinux.org/alpine/v3.23/main/$arch/$package-1.37.0-r31.apk"',
                image,
            )
            for check in (
                'echo "$busybox_sha  /tmp/busybox.apk" | sha256sum -c -;',
                'echo "$binsh_sha  /tmp/busybox-binsh.apk" | sha256sum -c -;',
                'echo "$ssl_client_sha  /tmp/ssl_client.apk" | sha256sum -c -;',
            ):
                self.assertIn(check, image)
            self.assertNotIn("1.37.0-r30", image)
        self.assertIn(
            "apk add --no-network /tmp/busybox.apk /tmp/busybox-binsh.apk /tmp/ssl_client.apk;",
            self.migrate,
        )
        self.assertIn(
            '/lib/apk/db/installed)" = 1.37.0-r31;',
            self.migrate,
        )
        for checksum in (
            "xml_sha=53cd72242e178e4887431abaf6c04f21307f406d578781f290f691569e8c7f0a",
            "xml_sha=f21b68c3f42e80886c16777fd9b7a83ddff96ea6c31a60db90f3c52f4936766d",
        ):
            self.assertIn(checksum, self.postgres)
        self.assertIn("main/$arch/libxml2-2.13.9-r2.apk", self.postgres)
        self.assertIn('echo "$xml_sha  /tmp/libxml2.apk" | sha256sum -c -;', self.postgres)
        self.assertIn(
            "apk add --no-network /tmp/busybox.apk /tmp/busybox-binsh.apk /tmp/ssl_client.apk "
            "/tmp/libxml2.apk;",
            self.postgres,
        )
        self.assertIn(
            "for package_version in busybox:1.37.0-r31 busybox-binsh:1.37.0-r31 "
            "ssl_client:1.37.0-r31 libxml2:2.13.9-r2; do",
            self.postgres,
        )
        self.assertNotIn("libxml2-2.13.9-r1", self.postgres)

    def test_november_library_security_fixes_are_architecture_bound(self) -> None:
        for checksum in (
            '128cb2591388b2a942f74fd6814d51c902c1b518ec71819ed7fb6eee65149eec',
            'f594bc10b3689ceb329f57e823cdde1c1d5e30c287f874ede1b787d9b44a2edf',
            '0469e5c1ebc5f9d07c260f403b8bc7faaf65f8672a1f113fda9d34ab5b6701a0',
            '25bbedc83e8cc4bcfbf3b8ec7f5cea9d732f0a9c0cc193558952d44b379c07b2',
        ):
            self.assertIn(checksum, self.postgres)
        self.assertIn('main/$arch/krb5-libs-1.22.3-r0.apk', self.postgres)
        self.assertIn('main/$arch/libxslt-1.1.43-r4.apk', self.postgres)
        for variable, artifact in (('krb_sha', 'krb5-libs'), ('xslt_sha', 'libxslt')):
            self.assertIn(f'echo "${variable}  /tmp/{artifact}.apk" | sha256sum -c -', self.postgres)
        self.assertIn('apk add --no-network /tmp/krb5-libs.apk /tmp/libxslt.apk;', self.postgres)
        self.assertRegex(self.postgres, r'test[^\n]*P:krb5-libs[^\n]*= 1\.22\.3-r0;')
        self.assertRegex(self.postgres, r'test[^\n]*P:libxslt[^\n]*= 1\.1\.43-r4;')

    def test_pgvector_download_and_entrypoint_patch_are_fail_closed(self) -> None:
        self.assertIn(
            "PGVECTOR_COMMIT=8ee86c96f0fd72390f890aa8a336fda6d3ab4c6c",
            self.postgres,
        )
        self.assertIn(
            "PGVECTOR_ARCHIVE_SHA256=d076a3098010905fd60256649327809651f6288327db6413f0938305f62ea299",
            self.postgres,
        )
        self.assertIn("sha256sum -c -", self.postgres)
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
        self.assertNotIn("COPY ", self.migrate)
        self.assertNotIn("migrate.sh", self.migrate)
        self.assertNotIn("/migrations", self.migrate)
        self.assertNotRegex(self.migrate, r"(?m)^\s*(?:RUN\s+)?apk\s+(?:update|upgrade)\b")
        for package in (
            "musl=1.2.5-r24",
            "musl-utils=1.2.5-r24",
            "postgresql16-client=16.16-r0",
        ):
            self.assertIn(package, self.migrate)
        for artifact in (
            "libcrypto3-3.5.10-r0.apk",
            "libssl3-3.5.10-r0.apk",
            "zlib-1.4-r0.apk",
        ):
            self.assertIn(artifact, self.migrate)
        self.assertIn(
            "zlib_sha=22ff5ae6b704ac1786d6565dcb3f5dde489e44a5038297a565382b76f656ee08",
            self.migrate,
        )
        self.assertIn(
            "zlib_sha=c9bc3c75104ffba5785277b38eb83bf90ea83539e3bb26c617864fb78dcb4462",
            self.migrate,
        )
        self.assertIn("apk add --no-network", self.migrate)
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
        for digest in OLD_VULNERABLE_DIGESTS:
            self.assertNotIn(digest, self.workflow)
        self.assertNotIn("PGVECTOR_RUNTIME_IMAGE", self.workflow)
        self.assertNotIn("POSTGRES_MIGRATE_IMAGE", self.workflow)
        self.assertNotRegex(self.workflow, r"(?m)^    services:\s*$")
        for dockerfile, tag in (
            ("backend/database/Dockerfile.pgvector", "diva-player-ci-postgres:current"),
            (
                "backend/database/Dockerfile.migrate",
                "diva-player-ci-postgres-migrate:current",
            ),
        ):
            self.assertIn(f"--file {dockerfile}", self.workflow)
            self.assertIn(f"--tag {tag} backend/database", self.workflow)
        self.assertIn('"$postgres_image_id")', self.workflow)
        self.assertEqual(
            self.workflow.count(
                '--entrypoint /bin/sh "$migrate_image_id" /migrations/migrate.sh'
            ),
            1,
        )
        self.assertIn("type=bind,src=$GITHUB_WORKSPACE/backend/database/migrate.sh", self.workflow)
        self.assertIn("type=bind,src=$GITHUB_WORKSPACE/backend/database/migrations", self.workflow)
        self.assertIn("--read-only --cap-drop ALL", self.workflow)
        self.assertIn("--security-opt no-new-privileges", self.workflow)
        stable_gate = self.workflow.index("postgres_endpoint_stable=false")
        migration = self.workflow.index(
            'if ! docker run --rm --network host --read-only --cap-drop ALL'
        )
        self.assertLess(stable_gate, migration)
        self.assertIn("SELECT pg_postmaster_start_time()::text", self.workflow)
        self.assertIn("--env PGCONNECT_TIMEOUT=5", self.workflow)
        self.assertIn(
            'docker exec "$postgres_container" cat /proc/1/comm', self.workflow
        )
        self.assertIn('[[ "$postgres_main_process" == postgres ]]', self.workflow)
        self.assertIn(
            "SELECT COUNT(*)::text FROM sync_state WHERE key IN "
            "('last_daily_sync', 'dump_imported')",
            self.workflow,
        )
        self.assertIn('[[ "$postgres_stable_samples" -ge 2', self.workflow)
        self.assertRegex(
            self.workflow,
            r'(?s)if ! docker run --rm --network host --read-only --cap-drop ALL '
            r'.*?--entrypoint /bin/sh "\$migrate_image_id" /migrations/migrate\.sh; then'
            r'.*?docker logs "\$postgres_container" \|\| true.*?exit 1',
        )
        self.assertGreaterEqual(
            self.workflow.count("stat -c '%u:%g' /var/lib/postgresql/data)\" = 999:999"),
            2,
        )
        self.assertIn("CREATE INDEX IF NOT EXISTS diva_ci_vector_smoke_hnsw", self.workflow)
        self.assertIn("embedding <-> '[1,0,0]'", self.workflow)
        self.assertGreaterEqual(
            self.workflow.count("Index Scan using diva_ci_vector_smoke_hnsw"), 2
        )
        self.assertIn('docker restart --time 30 "$postgres_container"', self.workflow)
        self.assertGreaterEqual(
            self.workflow.count(
                "docker container inspect --format '{{.Image}}' \"$postgres_container\""
            ),
            2,
        )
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
