#!/usr/bin/env python3
"""What the PostgreSQL image builds cannot check themselves. Packages: test-alpine-packages.py."""

from __future__ import annotations

import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
DATABASE = ROOT / "backend" / "database"


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


class PostgresContainerContractTests(unittest.TestCase):
    def test_build_context_is_an_allowlist(self) -> None:
        # Everything else in the folder, such as a dump or an .env file, stays out of the images.
        rules = [line for line in read(DATABASE / ".dockerignore").splitlines() if not line.startswith("#")]
        self.assertEqual(rules, ["*", "!Dockerfile.pgvector", "!Dockerfile.migrate", "!schema.sql", "!vendor/"])

    def test_sources_keep_the_line_endings_their_hashes_were_taken_with(self) -> None:
        attributes = read(ROOT / ".gitattributes").splitlines()
        for path in ("schema.sql", "Dockerfile.*", "migrate.sh", "migrations/*.sql", "migrations/*.tsv"):
            self.assertIn(f"backend/database/{path} text eol=lf", attributes)
        self.assertIn("backend/database/vendor/pgvector/*.tar.gz binary", attributes)

    def test_postgres_runs_as_the_owner_of_the_production_data(self) -> None:
        # The data volume belongs to uid 999; the Alpine base image would run as 70.
        self.assertIn("s/^postgres:x:70:70:/postgres:x:999:999:/", read(DATABASE / "Dockerfile.pgvector"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
