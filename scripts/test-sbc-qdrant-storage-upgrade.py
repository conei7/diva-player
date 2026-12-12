#!/usr/bin/env python3
"""Deterministic contract tests for the offline SBC Qdrant upgrade controller."""

from __future__ import annotations

import contextlib
import copy
import errno
import importlib.util
import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock


MODULE_PATH = Path(__file__).with_name("sbc-qdrant-storage-upgrade.py")
SPEC = importlib.util.spec_from_file_location("sbc_qdrant_storage_upgrade", MODULE_PATH)
if SPEC is None or SPEC.loader is None:
    raise RuntimeError("could not load Qdrant upgrade controller")
MODULE = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = MODULE
SPEC.loader.exec_module(MODULE)
# Read only for the version pins and the never-anywhere checks that no
# executed path can prove (see the tests that still use it).
SOURCE = MODULE_PATH.read_text(encoding="utf-8")

RUN_ID = "20260831T010203Z-123"
HARDENED_FINGERPRINT = {"aliases": [], "collections": {}, "version": "1.19.0"}


class RecordingRunner:
    """Docker runner fake: records every argv and answers only `logs`."""

    def __init__(self, logs: str = "") -> None:
        self.logs = logs
        self.mutations: list[tuple[str, ...]] = []
        self.reads: list[tuple[str, ...]] = []

    def docker_mutation(self, *arguments: str) -> str:
        self.mutations.append(arguments)
        return ""

    def docker_read(self, *arguments: str) -> str:
        self.reads.append(arguments)
        if arguments[0] != "logs":
            raise AssertionError(f"unexpected Docker read: {arguments!r}")
        return self.logs


class MemoryJournal:
    """In-memory journal for code that runs while `os` is replaced."""

    def __init__(self, receipts: dict) -> None:
        self.intents: dict[str, dict] = {}
        self.receipts = dict(receipts)

    def intent(self, key: str, operation: str, target: str, command: object) -> None:
        self.intents[key] = {"operation": operation, "target": target, "command": tuple(command)}

    def receipt(self, key: str, observed: dict) -> None:
        if key not in self.intents:
            raise AssertionError(f"receipt without intent: {key}")
        self.receipts[key] = dict(observed)

    def receipt_payload(self, key: str) -> dict | None:
        receipt = self.receipts.get(key)
        return None if receipt is None else dict(receipt)


class FakeDirectoryEntry:
    def __init__(self, filesystem: "FakeOwnershipFilesystem", name: str, inode: int) -> None:
        self.name = name
        self._filesystem = filesystem
        self._inode = inode
        # Like os.DirEntry, the lstat result is taken when the directory is read.
        self._lstat = filesystem.stat_inode(inode)

    def stat(self, *, follow_symlinks: bool = True) -> types.SimpleNamespace:
        node = self._filesystem.nodes[self._inode]
        if follow_symlinks and node["kind"] == "symlink":
            return self._filesystem.stat_inode(node["target"])
        return self._lstat


class FakeOwnershipFilesystem:
    """Stand-in for `os` in the candidate ownership walk.

    Names resolve relative to open descriptors, a symlink is followed only
    when O_NOFOLLOW is absent, and ownership is tracked per inode, so a test
    can see exactly which inodes the walk changed.
    """

    name = "posix"
    O_RDONLY = 0
    O_NONBLOCK = 0o4000
    O_DIRECTORY = 0o200000
    O_NOFOLLOW = 0o400000
    O_CLOEXEC = 0o2000000

    def __init__(self) -> None:
        self.nodes: dict[int, dict] = {}
        self.paths: dict[Path, int] = {}
        self.descriptors: dict[int, tuple[int, int]] = {}
        self.next_descriptor = 100
        self.scanned: list[int] = []
        self.on_scandir = None

    def add(self, kind: str, *, device: int = 1, target: int | None = None) -> int:
        inode = len(self.nodes) + 1
        self.nodes[inode] = {
            "kind": kind, "device": device, "owner": (0, 0), "children": {}, "target": target,
        }
        return inode

    def add_child(self, parent: int, name: str, kind: str, **options: object) -> int:
        inode = self.add(kind, **options)
        self.nodes[parent]["children"][name] = inode
        return inode

    def stat_inode(self, inode: int) -> types.SimpleNamespace:
        node = self.nodes[inode]
        mode = {
            "dir": stat.S_IFDIR | 0o755,
            "file": stat.S_IFREG | 0o644,
            "symlink": stat.S_IFLNK | 0o777,
        }[node["kind"]]
        return types.SimpleNamespace(
            st_mode=mode, st_dev=node["device"], st_ino=inode,
            st_uid=node["owner"][0], st_gid=node["owner"][1],
        )

    def owner(self, inode: int) -> tuple[int, int]:
        return self.nodes[inode]["owner"]

    def geteuid(self) -> int:
        return 0

    def open(self, path: object, flags: int, dir_fd: int | None = None) -> int:
        if dir_fd is None:
            inode = self.paths[Path(path)]
        else:
            inode = self.nodes[self.descriptors[dir_fd][0]]["children"][path]
        if self.nodes[inode]["kind"] == "symlink":
            if flags & self.O_NOFOLLOW:
                raise OSError(errno.ELOOP, "Too many levels of symbolic links", str(path))
            inode = self.nodes[inode]["target"]
        if flags & self.O_DIRECTORY and self.nodes[inode]["kind"] != "dir":
            raise NotADirectoryError(errno.ENOTDIR, "Not a directory", str(path))
        descriptor = self.next_descriptor
        self.next_descriptor += 1
        self.descriptors[descriptor] = (inode, flags)
        return descriptor

    def fstat(self, descriptor: int) -> types.SimpleNamespace:
        return self.stat_inode(self.descriptors[descriptor][0])

    def scandir(self, descriptor: object) -> contextlib.nullcontext:
        if type(descriptor) is not int or descriptor not in self.descriptors:
            raise TypeError("the ownership walk must list an open, verified descriptor")
        self.scanned.append(descriptor)
        inode = self.descriptors[descriptor][0]
        entries = [
            FakeDirectoryEntry(self, name, child)
            for name, child in sorted(self.nodes[inode]["children"].items())
        ]
        if self.on_scandir is not None:
            self.on_scandir(inode)
        return contextlib.nullcontext(entries)

    def fchown(self, descriptor: int, uid: int, gid: int) -> None:
        inode, flags = self.descriptors[descriptor]
        if not flags & self.O_NOFOLLOW:
            raise AssertionError("ownership changed through a descriptor opened without O_NOFOLLOW")
        self.nodes[inode]["owner"] = (uid, gid)

    def chown(
        self, path: str, uid: int, gid: int, *, dir_fd: int | None = None,
        follow_symlinks: bool = True,
    ) -> None:
        if dir_fd is None or follow_symlinks:
            raise AssertionError("a symlink must be changed relative to its parent without following it")
        inode = self.nodes[self.descriptors[dir_fd][0]]["children"][path]
        self.nodes[inode]["owner"] = (uid, gid)

    def fsync(self, descriptor: int) -> None:
        if descriptor not in self.descriptors:
            raise OSError(errno.EBADF, "Bad file descriptor")

    def close(self, descriptor: int) -> None:
        del self.descriptors[descriptor]

    def sync(self) -> None:
        return None


class UpgradeContractTests(unittest.TestCase):
    def initial(self) -> dict:
        return {
            "runId": "20260831T010203Z-123",
            "old": {
                "containerId": "a" * 64,
                "containerName": "vocadb_qdrant",
                "imageId": "sha256:" + "b" * 64,
                "volume": "backend_qdrant_data",
                "volumeIdentity": {"name": "backend_qdrant_data"},
            },
            "candidate": {
                "volume": "diva_qdrant_candidate_20260831T010203Z-123",
                "network": "diva_qdrant_upgrade_20260831T010203Z-123",
            },
            "expected": {"fingerprintSha256": "c" * 64, "hops": []},
            "probe": {
                "apiImages": {
                    "api_a": "sha256:" + "d" * 64,
                    "api_b": "sha256:" + "e" * 64,
                },
                "seedSongId": 42,
            },
        }

    def runtime_attestation_document(self) -> dict:
        return {
            "baseExecutable": "/usr/bin/python3.10",
            "contract": "linux-aarch64",
            "executable": "/srv/diva-data-pipeline/ml_pipeline/.venv/bin/python",
            "gid": 1000,
            "lockSha256": "1" * 64,
            "patcherSha256": "2" * 64,
            "privilegeBoundary": "uid-gid-no-groups-no-caps-nnp",
            "qdrantClientVersion": "1.19.0",
            "qdrantModule": "/srv/diva-data-pipeline/ml_pipeline/.venv/lib/qdrant_client/__init__.py",
            "runtimeReceiptSha256": "3" * 64,
            "schema": "diva.pipeline-qdrant-probe-runtime.v1",
            "uid": 1000,
            "verifierSha256": "4" * 64,
        }

    def controller_argv(
        self, temporary: str, overrides: dict[str, str] | None = None, omit: str | None = None,
    ) -> list[str]:
        """Full controller command line; files live in `temporary`."""
        root = Path(temporary)
        run_directory = root / f"{MODULE.STATEFUL_RUN_PREFIX}{RUN_ID}"
        fingerprint = root / "expected-fingerprint.json"
        fingerprint.write_text(json.dumps({"aliases": [], "collections": {}}), encoding="utf-8")
        attestation = root / "runtime-attestation.json"
        if not attestation.exists():
            attestation.write_bytes(MODULE.canonical_bytes(self.runtime_attestation_document()))
            os.chmod(attestation, 0o600)
        contract = MODULE.AUDIT_ARCH_CONTRACTS["aarch64"]
        options = {
            "--journal": str(run_directory / MODULE.JOURNAL_BASENAME),
            "--output": str(run_directory / MODULE.RESULT_BASENAME),
            "--run-id": RUN_ID,
            "--old-container-id": "a" * 64,
            "--old-container-name": "vocadb_qdrant",
            "--old-image-id": "sha256:" + "b" * 64,
            "--old-volume": "backend_qdrant_data",
            "--old-volume-identity": json.dumps({"name": "backend_qdrant_data"}),
            "--candidate-volume": f"diva_qdrant_candidate_{RUN_ID}",
            "--upgrade-network": f"diva_qdrant_upgrade_{RUN_ID}",
            "--expected-fingerprint": str(fingerprint),
            "--publication-generation": "20260831T000000Z-abc123",
            "--probe-slots": json.dumps({
                "api_a": "sha256:" + "d" * 64, "api_b": "sha256:" + "e" * 64,
            }),
            "--seed-song-id": "42",
            "--runtime-attestation": str(attestation),
            "--final-image-id": "sha256:" + "c" * 64,
            "--audit-image-id": "sha256:" + "9" * 64,
            "--audit-architecture": "aarch64",
            "--audit-inventory-sha256": MODULE.AUDIT_INVENTORY_SHA256,
            "--audit-busybox-sha256": contract["busyboxSha256"],
            "--audit-contract-sha256": contract["contractSha256"],
            "--audit-contract-helper-sha256": MODULE.AUDIT_CONTRACT_HELPER_SHA256,
            "--runtime-binary-sha256": "5" * 64,
            "--runtime-config-sha256": "6" * 64,
            "--runtime-links-sha256": "7" * 64,
            "--dockerfile-sha256": "8" * 64,
            "--docker": "fake-docker",
            "--minimum-free-bytes-before-clone": "2048",
            "--minimum-free-bytes-after-clone": "1024",
        }
        options.update(overrides or {})
        if omit is not None:
            del options[omit]
        return [part for option in options.items() for part in option]

    def build_controller(
        self, temporary: str, overrides: dict[str, str] | None = None,
    ) -> object:
        """Construct the real controller from a parsed command line."""
        argv = self.controller_argv(temporary, overrides)
        run_directory = Path(temporary) / f"{MODULE.STATEFUL_RUN_PREFIX}{RUN_ID}"
        run_directory.mkdir(mode=0o700, exist_ok=True)
        return MODULE.UpgradeController(MODULE.build_parser().parse_args(argv))

    def final_image_item(self) -> dict:
        hop = MODULE.HOPS[-1]
        return {"Config": {
            "Labels": {
                "com.diva.qdrant.base-digest": "sha256:" + hop.digest,
                "com.diva.qdrant.base-reference": hop.reference,
                "com.diva.qdrant.dockerfile-sha256": "8" * 64,
                "com.diva.qdrant.runtime-contract": "rootless-readonly-scratch-v3",
            },
            "User": "1000:1000",
            "Entrypoint": ["/qdrant/qdrant"],
            "Cmd": list(MODULE.RUNTIME_COMMAND),
            "Env": list(MODULE.RUNTIME_ENV),
            "WorkingDir": "/qdrant",
            "Volumes": None,
        }}

    def audit_image_item(self, controller: object) -> dict:
        evidence = controller.audit_evidence
        return {"Config": {
            "Labels": {
                "com.diva.qdrant.base-digest": MODULE.AUDIT_BASE_DIGEST,
                "com.diva.qdrant.base-reference": MODULE.AUDIT_BASE_REFERENCE,
                "com.diva.qdrant.dockerfile-sha256": "8" * 64,
                "com.diva.qdrant.audit-contract": "offline-storage-audit-v3-alpine",
                "com.diva.qdrant.audit-contract-sha256": evidence["contractSha256"],
                "com.diva.qdrant.audit-contract-helper-sha256": evidence["contractHelperSha256"],
                "com.diva.qdrant.alpine-inventory-sha256": evidence["inventorySha256"],
                "com.diva.qdrant.audit-architecture": evidence["architecture"],
                "com.diva.qdrant.busybox-version": "1.37.0-r31",
                "com.diva.qdrant.busybox-binary-sha256": evidence["busyboxSha256"],
            },
            "User": "65534:65534",
            "Entrypoint": ["/bin/sh"],
            "Cmd": None,
            "WorkingDir": "",
            "Volumes": None,
        }}

    def volume_digests(self) -> dict[str, dict[str, str]]:
        old = {
            "structure": "1" * 64, "logicalStructure": "2" * 64, "content": "3" * 64,
            "entries": "12", "nonRootOwned": "0", "nonRootlessOwned": "12",
        }
        # Ownership conversion legitimately changes the uid/gid-bearing
        # structure digest and both ownership counts, and nothing else.
        owned = {**old, "structure": "4" * 64, "nonRootOwned": "12", "nonRootlessOwned": "0"}
        return {
            "old.digest.before": old,
            "candidate.digest.cloned": dict(old),
            "old.digest.after": dict(old),
            "candidate.digest.owned": owned,
            "old.digest.after-candidate-chown": dict(old),
        }

    def run_with_fakes(
        self,
        controller: object,
        calls: mock.Mock,
        *,
        final_image: dict | None = None,
        audit_image: dict | None = None,
        digests: dict | None = None,
    ) -> dict:
        """Run UpgradeController.run with every Docker-facing step faked.

        `calls` records the steps in order.  All hops are reported as already
        completed, so the run goes straight to the hardened-final phase.
        """
        final_image_id = controller.arguments.final_image_id
        images = {
            final_image_id: final_image or self.final_image_item(),
            controller.audit_image_id: audit_image or self.audit_image_item(controller),
        }
        digests = digests or self.volume_digests()
        image_ids = {
            hop.version: "sha256:" + format(index + 1, "x") * 64
            for index, hop in enumerate(MODULE.HOPS)
        }
        calls.phases = []

        def inspect(_runner: object, kind: str, reference: str) -> dict:
            if kind != "image" or reference not in images:
                raise AssertionError(f"unexpected inspect: {kind} {reference}")
            return copy.deepcopy(images[reference])

        def wait(_probe_image: str, _hop: object) -> dict:
            calls.phases.append(controller.journal.document["phase"])
            return copy.deepcopy(HARDENED_FINGERPRINT)

        calls.ensure_image.side_effect = lambda hop: image_ids[hop.version]
        calls.volume_tree_digest.side_effect = (
            lambda key, _name, _image, _volume: dict(digests[key])
        )
        calls.completed_hop.return_value = True
        calls.reconcile_validated_hop.side_effect = AssertionError("hop chain was not complete")
        calls.start_hop.side_effect = AssertionError("hop chain was not complete")
        calls.live_fingerprint.side_effect = AssertionError(
            "hardened final must use the retrying wait"
        )
        calls.wait_for_live_fingerprint.side_effect = wait
        calls.start_hardened_final.return_value = {
            "containerId": "f" * 64,
            "imageId": final_image_id,
            "volume": controller.candidate_volume,
            "network": controller.network,
            "running": True,
        }
        for name in (
            "ensure_image", "attest_audit_filesystem", "require_volume_capacity",
            "ensure_network", "ensure_volume", "stop_old", "volume_tree_digest",
            "clone_volume", "chown_candidate_fd_safe", "assert_hop_receipt_order",
            "completed_hop", "reconcile_validated_hop", "start_hop",
            "start_hardened_final", "wait_for_live_fingerprint", "live_fingerprint",
        ):
            setattr(controller, name, getattr(calls, name))
        with mock.patch.object(MODULE, "assert_old_identity", calls.assert_old_identity), \
                mock.patch.object(MODULE, "inspect_one", side_effect=inspect):
            return controller.run()

    def upgrade_container_item(self, controller: object, image_id: str, container_id: str) -> dict:
        return {
            "Id": container_id,
            "Image": image_id,
            "Config": {"User": "1000:1000"},
            "HostConfig": {
                "PortBindings": {}, "ReadonlyRootfs": True, "CapDrop": ["ALL"],
                "SecurityOpt": ["no-new-privileges"],
            },
            "Mounts": [{
                "Type": "volume", "Name": controller.candidate_volume,
                "Destination": "/qdrant/storage",
            }],
            "NetworkSettings": {"Networks": {controller.network: {}}},
            "State": {"Running": True},
        }

    def ownership_fixture(self) -> types.SimpleNamespace:
        filesystem = FakeOwnershipFilesystem()
        old_root = filesystem.add("dir")
        old_nested = filesystem.add_child(old_root, "nested", "dir")
        old_file = filesystem.add_child(old_nested, "point.bin", "file")
        candidate_root = filesystem.add("dir")
        candidate_nested = filesystem.add_child(candidate_root, "nested", "dir")
        candidate_file = filesystem.add_child(candidate_nested, "point.bin", "file")
        candidate_link = filesystem.add_child(
            candidate_root, "point.link", "symlink", target=candidate_file
        )
        # A clone may contain a symlink into the rollback tree; only the link
        # itself may change owner.
        escape_link = filesystem.add_child(
            candidate_root, "rollback.link", "symlink", target=old_root
        )

        def volume_item(name: str) -> dict:
            return {
                "Name": name,
                "Driver": "local",
                "Scope": "local",
                "Mountpoint": f"/var/lib/docker/volumes/{name}/_data",
                "CreatedAt": "2026-08-31T00:00:00Z",
                "Labels": {"com.diva.volume": name},
                "Options": {},
            }

        items = {
            "backend_qdrant_data": volume_item("backend_qdrant_data"),
            "candidate_volume": volume_item("candidate_volume"),
        }
        candidate_mount = Path(items["candidate_volume"]["Mountpoint"])
        filesystem.paths = {
            Path(items["backend_qdrant_data"]["Mountpoint"]): old_root,
            candidate_mount: candidate_root,
        }
        journal = MemoryJournal({
            "volume.create": MODULE.volume_projection(items["candidate_volume"]),
        })
        controller = object.__new__(MODULE.UpgradeController)
        controller.runner = object()
        controller.journal = journal
        controller.old = {
            "volume": "backend_qdrant_data",
            "volumeIdentity": MODULE.volume_projection(items["backend_qdrant_data"]),
        }
        controller.candidate_volume = "candidate_volume"
        return types.SimpleNamespace(
            filesystem=filesystem,
            controller=controller,
            journal=journal,
            items=items,
            candidate_mount=candidate_mount,
            candidate_root=candidate_root,
            candidate_nested=candidate_nested,
            old_inodes=(old_root, old_nested, old_file),
            candidate_inodes=(
                candidate_root, candidate_nested, candidate_file, candidate_link, escape_link,
            ),
        )

    def chown_with_fake_filesystem(self, fixture: types.SimpleNamespace) -> None:
        def inspect_volume(_runner: object, kind: str, reference: str) -> dict | None:
            self.assertEqual(kind, "volume")
            return fixture.items.get(reference)

        spawn = AssertionError("candidate ownership conversion must not spawn a process")
        with mock.patch.object(MODULE, "os", fixture.filesystem), \
                mock.patch.object(MODULE, "inspect_one", side_effect=inspect_volume), \
                mock.patch.object(subprocess, "run", side_effect=spawn), \
                mock.patch.object(subprocess, "Popen", side_effect=spawn):
            fixture.controller.chown_candidate_fd_safe()

    def test_helper_capabilities_accept_exact_docker_engine_name_formats(self) -> None:
        expected = ("CHOWN", "DAC_OVERRIDE")
        for capabilities in (
            ["CHOWN", "DAC_OVERRIDE"],
            ["CAP_CHOWN", "CAP_DAC_OVERRIDE"],
            ["CAP_DAC_OVERRIDE", "CHOWN"],
        ):
            with self.subTest(capabilities=capabilities):
                self.assertTrue(
                    MODULE.has_exact_linux_capabilities(capabilities, expected)
                )

    def test_helper_capabilities_reject_ambiguous_or_expanded_inventory(self) -> None:
        expected = ("CHOWN", "DAC_OVERRIDE")
        for capabilities in (
            None,
            "CAP_CHOWN",
            {},
            [],
            ["CAP_CHOWN"],
            ["CAP_CHOWN", "CAP_DAC_OVERRIDE", "CAP_SYS_ADMIN"],
            ["CHOWN", "CAP_CHOWN", "DAC_OVERRIDE"],
            ["CAP_", "CAP_DAC_OVERRIDE"],
            ["CAP_CAP_CHOWN", "CAP_DAC_OVERRIDE"],
            ["cap_chown", "CAP_DAC_OVERRIDE"],
            [1, "CAP_DAC_OVERRIDE"],
        ):
            with self.subTest(capabilities=capabilities):
                self.assertFalse(
                    MODULE.has_exact_linux_capabilities(capabilities, expected)
                )

    def test_volume_inspect_treats_exact_lowercase_engine_absence_as_missing(self) -> None:
        volume = "diva_qdrant_candidate_20260902T112002Z-1063826"

        class MissingVolumeRunner:
            def __init__(self, detail: str) -> None:
                self.detail = detail

            def docker_read(self, *arguments: str) -> str:
                self.arguments = arguments
                raise MODULE.UpgradeError(
                    f"command failed (1): /usr/bin/docker: {self.detail}"
                )

        absences = (
            f"Error response from daemon: get {volume}: no such volume",
            f"Error response from daemon: No such volume: {volume}",
            f"Error: No such volume: {volume}",
        )
        for detail in absences:
            runner = MissingVolumeRunner(detail)
            with self.subTest(detail=detail):
                self.assertIsNone(MODULE.inspect_one(runner, "volume", volume))
                self.assertEqual(runner.arguments, ("volume", "inspect", volume))

    def test_capacity_check_records_available_bytes_and_accepts_floor(self) -> None:
        class Journal:
            def __init__(self) -> None:
                self.document: dict = {}
                self.commits = 0

            def _commit(self) -> None:
                self.commits += 1

        with tempfile.TemporaryDirectory() as temporary:
            controller = object.__new__(MODULE.UpgradeController)
            controller.runner = object()
            controller.journal = Journal()
            volume = {"Mountpoint": str(Path(temporary).resolve())}
            filesystem = types.SimpleNamespace(f_bavail=80, f_frsize=1024)
            with (
                mock.patch.object(MODULE, "inspect_one", return_value=volume),
                mock.patch.object(MODULE.os, "statvfs", return_value=filesystem, create=True),
            ):
                available = controller.require_volume_capacity("before-clone", "old", 70 * 1024)
            self.assertEqual(available, 80 * 1024)
            self.assertEqual(controller.journal.commits, 1)
            self.assertEqual(
                controller.journal.document["capacityChecks"]["before-clone"]["minimumBytes"],
                70 * 1024,
            )

    def test_capacity_check_refuses_below_floor(self) -> None:
        class Journal:
            document: dict = {}

            def _commit(self) -> None:
                pass

        with tempfile.TemporaryDirectory() as temporary:
            controller = object.__new__(MODULE.UpgradeController)
            controller.runner = object()
            controller.journal = Journal()
            volume = {"Mountpoint": str(Path(temporary).resolve())}
            filesystem = types.SimpleNamespace(f_bavail=29, f_frsize=1024)
            with (
                mock.patch.object(MODULE, "inspect_one", return_value=volume),
                mock.patch.object(MODULE.os, "statvfs", return_value=filesystem, create=True),
            ):
                with self.assertRaisesRegex(MODULE.UpgradeError, "insufficient free space"):
                    controller.require_volume_capacity("after-clone", "candidate", 30 * 1024)

    def test_volume_inspect_does_not_hide_unbound_lowercase_errors(self) -> None:
        volume = "diva_qdrant_candidate_20260902T112002Z-1063826"

        class FailingRunner:
            def __init__(self, detail: str) -> None:
                self.detail = detail

            def docker_read(self, *_arguments: str) -> str:
                raise MODULE.UpgradeError(
                    f"command failed (1): /usr/bin/docker: {self.detail}"
                )

        failures = (
            "Error response from daemon: get another_volume: no such volume",
            "exec /usr/bin/docker: no such file or directory",
            "exec /usr/bin/docker: No such file or directory",
            "Error response from daemon: endpoint not found",
            "Error response from daemon: No such volume: another_volume",
            "Error: No such volume: DIVA_QDRANT_CANDIDATE_20260902T112002Z-1063826",
        )
        for detail in failures:
            with self.subTest(detail=detail), self.assertRaises(MODULE.UpgradeError):
                MODULE.inspect_one(FailingRunner(detail), "volume", volume)

    def test_standalone_process_boundary_is_root_only_and_rejects_docker_routing(self) -> None:
        for key in (
            "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY",
            "DOCKER_TLS_FUTURE_ENDPOINT",
        ):
            with self.subTest(key=key), self.assertRaises(MODULE.UpgradeError):
                MODULE.establish_standalone_boundary(
                    {key: ""}, effective_uid=0, effective_gid=0
                )
        with self.assertRaises(MODULE.UpgradeError):
            MODULE.establish_standalone_boundary({}, effective_uid=1000, effective_gid=1000)
        with self.assertRaises(MODULE.UpgradeError):
            MODULE.establish_standalone_boundary(
                {MODULE.TEST_MODE_ENV: "1", MODULE.TEST_STATE_ROOT_ENV: "/tmp/qdrant-test"},
                effective_uid=0,
                effective_gid=0,
            )
        for incomplete in (
            {MODULE.TEST_MODE_ENV: "1"},
            {MODULE.TEST_STATE_ROOT_ENV: "/tmp/qdrant-test"},
            {MODULE.TEST_MODE_ENV: "0", MODULE.TEST_STATE_ROOT_ENV: "/tmp/qdrant-test"},
        ):
            with self.subTest(incomplete=incomplete), self.assertRaises(MODULE.UpgradeError):
                MODULE.establish_standalone_boundary(
                    incomplete, effective_uid=1000, effective_gid=1000
                )

    def test_standalone_paths_are_exact_and_never_create_or_chmod_the_parent(self) -> None:
        run_id = "20260831T010203Z-123"
        with tempfile.TemporaryDirectory() as temporary:
            state_root = Path(temporary) / "state"
            run_directory = state_root / f"stateful-{run_id}"
            state_root.mkdir(mode=0o700)
            run_directory.mkdir(mode=0o700)
            fixture_uid = getattr(os, "geteuid", lambda: 1000)()
            fixture_gid = getattr(os, "getegid", lambda: 1000)()
            if os.name == "posix" and fixture_uid == 0:
                fixture_uid = 1000
                fixture_gid = 1000
                os.chown(state_root, fixture_uid, fixture_gid)
                os.chown(run_directory, fixture_uid, fixture_gid)
            os.chmod(state_root, 0o700)
            os.chmod(run_directory, 0o700)
            if os.name == "posix":
                for path in (state_root, run_directory):
                    info = path.stat()
                    self.assertEqual((info.st_uid, info.st_gid), (fixture_uid, fixture_gid))
                    self.assertEqual(stat.S_IMODE(info.st_mode), 0o700)
            boundary = MODULE.establish_standalone_boundary(
                {
                    MODULE.TEST_MODE_ENV: "1",
                    MODULE.TEST_STATE_ROOT_ENV: str(state_root),
                },
                effective_uid=fixture_uid,
                effective_gid=fixture_gid,
            )
            arguments = types.SimpleNamespace(
                run_id=run_id,
                journal=str(run_directory / MODULE.JOURNAL_BASENAME),
                output=str(run_directory / MODULE.RESULT_BASENAME),
                docker="fake-docker",
            )
            MODULE.validate_standalone_paths(arguments, boundary)
            if os.name == "posix":
                wrong_owner = MODULE.StandaloneBoundary(
                    state_root, fixture_uid + 1, fixture_gid, True
                )
                with self.assertRaisesRegex(
                    MODULE.UpgradeError, "private state directory metadata is unsafe"
                ):
                    MODULE.validate_standalone_paths(arguments, wrong_owner)
            before_mode = stat.S_IMODE(run_directory.stat().st_mode)
            arguments.output = str(state_root / MODULE.RESULT_BASENAME)
            with self.assertRaises(MODULE.UpgradeError):
                MODULE.validate_standalone_paths(arguments, boundary)
            self.assertEqual(stat.S_IMODE(run_directory.stat().st_mode), before_mode)

    def test_controller_construction_never_creates_or_chmods_the_run_directory(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            arguments = MODULE.build_parser().parse_args(self.controller_argv(temporary))
            journal = Path(arguments.journal)
            run_directory = journal.parent
            with self.assertRaisesRegex(MODULE.UpgradeError, "pre-created private run directory"):
                MODULE.UpgradeController(arguments)
            self.assertFalse(run_directory.exists())

            run_directory.mkdir()
            os.chmod(run_directory, 0o750)
            before_mode = stat.S_IMODE(run_directory.stat().st_mode)
            chmodded: list[Path] = []
            real_chmod = os.chmod

            def record_chmod(path: object, mode: int, *rest: object, **options: object) -> None:
                chmodded.append(Path(path))
                real_chmod(path, mode, *rest, **options)

            refused = AssertionError("controller construction must not create, chmod or spawn")
            with mock.patch.object(MODULE.os, "chmod", side_effect=record_chmod), \
                    mock.patch.object(MODULE.os, "mkdir", side_effect=refused), \
                    mock.patch.object(MODULE.os, "makedirs", side_effect=refused), \
                    mock.patch.object(Path, "mkdir", side_effect=refused), \
                    mock.patch.object(Path, "chmod", side_effect=refused), \
                    mock.patch.object(subprocess, "run", side_effect=refused), \
                    mock.patch.object(subprocess, "Popen", side_effect=refused):
                MODULE.UpgradeController(arguments)
            # Only the journal file itself is chmodded (by its atomic write).
            self.assertEqual(set(chmodded), {journal})
            self.assertEqual(stat.S_IMODE(run_directory.stat().st_mode), before_mode)
            self.assertTrue(journal.is_file())

    def test_production_standalone_paths_use_only_the_fixed_root_and_children(self) -> None:
        run_id = "20260831T010203Z-123"
        run_directory = MODULE.PRODUCTION_STATE_ROOT / f"stateful-{run_id}"
        boundary = MODULE.establish_standalone_boundary(
            {}, effective_uid=0, effective_gid=0
        )
        arguments = types.SimpleNamespace(
            run_id=run_id,
            journal=str(run_directory / MODULE.JOURNAL_BASENAME),
            output=str(run_directory / MODULE.RESULT_BASENAME),
            docker="/usr/bin/docker",
        )
        with mock.patch.object(MODULE, "_require_trusted_system_directory") as ancestry, \
                mock.patch.object(MODULE, "_require_secure_directory") as directory, \
                mock.patch.object(MODULE, "_require_secure_regular_or_absent") as output:
            MODULE.validate_standalone_paths(arguments, boundary)
        self.assertEqual(
            [call.args[0] for call in ancestry.call_args_list],
            [Path("/"), Path("/var"), Path("/var/lib")],
        )
        self.assertEqual(
            [call.args[0] for call in directory.call_args_list],
            [MODULE.PRODUCTION_STATE_ROOT, run_directory],
        )
        self.assertEqual(
            [call.args[0] for call in output.call_args_list],
            [
                run_directory / MODULE.JOURNAL_BASENAME,
                run_directory / MODULE.RESULT_BASENAME,
            ],
        )
        for changed in (
            {"journal": "/tmp/qdrant-storage-upgrade.json"},
            {"output": "/tmp/qdrant-storage-upgrade-result.json"},
            {"docker": "docker"},
        ):
            candidate = types.SimpleNamespace(**vars(arguments))
            for key, value in changed.items():
                setattr(candidate, key, value)
            with self.subTest(changed=changed), self.assertRaises(MODULE.UpgradeError):
                MODULE.validate_standalone_paths(candidate, boundary)

    def test_main_establishes_the_boundary_before_parsing_arguments(self) -> None:
        with mock.patch.object(
            MODULE, "establish_standalone_boundary",
            side_effect=MODULE.UpgradeError("boundary refused"),
        ) as boundary, mock.patch.object(MODULE, "build_parser") as build_parser:
            with self.assertRaisesRegex(MODULE.UpgradeError, "boundary refused"):
                MODULE.main(["--help"])
        boundary.assert_called_once_with()
        build_parser.assert_not_called()

        # Unpatched: ambient Docker routing is refused even for --help, which
        # argparse would otherwise answer by printing usage and exiting 0.
        output = io.StringIO()
        with mock.patch.dict(os.environ, {"DOCKER_HOST": "tcp://127.0.0.1:2375"}), \
                contextlib.redirect_stdout(output), \
                self.assertRaisesRegex(MODULE.UpgradeError, "ambient Docker endpoint"):
            MODULE.main(["--help"])
        self.assertEqual(output.getvalue(), "")

    def test_upgrade_chain_is_exact_and_cannot_skip_a_minor(self) -> None:
        self.assertEqual(
            [hop.version for hop in MODULE.HOPS],
            [
                "1.10.1", "1.11.5", "1.12.6", "1.13.6", "1.14.1",
                "1.15.5", "1.16.3", "1.17.1", "1.18.3", "1.19.0",
            ],
        )
        expected = {
            "1.10.1": "f0c9863ac7a98b8a8b01db259de35ae0ae79580bb2ccc685e848db3be9c1879e",
            "1.11.5": "4d7cb5cd2948b61d083581bc1c0a3509ce60ba8eb42e11fd54350d015ea403f6",
            "1.12.6": "b1a8dda0efdfe1443d3ab1847ade77c128af1d6f324af3de8bf6fbd3bd2d3ea2",
            "1.13.6": "d0de18974353178cb0a9bbfe4129e4268122d949a3bd89925fffb9bcfc5b8c1e",
            "1.14.1": "fc59f0ade2574cd64d15888a1095e6991e95ad25d4dd53733aa260c160fab6ac",
            "1.15.5": "48c12634a17d8d54f4e3fb95c2b081668039e6e4517ebba57be1882109199ae7",
            "1.16.3": "9dfabc51ededc48158899a288a19a04de1ab54a11d8c512e1c40eebbd5e2bc92",
            "1.17.1": "9ccb41c57d4297b082bfadeeb985359234c0497e6456a11b824a63a0e7a9cf65",
            "1.18.3": "affb67e1d6f2f93d7d20b90d238a7d4b974d36351c162e73bda794e4b2e03483",
            "1.19.0": "a0e04fe623cb064502cd869cefc1dc7ce359d8edd481063b5bd351c0a0a2c91e",
        }
        self.assertEqual({hop.version: hop.digest for hop in MODULE.HOPS}, expected)
        vulnerable = next(hop for hop in MODULE.HOPS if hop.version == "1.15.5")
        self.assertFalse(vulnerable.unprivileged)

    def test_journal_is_canonical_owner_only_and_resumable(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "journal.json"
            initial = self.initial()
            journal = MODULE.DurableJournal(path, copy.deepcopy(initial))
            if os.name == "posix":
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(path.read_bytes(), MODULE.canonical_bytes(json.loads(path.read_bytes())))
            journal.intent("volume.create", "volume-create", "candidate", ["docker", "volume", "create"])
            journal.receipt("volume.create", {"name": "candidate", "driver": "local"})
            resumed = MODULE.DurableJournal(path, copy.deepcopy(initial))
            self.assertTrue(resumed.has_receipt("volume.create"))

    def test_journal_rejects_parameter_drift_tamper_and_receipt_without_intent(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "journal.json"
            initial = self.initial()
            journal = MODULE.DurableJournal(path, copy.deepcopy(initial))
            with self.assertRaises(MODULE.UpgradeError):
                journal.receipt("missing", {"status": "impossible"})
            changed = copy.deepcopy(initial)
            changed["old"]["containerId"] = "f" * 64
            with self.assertRaises(MODULE.UpgradeError):
                MODULE.DurableJournal(path, changed)
            document = json.loads(path.read_text(encoding="utf-8"))
            path.write_text(json.dumps(document, indent=2) + "\n", encoding="utf-8")
            os.chmod(path, 0o600)
            with self.assertRaises(MODULE.UpgradeError):
                MODULE.DurableJournal(path, copy.deepcopy(initial))

    def test_root_attested_runtime_is_bounded_canonical_and_never_spawns_a_venv(self) -> None:
        document = self.runtime_attestation_document()
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "runtime-attestation.json"
            path.write_bytes(MODULE.canonical_bytes(document))
            os.chmod(path, 0o600)
            loaded, digest = MODULE.load_runtime_attestation(str(path))
            self.assertEqual(loaded, document)
            self.assertEqual(digest, MODULE.sha256_bytes(MODULE.canonical_bytes(document)))
            path.write_text(json.dumps(document, indent=2) + "\n", encoding="utf-8")
            os.chmod(path, 0o600)
            with self.assertRaises(MODULE.UpgradeError):
                MODULE.load_runtime_attestation(str(path))
        # "Never anywhere in the controller" cannot be shown by running the
        # paths a test reaches, so these three stay source checks.
        self.assertNotIn("pipeline_python", SOURCE)
        self.assertNotIn("pipeline_venv", SOURCE)
        self.assertNotIn("qdrant_client", SOURCE)

    def test_cli_requires_runtime_attestation_and_offline_audit_evidence(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            parsed = MODULE.build_parser().parse_args(self.controller_argv(temporary))
            self.assertEqual(parsed.runtime_links_sha256, "7" * 64)
            for flag in (
                "--runtime-attestation",
                "--audit-image-id",
                "--audit-architecture",
                "--audit-contract-helper-sha256",
                "--runtime-links-sha256",
            ):
                with self.subTest(flag=flag):
                    errors = io.StringIO()
                    with contextlib.redirect_stderr(errors), \
                            self.assertRaises(SystemExit) as raised:
                        MODULE.build_parser().parse_args(
                            self.controller_argv(temporary, omit=flag)
                        )
                    self.assertEqual(raised.exception.code, 2)
                    self.assertIn("the following arguments are required: " + flag, errors.getvalue())

    def test_controller_binds_runtime_and_audit_evidence_into_the_journal(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            controller = self.build_controller(temporary)
            expected = controller.journal.document["expected"]
            self.assertEqual(expected["runtimeEvidence"], {
                "binarySha256": "5" * 64,
                "configTreeSha256": "6" * 64,
                "linksSha256": "7" * 64,
                "dockerfileSha256": "8" * 64,
                "baseReference": MODULE.HOPS[-1].reference,
            })
            self.assertEqual(
                expected["pipelineRuntimeAttestation"], self.runtime_attestation_document()
            )
            self.assertEqual(expected["auditImageId"], "sha256:" + "9" * 64)
            self.assertEqual(expected["finalImageId"], "sha256:" + "c" * 64)

    def test_offline_audit_evidence_must_match_the_pinned_architecture_map(self) -> None:
        x86 = MODULE.AUDIT_ARCH_CONTRACTS["x86_64"]
        arm = MODULE.AUDIT_ARCH_CONTRACTS["aarch64"]
        for architecture, contract in (("x86_64", x86), ("aarch64", arm)):
            with self.subTest(architecture=architecture), tempfile.TemporaryDirectory() as temporary:
                controller = self.build_controller(temporary, {
                    "--audit-architecture": architecture,
                    "--audit-busybox-sha256": contract["busyboxSha256"],
                    "--audit-contract-sha256": contract["contractSha256"],
                })
                self.assertEqual(controller.audit_evidence["architecture"], architecture)
        rejected = {
            "unsupported-architecture": (
                {"--audit-architecture": "amd64"}, "architecture is unsupported",
            ),
            "other-architecture-busybox": (
                {"--audit-busybox-sha256": x86["busyboxSha256"]}, "pinned architecture map",
            ),
            "other-architecture-contract": (
                {"--audit-contract-sha256": x86["contractSha256"]}, "pinned architecture map",
            ),
            "inventory": ({"--audit-inventory-sha256": "0" * 64}, "pinned architecture map"),
            "contract-helper": (
                {"--audit-contract-helper-sha256": "0" * 64}, "pinned architecture map",
            ),
        }
        for label, (overrides, message) in rejected.items():
            with self.subTest(label=label), tempfile.TemporaryDirectory() as temporary:
                with self.assertRaisesRegex(MODULE.UpgradeError, message):
                    self.build_controller(temporary, overrides)
                journal = Path(temporary) / f"{MODULE.STATEFUL_RUN_PREFIX}{RUN_ID}" / MODULE.JOURNAL_BASENAME
                self.assertFalse(journal.exists())

    def test_volume_projection_binds_storage_identity(self) -> None:
        item = {
            "Name": "candidate",
            "Driver": "local",
            "Scope": "local",
            "Mountpoint": "/var/lib/docker/volumes/candidate/_data",
            "CreatedAt": "2026-08-31T01:02:03Z",
            "Labels": {"com.diva.run": "run"},
            "Options": {},
        }
        projection = MODULE.volume_projection(item)
        self.assertEqual(projection["name"], "candidate")
        self.assertRegex(projection["labelsSha256"], r"^[0-9a-f]{64}$")
        tampered = copy.deepcopy(item)
        tampered["Labels"]["com.diva.run"] = "other"
        self.assertNotEqual(
            MODULE.volume_projection(tampered)["labelsSha256"],
            projection["labelsSha256"],
        )

    def test_hop_runtime_rejects_ports_second_network_and_old_volume(self) -> None:
        image_id = "sha256:" + "a" * 64
        item = {
            "Id": "b" * 64,
            "Image": image_id,
            "Config": {"User": "1000:1000"},
            "HostConfig": {
                "PortBindings": {},
                "ReadonlyRootfs": True,
                "CapDrop": ["ALL"],
                "SecurityOpt": ["no-new-privileges"],
            },
            "Mounts": [{
                "Type": "volume", "Name": "candidate", "Destination": "/qdrant/storage",
            }],
            "NetworkSettings": {"Networks": {"upgrade": {}}},
            "State": {"Running": True},
        }
        projection = MODULE.container_projection(item, "candidate", "upgrade", image_id)
        self.assertTrue(projection["running"])
        mutations = {
            "public-port": lambda value: value["HostConfig"].__setitem__(
                "PortBindings", {"6333/tcp": [{"HostIp": "0.0.0.0", "HostPort": "6333"}]}
            ),
            "second-network": lambda value: value["NetworkSettings"]["Networks"].__setitem__(
                "backend_default", {}
            ),
            "old-volume": lambda value: value["Mounts"][0].__setitem__("Name", "backend_qdrant_data"),
            "root": lambda value: value["Config"].__setitem__("User", "0:0"),
        }
        for label, mutation in mutations.items():
            with self.subTest(label=label):
                changed = copy.deepcopy(item)
                mutation(changed)
                with self.assertRaises(MODULE.UpgradeError):
                    MODULE.container_projection(changed, "candidate", "upgrade", image_id)

    def test_run_unique_names_and_ids_are_fail_closed(self) -> None:
        self.assertEqual(MODULE.require_name("diva_qdrant_candidate_run-1", "test"), "diva_qdrant_candidate_run-1")
        for value in ("", "../candidate", "candidate/name", "candidate name", "-candidate"):
            with self.subTest(value=value), self.assertRaises(MODULE.UpgradeError):
                MODULE.require_name(value, "test")
        with self.assertRaises(MODULE.UpgradeError):
            MODULE.require_image_id("sha256:" + "g" * 64, "test")

    def test_upgrade_hops_have_no_public_port_or_implicit_cleanup(self) -> None:
        # Exact argv: only the run-unique internal network, no --publish/-p,
        # no --rm (the stopped container is evidence) and --restart no.
        for phase in ("hop", "hardened-final"):
            with self.subTest(phase=phase), tempfile.TemporaryDirectory() as temporary:
                controller, image_ids = self.make_resume_controller(temporary)
                hop = MODULE.HOPS[0]
                if phase == "hop":
                    image_id = image_ids[hop.version]
                    name = f"diva_qhop_{RUN_ID}_{hop.key}"
                else:
                    image_id = "sha256:" + "c" * 64
                    name = f"diva_qfinal_{RUN_ID}"
                controller.runner = RecordingRunner()
                item = self.upgrade_container_item(controller, image_id, "a" * 64)
                with mock.patch.object(MODULE, "container_by_name", side_effect=(None, item)):
                    if phase == "hop":
                        projection = controller.start_hop(hop, image_id)
                    else:
                        projection = controller.start_hardened_final(image_id)
                self.assertTrue(projection["running"])
                self.assertEqual(controller.runner.mutations, [(
                    "run", "-d", "--name", name,
                    "--network", controller.network,
                    "--network-alias", "qdrant-upgrade", "--read-only",
                    "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777",
                    "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
                    "--user", "1000:1000", "--pids-limit", "512", "--memory", "8g",
                    "--restart", "no",
                    "--volume", f"{controller.candidate_volume}:/qdrant/storage",
                    "--env", "QDRANT__SERVICE__GRPC_PORT=6334",
                    "--env", "QDRANT__STORAGE__SNAPSHOTS_PATH=/qdrant/storage/snapshots",
                    "--env", "QDRANT__TELEMETRY_DISABLED=true",
                    image_id,
                )])

    def clone_helper_item(self, controller: object, image_id: str, *, source_writable: bool) -> dict:
        return {
            "Id": "c" * 64,
            "Image": image_id,
            "Config": {
                "User": "0:0",
                "Entrypoint": ["/bin/cp"],
                "Cmd": ["-a", "/source/.", "/target/"],
                "Labels": {
                    "com.diva.role": "qdrant-offline-helper",
                    "com.diva.run": RUN_ID,
                    "com.diva.operation": "volume.clone",
                },
            },
            "HostConfig": {
                "NetworkMode": "none",
                "ReadonlyRootfs": True,
                "CapDrop": ["ALL"],
                "CapAdd": ["CAP_CHOWN", "CAP_DAC_OVERRIDE"],
                "SecurityOpt": ["no-new-privileges"],
            },
            "Mounts": [
                {"Destination": "/source", "Name": "backend_qdrant_data", "RW": source_writable},
                {"Destination": "/target", "Name": controller.candidate_volume, "RW": True},
            ],
            "State": {"Running": False, "ExitCode": 0},
        }

    def test_clone_mounts_the_rollback_volume_read_only(self) -> None:
        image_id = "sha256:" + "9" * 64
        with tempfile.TemporaryDirectory() as temporary:
            controller, _ = self.make_resume_controller(temporary)
            controller.old = {"volume": "backend_qdrant_data"}
            controller.runner = RecordingRunner()
            item = self.clone_helper_item(controller, image_id, source_writable=False)
            with mock.patch.object(MODULE, "container_by_name", side_effect=(None, item)):
                controller.clone_volume(image_id)
            self.assertEqual(controller.runner.mutations, [(
                "run", "--name", f"diva_qclone_{RUN_ID}", "--network", "none", "--read-only",
                "--cap-drop", "ALL", "--cap-add", "CHOWN", "--cap-add", "DAC_OVERRIDE",
                "--security-opt", "no-new-privileges", "--user", "0:0",
                "--label", "com.diva.role=qdrant-offline-helper",
                "--label", f"com.diva.run={RUN_ID}",
                "--label", "com.diva.operation=volume.clone",
                "--volume", "backend_qdrant_data:/source:ro",
                "--volume", f"{controller.candidate_volume}:/target:rw",
                "--entrypoint", "/bin/cp", image_id, "-a", "/source/.", "/target/",
            )])
            self.assertEqual(
                controller.journal.receipt_payload("volume.clone")["mounts"]["/source"],
                {"name": "backend_qdrant_data", "readOnly": True},
            )
        # Docker reporting the rollback volume as writable is refused.
        with tempfile.TemporaryDirectory() as temporary:
            controller, _ = self.make_resume_controller(temporary)
            controller.old = {"volume": "backend_qdrant_data"}
            controller.runner = RecordingRunner()
            item = self.clone_helper_item(controller, image_id, source_writable=True)
            with mock.patch.object(MODULE, "container_by_name", side_effect=(None, item)), \
                    self.assertRaisesRegex(MODULE.UpgradeError, "helper runtime contract mismatch"):
                controller.clone_volume(image_id)
            self.assertIsNone(controller.journal.receipt_payload("volume.clone"))

    def test_volume_digest_helper_is_offline_read_only_and_kept_as_evidence(self) -> None:
        image_id = "sha256:" + "9" * 64
        container_id = "d" * 64
        name = f"diva_qdigest_old0_{RUN_ID}"
        digests = self.volume_digests()["old.digest.before"]
        logs = "".join(f"{field}={value}\n" for field, value in digests.items())
        with tempfile.TemporaryDirectory() as temporary:
            controller, _ = self.make_resume_controller(temporary)
            controller.runner = RecordingRunner(logs)
            item = {"Id": container_id, "Image": image_id, "State": {"Running": False, "ExitCode": 0}}
            with mock.patch.object(MODULE, "container_by_name", side_effect=(None, item)):
                values = controller.volume_tree_digest(
                    "old.digest.before", name, image_id, "backend_qdrant_data"
                )
            self.assertEqual(values, digests)
            (argv,) = controller.runner.mutations
            # No --rm: the exited helper is removed by nobody, so its logs stay.
            self.assertEqual(argv[:-1], (
                "run", "--name", name, "--network", "none", "--read-only",
                "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "0:0",
                "--volume", "backend_qdrant_data:/volume:ro",
                "--entrypoint", "/bin/sh", image_id, "-ec",
            ))
            self.assertEqual(controller.runner.reads, [("logs", container_id)])

    def test_probe_uses_the_exact_api_busybox_wget_transport(self) -> None:
        output = '{"result":{"version":"1.10.1"}}\n'
        container_id = "f" * 64
        probe_image = "sha256:" + "d" * 64

        class ProbeJournal:
            def __init__(self) -> None:
                self.document = {"phase": "hop-1.10.1", "probeSequence": 0}
                self.intents: list[tuple] = []
                self.receipts: list[tuple] = []

            def _commit(self) -> None:
                return None

            def intent(self, *arguments: object) -> None:
                self.intents.append(arguments)

            def receipt(self, *arguments: object) -> None:
                self.receipts.append(arguments)

        class ProbeRunner:
            def __init__(self) -> None:
                self.mutations: list[tuple[str, ...]] = []
                self.reads: list[tuple[str, ...]] = []

            def docker_mutation(self, *arguments: str) -> str:
                self.mutations.append(arguments)
                return output if arguments[0] == "run" else ""

            def docker_read(self, *arguments: str) -> str:
                self.reads.append(arguments)
                if arguments[0] == "logs":
                    return output
                raise AssertionError(f"unexpected Docker read: {arguments!r}")

        journal = ProbeJournal()
        runner = ProbeRunner()
        controller = object.__new__(MODULE.UpgradeController)
        controller.arguments = types.SimpleNamespace(
            docker="/usr/bin/docker", run_id="20260831T010203Z-123"
        )
        controller.network = "diva_qdrant_upgrade_20260831T010203Z-123"
        controller.journal = journal
        controller.runner = runner
        probe_identity = "1\0hop-1.10.1\0GET\0/collections"
        probe_name = (
            "diva_qprobe_20260831T010203Z-123_"
            + MODULE.hashlib.sha256(probe_identity.encode()).hexdigest()[:12]
        )
        item = {"Id": container_id, "State": {"Running": False, "ExitCode": 0}}

        with mock.patch.object(
            MODULE, "container_by_name", side_effect=(None, item, None)
        ):
            self.assertEqual(
                controller.probe_http(probe_image, "/collections"), output
            )

        expected_run = (
            "run", "--name", probe_name,
            "--network", controller.network,
            "--read-only", "--cap-drop", "ALL",
            "--security-opt", "no-new-privileges",
            "--entrypoint", "/bin/busybox", probe_image,
            "wget", "-q", "-T", "30", "-O", "-",
            "http://qdrant-upgrade:6333/collections",
        )
        self.assertEqual(runner.mutations, [expected_run, ("rm", container_id)])
        self.assertEqual(runner.reads, [("logs", container_id)])
        self.assertEqual(journal.intents[0][3], ("/usr/bin/docker", *expected_run))
        self.assertNotIn("curl", expected_run)

    def test_probe_transport_exit_126_and_127_are_terminal_after_evidence_cleanup(self) -> None:
        for exit_code in (126, 127):
            with self.subTest(exit_code=exit_code):
                container_id = "e" * 64
                timeline: list[tuple[object, ...]] = []

                class ProbeJournal:
                    def __init__(self) -> None:
                        self.document = {"phase": "hop-1.10.1", "probeSequence": 0}
                        self.receipt_keys: list[str] = []

                    def _commit(self) -> None:
                        return None

                    def intent(
                        self,
                        key: str,
                        _operation: str,
                        _target: str,
                        command: tuple[str, ...],
                    ) -> None:
                        if key.endswith(".remove"):
                            timeline.append(("remove-intent", key, command))

                    def receipt(self, key: str, observed: object) -> None:
                        self.receipt_keys.append(key)
                        event = (
                            "absence-receipt"
                            if key.endswith(".remove")
                            else "probe-receipt"
                        )
                        timeline.append((event, key, observed))

                class ProbeRunner:
                    def __init__(self) -> None:
                        self.mutations: list[tuple[str, ...]] = []

                    def docker_mutation(self, *arguments: str) -> str:
                        self.mutations.append(arguments)
                        if arguments[0] == "run":
                            raise MODULE.UpgradeError(
                                f"command failed ({exit_code}): /usr/bin/docker"
                            )
                        timeline.append(("exact-rm", arguments))
                        return ""

                    def docker_read(self, *arguments: str) -> str:
                        self.assert_logs(arguments)
                        return ""

                    @staticmethod
                    def assert_logs(arguments: tuple[str, ...]) -> None:
                        if arguments != ("logs", container_id):
                            raise AssertionError(f"unexpected Docker read: {arguments!r}")

                controller = object.__new__(MODULE.UpgradeController)
                controller.arguments = types.SimpleNamespace(
                    docker="/usr/bin/docker", run_id="20260831T010203Z-123"
                )
                controller.network = "diva_qdrant_upgrade_20260831T010203Z-123"
                controller.journal = ProbeJournal()
                controller.runner = ProbeRunner()
                item = {
                    "Id": container_id,
                    "State": {"Running": False, "ExitCode": exit_code},
                }

                with mock.patch.object(
                    MODULE, "container_by_name", side_effect=(None, item, None)
                ):
                    try:
                        controller.probe_http(
                            "sha256:" + "d" * 64, "/collections"
                        )
                    except MODULE.ProbeTransportError as error:
                        self.assertRegex(
                            str(error),
                            f"transport is unavailable \\(exit {exit_code}\\)",
                        )
                        timeline.append(("ProbeTransportError", exit_code))
                    else:
                        self.fail("probe transport failure did not escape immediately")

                probe_key = controller.journal.receipt_keys[0]
                self.assertEqual(
                    controller.journal.receipt_keys,
                    [probe_key, probe_key + ".remove"],
                )
                self.assertEqual(
                    controller.runner.mutations[-1], ("rm", container_id)
                )
                self.assertEqual(
                    timeline,
                    [
                        (
                            "probe-receipt",
                            probe_key,
                            {
                                "containerId": container_id,
                                "outputSha256": MODULE.sha256_bytes(b""),
                                "exitCode": exit_code,
                            },
                        ),
                        (
                            "remove-intent",
                            probe_key + ".remove",
                            ("/usr/bin/docker", "rm", container_id),
                        ),
                        ("exact-rm", ("rm", container_id)),
                        (
                            "absence-receipt",
                            probe_key + ".remove",
                            {"containerId": container_id, "absent": True},
                        ),
                        ("ProbeTransportError", exit_code),
                    ],
                )

    def test_probe_transport_failure_bypasses_the_health_retry_loop(self) -> None:
        controller = object.__new__(MODULE.UpgradeController)
        controller.arguments = types.SimpleNamespace(health_timeout=7200)
        controller.live_fingerprint = mock.Mock(
            side_effect=MODULE.ProbeTransportError("missing BusyBox transport")
        )
        with mock.patch.object(
            MODULE.time, "monotonic", side_effect=(100.0, 100.0)
        ), mock.patch.object(MODULE.time, "sleep") as sleep, self.assertRaises(
            MODULE.ProbeTransportError
        ):
            controller.wait_for_live_fingerprint(
                "sha256:" + "d" * 64, MODULE.HOPS[0]
            )
        controller.live_fingerprint.assert_called_once()
        sleep.assert_not_called()

    def test_retryable_probe_failures_sleep_once_then_return_the_fingerprint(self) -> None:
        expected = {"version": MODULE.HOPS[0].version, "collections": {}}
        failures = (
            ("upgrade", MODULE.UpgradeError("Qdrant is still starting")),
            ("json", json.JSONDecodeError("incomplete response", "{", 1)),
        )
        for label, failure in failures:
            with self.subTest(failure=label):
                controller = object.__new__(MODULE.UpgradeController)
                controller.arguments = types.SimpleNamespace(health_timeout=30)
                controller.live_fingerprint = mock.Mock(
                    side_effect=(failure, expected)
                )
                with mock.patch.object(
                    MODULE.time,
                    "monotonic",
                    side_effect=(100.0, 100.0, 102.0),
                ), mock.patch.object(MODULE.time, "sleep") as sleep:
                    result = controller.wait_for_live_fingerprint(
                        "sha256:" + "d" * 64, MODULE.HOPS[0]
                    )
                self.assertIs(result, expected)
                self.assertEqual(controller.live_fingerprint.call_count, 2)
                sleep.assert_called_once_with(2)

    def test_hardened_final_retries_initial_exit_one_upgrade_error(self) -> None:
        expected = {"version": MODULE.HOPS[-1].version, "collections": {}}
        controller = object.__new__(MODULE.UpgradeController)
        controller.arguments = types.SimpleNamespace(health_timeout=30)
        controller.live_fingerprint = mock.Mock(
            side_effect=(
                MODULE.UpgradeError("Qdrant internal probe failed with exit 1"),
                expected,
            )
        )
        with mock.patch.object(
            MODULE.time,
            "monotonic",
            side_effect=(100.0, 100.0, 102.0),
        ), mock.patch.object(MODULE.time, "sleep") as sleep:
            result = controller.wait_for_live_fingerprint(
                "sha256:" + "d" * 64, MODULE.HOPS[-1]
            )
        self.assertIs(result, expected)
        self.assertEqual(controller.live_fingerprint.call_count, 2)
        sleep.assert_called_once_with(2)

    def test_run_validates_hardened_final_through_the_retrying_wait(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            controller = self.build_controller(temporary)
            calls = mock.Mock(unsafe=True)
            result = self.run_with_fakes(controller, calls)
            self.assertEqual(result["status"], "ready-for-coupled-cutover")
            self.assertEqual(result["runtimeEvidence"]["linksSha256"], "7" * 64)
            calls.wait_for_live_fingerprint.assert_called_once_with(
                "sha256:" + "d" * 64, MODULE.HOPS[-1]
            )
            self.assertEqual(calls.phases, ["hardened-final"])
            calls.live_fingerprint.assert_not_called()
            self.assertEqual(
                controller.journal.receipt_payload("final.hardened.validated")["fingerprintSha256"],
                MODULE.sha256_bytes(MODULE.canonical_bytes(HARDENED_FINGERPRINT)),
            )
            # The audit image attests its filesystem once, while the rollback
            # Qdrant is still running.
            order = [name for name, _arguments, _options in calls.mock_calls]
            self.assertEqual(order.count("attest_audit_filesystem"), 1)
            self.assertLess(order.index("attest_audit_filesystem"), order.index("stop_old"))

    def test_hardened_final_transport_error_remains_immediate(self) -> None:
        controller = object.__new__(MODULE.UpgradeController)
        controller.arguments = types.SimpleNamespace(health_timeout=7200)
        controller.live_fingerprint = mock.Mock(
            side_effect=MODULE.ProbeTransportError(
                "Qdrant internal probe transport is unavailable (exit 127)"
            )
        )
        with mock.patch.object(
            MODULE.time, "monotonic", side_effect=(100.0, 100.0)
        ), mock.patch.object(MODULE.time, "sleep") as sleep, self.assertRaises(
            MODULE.ProbeTransportError
        ):
            controller.wait_for_live_fingerprint(
                "sha256:" + "d" * 64, MODULE.HOPS[-1]
            )
        controller.live_fingerprint.assert_called_once()
        sleep.assert_not_called()

    def live_fingerprint_fixture(
        self,
        indexed_vectors_count: object,
        *,
        live_points_count: int = 768343,
    ) -> tuple[object, object]:
        hop = MODULE.HOPS[-1]
        collection = "song_hybrid_active"
        payload_schema = {"song_id": {"data_type": "integer"}}
        stable_config = {
            "onDiskPayload": True,
            "replicationFactor": 1,
            "shardNumber": 1,
            "vectors": {
                "audio": {"distance": "Cosine", "size": 768},
                "metadata": {"distance": "Cosine", "size": 768},
            },
            "writeConsistencyFactor": 1,
        }
        controller = object.__new__(MODULE.UpgradeController)
        controller.expected_fingerprint = {
            "aliases": [["songs", collection]],
            "collections": {
                collection: {
                    "pointsCount": 768343,
                    "payloadSchema": payload_schema,
                    **stable_config,
                }
            },
        }
        responses = {
            "/": {"result": {"version": hop.version}},
            "/collections": {"result": {"collections": [{"name": collection}]}},
            "/aliases": {
                "result": {
                    "aliases": [
                        {"alias_name": "songs", "collection_name": collection}
                    ]
                }
            },
            f"/collections/{collection}": {
                "result": {
                    "config": {
                        "params": {
                            "on_disk_payload": stable_config["onDiskPayload"],
                            "replication_factor": stable_config["replicationFactor"],
                            "shard_number": stable_config["shardNumber"],
                            "vectors": stable_config["vectors"],
                            "write_consistency_factor": stable_config[
                                "writeConsistencyFactor"
                            ],
                        }
                    },
                    "indexed_vectors_count": indexed_vectors_count,
                    "payload_schema": payload_schema,
                    "points_count": live_points_count,
                }
            },
        }
        controller.probe_http = lambda _image, path: json.dumps(responses[path])
        return controller, hop

    def test_live_fingerprint_accepts_nonnegative_multi_vector_index_counts(self) -> None:
        for indexed_vectors_count in (1536452, 0, 384171):
            with self.subTest(indexed_vectors_count=indexed_vectors_count):
                controller, hop = self.live_fingerprint_fixture(indexed_vectors_count)
                fingerprint = controller.live_fingerprint("sha256:" + "a" * 64, hop)
                collection = fingerprint["collections"]["song_hybrid_active"]
                self.assertEqual(collection["pointsCount"], 768343)
                self.assertEqual(
                    collection["indexedVectorsCount"], indexed_vectors_count
                )

    def test_live_fingerprint_rejects_invalid_index_count_types_and_sign(self) -> None:
        for indexed_vectors_count in (-1, True, False, "1536452", None):
            with self.subTest(indexed_vectors_count=indexed_vectors_count):
                controller, hop = self.live_fingerprint_fixture(indexed_vectors_count)
                with self.assertRaisesRegex(
                    MODULE.UpgradeError, "indexed-vector invariant failed"
                ):
                    controller.live_fingerprint("sha256:" + "a" * 64, hop)

    def test_live_fingerprint_still_rejects_other_logical_drift(self) -> None:
        controller, hop = self.live_fingerprint_fixture(
            1536452, live_points_count=768344
        )
        with self.assertRaisesRegex(
            MODULE.UpgradeError, "logical collection fingerprint changed"
        ):
            controller.live_fingerprint("sha256:" + "a" * 64, hop)

    def test_candidate_ownership_walk_is_fd_relative_and_never_touches_rollback(self) -> None:
        fixture = self.ownership_fixture()
        filesystem = fixture.filesystem
        self.chown_with_fake_filesystem(fixture)
        for inode in fixture.candidate_inodes:
            self.assertEqual(filesystem.owner(inode), (1000, 1000), inode)
        for inode in fixture.old_inodes:
            self.assertEqual(filesystem.owner(inode), (0, 0), inode)
        # Both candidate directories were listed through descriptors (the
        # fake refuses anything else) and every descriptor was closed.
        self.assertEqual(len(filesystem.scanned), 2)
        self.assertEqual(filesystem.descriptors, {})
        identity = f"1:{fixture.candidate_root}"
        self.assertEqual(
            fixture.journal.intents["volume.chown"]["command"],
            ("host-fd-chown", "candidate_volume", identity, "1000:1000"),
        )
        self.assertEqual(fixture.journal.receipts["volume.chown"], {
            "mountpointDeviceInode": identity,
            "uid": 1000,
            "gid": 1000,
            "oldVolumeUntouched": "backend_qdrant_data",
        })
        # Replaying after the durable receipt changes nothing.
        filesystem.nodes[fixture.candidate_root]["owner"] = (0, 0)
        self.chown_with_fake_filesystem(fixture)
        self.assertEqual(filesystem.owner(fixture.candidate_root), (0, 0))

    def test_candidate_ownership_refuses_a_symlinked_mountpoint(self) -> None:
        fixture = self.ownership_fixture()
        filesystem = fixture.filesystem
        elsewhere = filesystem.add("dir")
        elsewhere_file = filesystem.add_child(elsewhere, "host.bin", "file")
        filesystem.paths[fixture.candidate_mount] = filesystem.add("symlink", target=elsewhere)
        with self.assertRaises(OSError) as raised:
            self.chown_with_fake_filesystem(fixture)
        self.assertEqual(raised.exception.errno, errno.ELOOP)
        for inode in (elsewhere, elsewhere_file, *fixture.old_inodes, *fixture.candidate_inodes):
            self.assertEqual(filesystem.owner(inode), (0, 0), inode)
        self.assertNotIn("volume.chown", fixture.journal.receipts)

    def test_candidate_ownership_stops_when_an_entry_changes_identity(self) -> None:
        for kind in ("directory", "file"):
            with self.subTest(kind=kind):
                fixture = self.ownership_fixture()
                filesystem = fixture.filesystem
                if kind == "directory":
                    parent, name = fixture.candidate_root, "nested"
                    replacement = filesystem.add("dir")
                else:
                    parent, name = fixture.candidate_nested, "point.bin"
                    replacement = filesystem.add("file")

                def swap(inode: int, parent: int = parent, name: str = name,
                         replacement: int = replacement) -> None:
                    # Renamed between readdir and open, as a racing writer would.
                    if inode == parent:
                        filesystem.nodes[parent]["children"][name] = replacement

                filesystem.on_scandir = swap
                with self.assertRaisesRegex(
                    MODULE.UpgradeError, f"candidate {kind} changed during fd-safe walk"
                ):
                    self.chown_with_fake_filesystem(fixture)
                self.assertEqual(filesystem.owner(replacement), (0, 0))
                for inode in fixture.old_inodes:
                    self.assertEqual(filesystem.owner(inode), (0, 0), inode)
                self.assertNotIn("volume.chown", fixture.journal.receipts)

    def test_candidate_ownership_refuses_to_cross_a_device_boundary(self) -> None:
        fixture = self.ownership_fixture()
        filesystem = fixture.filesystem
        mounted = filesystem.add_child(fixture.candidate_nested, "mounted", "dir", device=2)
        foreign = filesystem.add_child(mounted, "foreign.bin", "file", device=2)
        with self.assertRaisesRegex(
            MODULE.UpgradeError, "candidate ownership walk crossed a device boundary"
        ):
            self.chown_with_fake_filesystem(fixture)
        self.assertEqual(filesystem.owner(mounted), (0, 0))
        self.assertEqual(filesystem.owner(foreign), (0, 0))
        self.assertNotIn("volume.chown", fixture.journal.receipts)

    def test_run_refuses_rollback_or_candidate_digest_drift(self) -> None:
        ownership_changed = "candidate ownership conversion changed logical data or is incomplete"
        cases = {
            "rollback-not-root-owned": (
                "old.digest.before", {"nonRootOwned": "2"},
                "legacy rollback volume is not uniformly owned by root:root", "clone_volume",
            ),
            "owned-logical-structure": (
                "candidate.digest.owned", {"logicalStructure": "0" * 64},
                ownership_changed, "completed_hop",
            ),
            "owned-content": (
                "candidate.digest.owned", {"content": "0" * 64},
                ownership_changed, "completed_hop",
            ),
            "owned-not-rootless": (
                "candidate.digest.owned", {"nonRootlessOwned": "1"},
                ownership_changed, "completed_hop",
            ),
            "rollback-changed-by-chown": (
                "old.digest.after-candidate-chown", {"structure": "0" * 64},
                "rollback volume changed during candidate ownership conversion", "completed_hop",
            ),
        }
        for label, (key, change, message, never_called) in cases.items():
            with self.subTest(label=label), tempfile.TemporaryDirectory() as temporary:
                controller = self.build_controller(temporary)
                digests = self.volume_digests()
                digests[key].update(change)
                calls = mock.Mock(unsafe=True)
                with self.assertRaisesRegex(MODULE.UpgradeError, message):
                    self.run_with_fakes(controller, calls, digests=digests)
                getattr(calls, never_called).assert_not_called()
                calls.start_hardened_final.assert_not_called()

    def test_run_rejects_image_provenance_drift_before_any_mutation(self) -> None:
        final_drift = {
            "entrypoint": lambda config: config.__setitem__("Entrypoint", ["/bin/sh"]),
            "command": lambda config: config.__setitem__(
                "Cmd", ["--config-path", "/tmp/production.yaml"]
            ),
            "environment": lambda config: config["Env"].append("QDRANT__SERVICE__API_KEY=unset"),
            "working-directory": lambda config: config.__setitem__("WorkingDir", "/"),
            "volumes": lambda config: config.__setitem__("Volumes", {"/qdrant/storage": {}}),
            "runtime-contract": lambda config: config["Labels"].__setitem__(
                "com.diva.qdrant.runtime-contract", "rootless-readonly-scratch-v2"
            ),
        }
        audit_drift = {
            "busybox-binary": lambda config: config["Labels"].__setitem__(
                "com.diva.qdrant.busybox-binary-sha256", "0" * 64
            ),
            "inventory": lambda config: config["Labels"].__setitem__(
                "com.diva.qdrant.alpine-inventory-sha256", "0" * 64
            ),
            "audit-contract": lambda config: config["Labels"].__setitem__(
                "com.diva.qdrant.audit-contract", "offline-storage-audit-v2-alpine"
            ),
            "user": lambda config: config.__setitem__("User", "0:0"),
            "entrypoint": lambda config: config.__setitem__("Entrypoint", ["/bin/busybox"]),
        }
        cases = [
            ("final", label, drift, "hardened final image provenance is invalid")
            for label, drift in final_drift.items()
        ] + [
            ("audit", label, drift, "offline audit image provenance is invalid")
            for label, drift in audit_drift.items()
        ]
        for image, label, drift, message in cases:
            with self.subTest(image=image, label=label), tempfile.TemporaryDirectory() as temporary:
                controller = self.build_controller(temporary)
                images = {"final": self.final_image_item(), "audit": self.audit_image_item(controller)}
                drift(images[image]["Config"])
                calls = mock.Mock(unsafe=True)
                with self.assertRaisesRegex(MODULE.UpgradeError, message):
                    self.run_with_fakes(
                        controller, calls,
                        final_image=images["final"], audit_image=images["audit"],
                    )
                calls.attest_audit_filesystem.assert_not_called()
                calls.stop_old.assert_not_called()

    def test_audit_attester_runs_offline_and_sends_the_pinned_filesystem_contract(self) -> None:
        container_id = "e" * 64
        with tempfile.TemporaryDirectory() as temporary:
            controller = self.build_controller(temporary)
            evidence = controller.audit_evidence
            controller.runner = RecordingRunner(
                f"filesystemContractSha256={evidence['contractSha256']}\n"
                f"inventorySha256={evidence['inventorySha256']}\n"
                f"busyboxSha256={evidence['busyboxSha256']}\n"
                "busyboxNlink=12\n"
            )

            def observed(_runner: object, _name: str) -> dict | None:
                if not controller.runner.mutations:
                    return None
                return {
                    "Id": container_id,
                    "Image": controller.audit_image_id,
                    "Config": {
                        "User": "65534:65534",
                        "Entrypoint": ["/bin/sh"],
                        "Cmd": ["-ec", controller.runner.mutations[-1][-1]],
                    },
                    "HostConfig": {
                        "NetworkMode": "none", "PortBindings": {}, "ReadonlyRootfs": True,
                        "CapDrop": ["ALL"], "CapAdd": [], "Privileged": False,
                        "AutoRemove": False, "RestartPolicy": {"Name": "no"},
                        "SecurityOpt": ["no-new-privileges"],
                    },
                    "Mounts": [],
                    "State": {"Running": False, "ExitCode": 0},
                }

            with mock.patch.object(MODULE, "container_by_name", side_effect=observed):
                receipt = controller.attest_audit_filesystem()
            (argv,) = controller.runner.mutations
            self.assertEqual(argv[:-1], (
                "run", "--name", f"diva_qaudit_attest_{RUN_ID}", "--network", "none",
                "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
                "--user", "65534:65534", "--restart", "no",
                "--label", "com.diva.role=qdrant-audit-attester",
                "--label", f"com.diva.run={RUN_ID}",
                "--entrypoint", "/bin/sh", controller.audit_image_id, "-ec",
            ))
            # The script needs the pinned Alpine image to execute, so check the
            # exact script the controller hands to Docker.
            script = argv[-1]
            self.assertIn("'0:0:755:12'", script)
            self.assertIn('[ -L /bin/sh ] && [ "$(readlink /bin/sh)" = /bin/busybox ]', script)
            self.assertIn("/lib/apk/db/installed", script)
            self.assertIn('[ -x "$directory" ] && [ ! -w "$directory" ]', script)
            self.assertIn(evidence["busyboxSha256"], script)
            self.assertEqual(receipt["busyboxNlink"], "12")
            self.assertEqual(receipt["busyboxSha256"], evidence["busyboxSha256"])
            self.assertEqual(controller.runner.reads, [("logs", container_id)])
            self.assertEqual(
                controller.journal.receipt_payload("audit.filesystem.attest"), receipt
            )

    def test_scratch_runtime_and_offline_audit_images_are_distinct_and_attested(self) -> None:
        # Version pins kept as written; the run tests above also reject an
        # image whose label carries a different contract version.
        self.assertIn('RUNTIME_CONTRACT = "rootless-readonly-scratch-v3"', SOURCE)
        self.assertEqual(
            MODULE.RUNTIME_COMMAND,
            ["--config-path", "/qdrant/config/production.yaml"],
        )
        self.assertEqual(
            MODULE.RUNTIME_ENV,
            [
                "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
                "QDRANT__STORAGE__SNAPSHOTS_PATH=/qdrant/storage/snapshots",
                "QDRANT__TELEMETRY_DISABLED=true",
            ],
        )
        self.assertIn('"offline-storage-audit-v3-alpine"', SOURCE)

    def test_audit_attester_projection_rejects_runtime_boundary_drift(self) -> None:
        image_id = "sha256:" + "a" * 64
        script = "set -eu\nprintf ok\\n"
        item = {
            "Id": "b" * 64,
            "Image": image_id,
            "Config": {
                "User": "65534:65534",
                "Entrypoint": ["/bin/sh"],
                "Cmd": ["-ec", script],
            },
            "HostConfig": {
                "NetworkMode": "none",
                "PortBindings": {},
                "ReadonlyRootfs": True,
                "CapDrop": ["ALL"],
                "CapAdd": [],
                "Privileged": False,
                "AutoRemove": False,
                "RestartPolicy": {"Name": "no"},
                "SecurityOpt": ["no-new-privileges"],
            },
            "Mounts": [],
            "State": {"Running": False, "ExitCode": 0},
        }
        observed = MODULE.audit_container_projection(item, image_id, script)
        self.assertEqual(observed["user"], "65534:65534")
        mutations = {
            "network": lambda value: value["HostConfig"].__setitem__("NetworkMode", "bridge"),
            "writable-root": lambda value: value["HostConfig"].__setitem__("ReadonlyRootfs", False),
            "root-user": lambda value: value["Config"].__setitem__("User", "0:0"),
            "mount": lambda value: value.__setitem__("Mounts", [{"Source": "/tmp"}]),
            "capability": lambda value: value["HostConfig"].__setitem__("CapAdd", ["CHOWN"]),
            "command": lambda value: value["Config"].__setitem__("Cmd", ["-ec", "true"]),
            "running": lambda value: value["State"].__setitem__("Running", True),
            "failed": lambda value: value["State"].__setitem__("ExitCode", 1),
        }
        for label, mutation in mutations.items():
            with self.subTest(label=label):
                changed = copy.deepcopy(item)
                mutation(changed)
                with self.assertRaises(MODULE.UpgradeError):
                    MODULE.audit_container_projection(changed, image_id, script)

    @unittest.skipUnless(os.name == "posix" and os.geteuid() == 0, "requires POSIX uid 0")
    def test_fd_safe_chown_resumes_partial_candidate_without_touching_old(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            old_path = root / "old"
            candidate_path = root / "candidate"
            old_path.mkdir()
            candidate_path.mkdir()
            (old_path / "nested").mkdir()
            (candidate_path / "nested").mkdir()
            payload = b"qdrant-storage-byte-contract\x00"
            (old_path / "nested" / "point.bin").write_bytes(payload)
            (candidate_path / "nested" / "point.bin").write_bytes(payload)
            os.symlink("nested/point.bin", old_path / "point.link")
            os.symlink("nested/point.bin", candidate_path / "point.link")
            for tree in (old_path, candidate_path):
                for directory, names, files in os.walk(tree):
                    os.chown(directory, 0, 0)
                    for name in names + files:
                        os.chown(Path(directory) / name, 0, 0, follow_symlinks=False)
            # Simulate power loss after only one candidate inode was converted.
            os.chown(candidate_path / "nested" / "point.bin", 1000, 1000)

            def volume_item(name: str, mountpoint: Path, role: str) -> dict:
                return {
                    "Name": name,
                    "Driver": "local",
                    "Scope": "local",
                    "Mountpoint": str(mountpoint),
                    "CreatedAt": "2026-08-31T00:00:00Z",
                    "Labels": {"com.diva.role": role},
                    "Options": {},
                }

            old_item = volume_item("old_volume", old_path, "rollback")
            candidate_item = volume_item("candidate_volume", candidate_path, "candidate")
            old_projection = MODULE.volume_projection(old_item)
            candidate_projection = MODULE.volume_projection(candidate_item)
            initial = self.initial()
            initial["old"]["volume"] = "old_volume"
            initial["old"]["volumeIdentity"] = old_projection
            initial["candidate"]["volume"] = "candidate_volume"
            journal = MODULE.DurableJournal(root / "journal.json", initial)
            journal.intent("volume.create", "volume-create", "candidate_volume", ["docker", "volume", "create"])
            journal.receipt("volume.create", candidate_projection)
            controller = object.__new__(MODULE.UpgradeController)
            controller.runner = object()
            controller.journal = journal
            controller.old = {"volume": "old_volume", "volumeIdentity": old_projection}
            controller.candidate_volume = "candidate_volume"

            def inspect_volume(_runner: object, kind: str, reference: str) -> dict | None:
                self.assertEqual(kind, "volume")
                return {"candidate_volume": candidate_item, "old_volume": old_item}.get(reference)

            with mock.patch.object(MODULE, "inspect_one", side_effect=inspect_volume):
                controller.chown_candidate_fd_safe()
                # Re-reading the durable receipt must be a no-op and retain identity.
                controller.chown_candidate_fd_safe()
            self.assertEqual((old_path / "nested" / "point.bin").read_bytes(), payload)
            self.assertEqual((candidate_path / "nested" / "point.bin").read_bytes(), payload)
            for directory, names, files in os.walk(old_path):
                for name in [".", *names, *files]:
                    path = Path(directory) if name == "." else Path(directory) / name
                    info = os.lstat(path)
                    self.assertEqual((info.st_uid, info.st_gid), (0, 0))
            for directory, names, files in os.walk(candidate_path):
                for name in [".", *names, *files]:
                    path = Path(directory) if name == "." else Path(directory) / name
                    info = os.lstat(path)
                    self.assertEqual((info.st_uid, info.st_gid), (1000, 1000))

    def test_intent_receipt_reconcile_does_not_repeat_exact_mutation(self) -> None:
        class FakeRunner:
            def __init__(self) -> None:
                self.calls: list[tuple[str, ...]] = []

            def docker_mutation(self, *arguments: str) -> str:
                self.calls.append(arguments)
                return ""

        with tempfile.TemporaryDirectory() as temporary:
            journal = MODULE.DurableJournal(
                Path(temporary) / "journal.json", copy.deepcopy(self.initial())
            )
            controller = object.__new__(MODULE.UpgradeController)
            controller.arguments = type("Arguments", (), {"docker": "docker"})()
            controller.runner = FakeRunner()
            controller.journal = journal
            state: dict[str, str] = {}

            def observe() -> dict[str, str] | None:
                return {"id": state["id"]} if "id" in state else None

            original_mutation = controller.runner.docker_mutation

            def create(*arguments: str) -> str:
                original_mutation(*arguments)
                state["id"] = "exact"
                return ""

            controller.runner.docker_mutation = create
            first = controller.mutation(
                "candidate.create", "create", "candidate", ("volume", "create", "candidate"), observe
            )
            self.assertEqual(first, {"id": "exact"})
            self.assertEqual(len(controller.runner.calls), 1)
            second = controller.mutation(
                "candidate.create", "create", "candidate", ("volume", "create", "candidate"), observe
            )
            self.assertEqual(second, first)
            self.assertEqual(len(controller.runner.calls), 1)
            with self.assertRaises(MODULE.UpgradeError):
                controller.mutation(
                    "candidate.create", "create", "candidate", ("volume", "rm", "candidate"), observe
                )

    def make_resume_controller(
        self, temporary: str,
    ) -> tuple[object, dict[str, str]]:
        controller = object.__new__(MODULE.UpgradeController)
        controller.arguments = type("Arguments", (), {
            "docker": "docker",
            "run_id": "20260831T010203Z-123",
            "publication_generation": "20260831T000000Z-abc123",
        })()
        controller.candidate_volume = "diva_qdrant_candidate_20260831T010203Z-123"
        controller.network = "diva_qdrant_upgrade_20260831T010203Z-123"
        controller.journal = MODULE.DurableJournal(
            Path(temporary) / "resume-journal.json", copy.deepcopy(self.initial())
        )
        image_ids = {
            hop.version: "sha256:" + format(index + 1, "x") * 64
            for index, hop in enumerate(MODULE.HOPS)
        }
        return controller, image_ids

    def record_completed_hop(
        self, controller: object, hop: object, image_id: str, container_id: str,
    ) -> None:
        records = (
            (
                f"hop.{hop.key}.start", "container-run",
                {
                    "containerId": container_id,
                    "imageId": image_id,
                    "volume": controller.candidate_volume,
                    "network": controller.network,
                    "running": True,
                },
            ),
            (
                f"hop.{hop.key}.validated", "logical-validation",
                {
                    "containerId": container_id,
                    "imageId": image_id,
                    "version": hop.version,
                    "fingerprintSha256": "f" * 64,
                    "publicationGeneration": controller.arguments.publication_generation,
                },
            ),
            (
                f"hop.{hop.key}.stop", "container-stop",
                {"containerId": container_id, "running": False},
            ),
            (
                f"hop.{hop.key}.remove", "container-remove",
                {"containerId": container_id, "absent": True},
            ),
        )
        for key, operation, receipt in records:
            controller.journal.intent(key, operation, container_id, ["docker", operation, container_id])
            controller.journal.receipt(key, receipt)

    def test_resume_skips_completed_prefix_and_never_restarts_older_binary(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            controller, image_ids = self.make_resume_controller(temporary)
            for index, hop in enumerate(MODULE.HOPS[:2]):
                self.record_completed_hop(
                    controller, hop, image_ids[hop.version], format(index + 1, "x") * 64
                )
            controller.runner = object()
            controller.assert_hop_receipt_order(image_ids)
            with mock.patch.object(MODULE, "inspect_one", return_value=None), mock.patch.object(
                MODULE, "container_by_name", return_value=None
            ):
                self.assertTrue(controller.completed_hop(MODULE.HOPS[0], image_ids["1.10.1"]))
                self.assertTrue(controller.completed_hop(MODULE.HOPS[1], image_ids["1.11.5"]))
                self.assertFalse(controller.completed_hop(MODULE.HOPS[2], image_ids["1.12.6"]))

    def test_resume_restarts_only_exact_interrupted_hop_container(self) -> None:
        class FakeRunner:
            def __init__(self, item: dict) -> None:
                self.item = item
                self.calls: list[tuple[str, ...]] = []

            def docker_mutation(self, *arguments: str) -> str:
                self.calls.append(arguments)
                if arguments[0] != "start" or arguments[1] != self.item["Id"]:
                    raise AssertionError(f"unexpected mutation: {arguments}")
                self.item["State"]["Running"] = True
                return self.item["Id"]

        with tempfile.TemporaryDirectory() as temporary:
            controller, image_ids = self.make_resume_controller(temporary)
            first = MODULE.HOPS[0]
            image_id = image_ids[first.version]
            container_id = "a" * 64
            item = {
                "Id": container_id,
                "Image": image_id,
                "Config": {"User": "1000:1000"},
                "HostConfig": {
                    "PortBindings": {}, "ReadonlyRootfs": True, "CapDrop": ["ALL"],
                    "SecurityOpt": ["no-new-privileges"],
                },
                "Mounts": [{
                    "Type": "volume", "Name": controller.candidate_volume,
                    "Destination": "/qdrant/storage",
                }],
                "NetworkSettings": {"Networks": {controller.network: {}}},
                "State": {"Running": True},
            }
            controller.runner = FakeRunner(item)
            with mock.patch.object(MODULE, "container_by_name", return_value=item), mock.patch.object(
                MODULE, "inspect_one", side_effect=lambda *_arguments: item
            ):
                initial = controller.start_hop(first, image_id)
                self.assertTrue(initial["running"])
                item["State"]["Running"] = False
                resumed = controller.start_hop(first, image_id)
            self.assertTrue(resumed["running"])
            self.assertEqual(controller.runner.calls, [("start", container_id)])
            self.assertIsNotNone(
                controller.journal.receipt_payload(f"hop.{first.key}.start.restart.1")
            )

    def test_resume_rejects_out_of_order_later_hop_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            controller, image_ids = self.make_resume_controller(temporary)
            second = MODULE.HOPS[1]
            key = f"hop.{second.key}.start"
            container_id = "b" * 64
            controller.journal.intent(key, "container-run", controller.hop_name(second), ["docker", "run"])
            controller.journal.receipt(key, {
                "containerId": container_id,
                "imageId": image_ids[second.version],
                "volume": controller.candidate_volume,
                "network": controller.network,
                "running": True,
            })
            with self.assertRaises(MODULE.UpgradeError):
                controller.assert_hop_receipt_order(image_ids)

    def test_resume_validated_hop_stops_and_removes_without_revalidation(self) -> None:
        class FakeRunner:
            def __init__(self, item: dict) -> None:
                self.item: dict | None = item
                self.calls: list[tuple[str, ...]] = []

            def docker_mutation(self, *arguments: str) -> str:
                self.calls.append(arguments)
                if self.item is None:
                    raise AssertionError("mutation targeted an absent hop")
                if arguments[0] == "stop":
                    self.item["State"]["Running"] = False
                elif arguments[0] == "rm":
                    self.item = None
                else:
                    raise AssertionError(f"unexpected mutation: {arguments}")
                return ""

        for stopped_before_resume in (False, True):
            with self.subTest(stopped_before_resume=stopped_before_resume), tempfile.TemporaryDirectory() as temporary:
                controller, image_ids = self.make_resume_controller(temporary)
                hop = MODULE.HOPS[0]
                image_id = image_ids[hop.version]
                container_id = "c" * 64
                for key, operation, receipt in (
                    (
                        f"hop.{hop.key}.start", "container-run",
                        {
                            "containerId": container_id, "imageId": image_id,
                            "volume": controller.candidate_volume, "network": controller.network,
                            "running": True,
                        },
                    ),
                    (
                        f"hop.{hop.key}.validated", "logical-validation",
                        {
                            "containerId": container_id, "imageId": image_id,
                            "version": hop.version, "fingerprintSha256": "d" * 64,
                            "publicationGeneration": controller.arguments.publication_generation,
                        },
                    ),
                ):
                    controller.journal.intent(key, operation, container_id, ["docker", operation])
                    controller.journal.receipt(key, receipt)
                if stopped_before_resume:
                    stop_key = f"hop.{hop.key}.stop"
                    controller.journal.intent(stop_key, "container-stop", container_id, ["docker", "stop"])
                    controller.journal.receipt(stop_key, {"containerId": container_id, "running": False})
                item = {
                    "Id": container_id, "Image": image_id, "Config": {"User": "1000:1000"},
                    "HostConfig": {
                        "PortBindings": {}, "ReadonlyRootfs": True, "CapDrop": ["ALL"],
                        "SecurityOpt": ["no-new-privileges"],
                    },
                    "Mounts": [{
                        "Type": "volume", "Name": controller.candidate_volume,
                        "Destination": "/qdrant/storage",
                    }],
                    "NetworkSettings": {"Networks": {controller.network: {}}},
                    "State": {"Running": not stopped_before_resume},
                }
                controller.runner = FakeRunner(item)

                def inspect_current(*_arguments: object) -> dict | None:
                    return controller.runner.item

                with mock.patch.object(MODULE, "inspect_one", side_effect=inspect_current), mock.patch.object(
                    MODULE, "container_by_name", side_effect=lambda *_arguments: controller.runner.item
                ):
                    self.assertTrue(controller.reconcile_validated_hop(hop, image_id))
                expected = [("rm", container_id)] if stopped_before_resume else [
                    ("stop", "--time", "120", container_id), ("rm", container_id),
                ]
                self.assertEqual(controller.runner.calls, expected)
                self.assertEqual(
                    controller.journal.receipt_payload(f"hop.{hop.key}.validated")["fingerprintSha256"],
                    "d" * 64,
                )
                self.assertIsNotNone(controller.journal.receipt_payload(f"hop.{hop.key}.remove"))

    def test_resume_hardened_final_keeps_original_mutable_fingerprint_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            controller, _ = self.make_resume_controller(temporary)
            image_id = "sha256:" + "e" * 64
            container_id = "f" * 64
            key = "final.hardened.validated"
            controller.journal.intent(key, "logical-validation", container_id, ["validate"])
            controller.journal.receipt(key, {
                "containerId": container_id,
                "imageId": image_id,
                "version": MODULE.HOPS[-1].version,
                "fingerprintSha256": "1" * 64,
                "publicationGeneration": controller.arguments.publication_generation,
            })
            self.assertTrue(controller.validate_hardened_final_receipt(
                {
                    "containerId": container_id, "imageId": image_id,
                    "volume": controller.candidate_volume, "network": controller.network,
                    "running": True,
                },
                image_id,
            ))
            self.assertEqual(
                controller.journal.receipt_payload(key)["fingerprintSha256"], "1" * 64
            )


if __name__ == "__main__":
    unittest.main()
