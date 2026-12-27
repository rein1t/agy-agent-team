"""Black-box security checks for the ZIP + USTAR.gzip marketplace release."""

from __future__ import annotations

from contextlib import redirect_stderr, redirect_stdout
import gzip
import hashlib
import io
import json
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import zipfile


REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "scripts"))
import package_release as release


VERSION = "1.0.0"
ZIP_NAME = f"agent-team-v{VERSION}.zip"
ZIP_SHA = f"{ZIP_NAME}.sha256"
TAR_NAME = "agent-team.tar.gz"
TAR_SHA = f"{TAR_NAME}.sha256"
OUTPUT_NAMES = (ZIP_NAME, ZIP_SHA, TAR_NAME, TAR_SHA)
NOTICE = "dist/assets/avatar-packs/community-vendor-logos/NOTICE.txt"
SCREENSHOTS = (
    "assets/screenshots/en/board.png",
    "assets/screenshots/en/review.png",
    "assets/screenshots/en/sidebar.png",
    "assets/screenshots/zh-CN/board.png",
    "assets/screenshots/zh-CN/review.png",
    "assets/screenshots/zh-CN/sidebar.png",
)

# Explicit market release payload; do not derive it from the implementation.
EXPECTED_FILES = {
    "AVATAR-PACK-SPEC.md", "CHANGELOG.md", "LICENSE", "README.md", "THIRD_PARTY_NOTICES.md",
    "i18n/zh-CN/AVATAR-PACK-SPEC.md", "i18n/zh-CN/CHANGELOG.md", "i18n/zh-CN/README.md",
    "assets/logo.png", *SCREENSHOTS,
    "agents/team-reviewer.md", "agents/team-worker.md", "agy-market.json", "examples/models.example.json",
    "hooks.json", "mcp_config.json", "package.json", "plugin.json",
    "sidecars/team-wake/index.mjs", "sidecars/team-wake/sidecar.json",
    "skills/agent-team/SKILL.md", "skills/agent-team/references/hooks-and-cli.md",
    "skills/agent-team/references/ui-and-avatars.md", "dist/hooks/check-write-scope.js",
    "dist/hooks/track-activity.js", "dist/mcp-server/index.js",
    "dist/ui/task-board.html", NOTICE,
    *(
        f"dist/assets/avatar-packs/{pack}/{file}"
        for pack in ("chibi-doll", "community-vendor-logos")
        for file in (
            "pack.json", "claude.png", "deepseek.png", "gemini.png", "grok.png",
            "kimi.png", "llama.png", "minimax.png", "openai.png", "qwen.png", "zai.png",
        )
    ),
}


def tar_member(
    name: str, data: bytes = b"", *, kind: bytes = tarfile.REGTYPE, linkname: str = "",
) -> tuple[tarfile.TarInfo, bytes]:
    info = tarfile.TarInfo(name)
    info.type = kind
    info.linkname = linkname
    info.size = len(data)
    info.mode = 0o644
    info.mtime = 0
    info.uid = info.gid = 0
    info.uname = info.gname = ""
    return info, data


def tar_entries(payload: dict[str, bytes]) -> list[tuple[tarfile.TarInfo, bytes]]:
    return [tar_member(name, payload[name]) for name in sorted(payload)]


def tar_gz(entries: list[tuple[tarfile.TarInfo, bytes]], *, fmt: int = tarfile.USTAR_FORMAT) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w", format=fmt) as archive:
        for info, data in entries:
            archive.addfile(info, io.BytesIO(data))
    return gzip.compress(buffer.getvalue(), mtime=0)


class MarketArchiveTests(unittest.TestCase):
    def setUp(self) -> None:
        project_tmp = REPO / ".tmp"
        project_tmp.mkdir(exist_ok=True)
        self._temp = tempfile.TemporaryDirectory(prefix="market-archive-test-", dir=project_tmp)
        self.addCleanup(self._temp.cleanup)
        self.scratch = Path(self._temp.name)
        self.fresh_site("default")

    def fresh_site(self, label: str) -> None:
        base = self.scratch / label
        self.repo = base / "checkout with spaces"
        self.output = base / "custom output"
        self.repo.mkdir(parents=True)

    def put(self, relative: str, content: bytes) -> None:
        path = self.repo / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)

    def put_json(self, relative: str, data: object) -> None:
        self.put(relative, json.dumps(data).encode("utf-8"))

    def write_versions(self) -> None:
        self.put_json("package.json", {
            "name": "antigravity-agent-team",
            "version": VERSION,
            "private": True,
            "license": "MIT",
            "description": "Offline archive fixture; dependencies below are never installed.",
            "type": "commonjs",
            "engines": {"node": ">=22.19.0"},
            "scripts": {"build": "node scripts/build.mjs", "test": "vitest run"},
            "dependencies": {"fixture-runtime": "1.0.0"},
            "optionalDependencies": {"sharp": "0.35.6"},
            "devDependencies": {"fixture-dev": "1.0.0"},
        })
        self.put_json("package-lock.json", {"version": VERSION, "packages": {"": {"version": VERSION}}})
        self.put_json("plugin.json", {"version": VERSION})
        self.put_json("mcp_config.json", {
            "mcpServers": {"task-board": {"env": {"AGENT_TEAM_PLUGIN_VERSION": VERSION}}},
        })
        self.put("mcp-server/src/ui/contract.ts", f'export const PLUGIN_VERSION = "{VERSION}";\r\n'.encode())
        self.put("README.md", f"# Agent Team\n\nVersion `{VERSION}`. Notes.\n".encode("utf-8"))
        self.put("i18n/zh-CN/README.md", f"# Agent Team\n\n版本 `{VERSION}`。说明。\n".encode("utf-8"))
        self.put("skills/agent-team/SKILL.md", f"---\nname: agent-team\n---\n\n# Agent Team Protocol (v{VERSION})\n".encode())

    def build_fixture(self) -> dict[str, bytes]:
        for relative in EXPECTED_FILES - {"package.json", "agy-market.json"}:
            self.put(relative, f"market payload for {relative}\r\n".encode() + bytes((0, 255)))
        self.put("agy-market.json", (REPO / "agy-market.json").read_bytes())
        self.write_versions()
        self.put("scripts/verify-mcp.mjs", b"// fixture verifier; handshake is replaced in tests\n")
        return {path: (self.repo / path).read_bytes() for path in EXPECTED_FILES}

    def run_cli(self, *args: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = release.main(list(args), root=self.repo)
        return code, out.getvalue(), err.getvalue()

    def run_with_tar(self, factory) -> tuple[int, str, dict[str, bytes]]:
        seen: list[dict[str, bytes]] = []

        def build(payload: dict[str, bytes]) -> bytes:
            seen.append(dict(payload))
            return factory(dict(payload))

        with patch.object(release, "build_tar_gz", new=build), \
             patch.object(release, "verify_mcp") as handshake:
            code, _, err = self.run_cli("--tag", f"v{VERSION}", "--output", str(self.output))
        self.assertEqual(len(seen), 1, "build_tar_gz(payload) must be called once")
        self.assertEqual(handshake.call_count, 0, "a rejected TAR must not start either handshake")
        return code, err, seen[0]

    def assert_rejected(self, code: int, err: str, *keywords: str) -> None:
        self.assertEqual(code, 1, err)
        self.assertIn("Release error:", err)
        for keyword in keywords:
            self.assertIn(keyword, err)
        self.assertFalse(self.output.exists(), "a failed run must not publish any of the four assets")

    def test_four_assets_share_payload_and_have_exact_sha256_files(self) -> None:
        source = self.build_fixture()
        for sentinel in (
            "assets/screenshots/board.png",
            "assets/screenshots/review.png",
            "assets/screenshots/sidebar.png",
        ):
            self.put(sentinel, b"must not ship")
        source_package = source["package.json"]
        handshakes: list[tuple[Path, dict[str, bytes]]] = []

        def verify(verifier: Path, plugin: Path) -> None:
            self.assertEqual(verifier, self.repo / "scripts" / "verify-mcp.mjs")
            self.assertFalse(self.output.exists(), "must not publish before both independent handshakes")
            snapshot = {
                path.relative_to(plugin).as_posix(): path.read_bytes()
                for path in plugin.rglob("*") if path.is_file()
            }
            handshakes.append((plugin, snapshot))

        with patch.object(release, "verify_mcp", side_effect=verify) as handshake:
            code, out, err = self.run_cli("--tag", f"v{VERSION}", "--output", str(self.output))
        self.assertEqual(code, 0, err)
        self.assertEqual(handshake.call_count, 2)
        self.assertEqual(len(handshakes), 2)
        (zip_plugin, zip_snapshot), (tar_plugin, tar_snapshot) = handshakes
        self.assertNotEqual(zip_plugin, tar_plugin, "each archive needs an independent extraction")
        for plugin in (zip_plugin, tar_plugin):
            self.assertEqual(plugin.parent.parent, self.repo / ".tmp")
            self.assertTrue(plugin.parent.name.startswith("package-"))
        self.assertEqual(zip_snapshot, tar_snapshot)
        self.assertEqual(set(zip_snapshot), EXPECTED_FILES)

        self.assertEqual({path.name for path in self.output.iterdir()}, set(OUTPUT_NAMES))
        zip_bytes = (self.output / ZIP_NAME).read_bytes()
        tar_bytes = (self.output / TAR_NAME).read_bytes()
        for name, checksum_name, data in (
            (ZIP_NAME, ZIP_SHA, zip_bytes),
            (TAR_NAME, TAR_SHA, tar_bytes),
        ):
            digest = hashlib.sha256(data).hexdigest()
            self.assertEqual(
                (self.output / checksum_name).read_bytes(),
                f"{digest}  {name}\n".encode("ascii"),
            )

        with zipfile.ZipFile(io.BytesIO(zip_bytes)) as archive:
            names = archive.namelist()
            self.assertEqual(len(names), len(EXPECTED_FILES), "ZIP must not contain duplicate names")
            self.assertEqual(sorted(names), sorted(EXPECTED_FILES))
            zip_payload = {name: archive.read(name) for name in names}
        self.assertEqual(zip_payload, zip_snapshot)

        with tarfile.open(fileobj=io.BytesIO(tar_bytes), mode="r:gz") as archive:
            members = archive.getmembers()
            self.assertEqual(len(members), len(EXPECTED_FILES))
            self.assertEqual(sorted(member.name for member in members), sorted(EXPECTED_FILES))
            self.assertTrue(all(member.isfile() for member in members))
            tar_payload = {member.name: archive.extractfile(member).read() for member in members}
        self.assertEqual(tar_payload, zip_payload, "ZIP and TAR must carry byte-identical payloads")
        self.assertEqual(json.loads(zip_payload["agy-market.json"]), {
            "schemaVersion": 1,
            "pluginRoot": ".",
            "categories": ["productivity", "developer-tools"],
            "tags": ["agent-team", "multi-agent", "task-board", "mcp-app", "sidecar"],
            "platforms": ["win32", "darwin", "linux"],
            "releaseAsset": "agent-team.tar.gz",
            "preservePaths": [],
        })

        for name, content in source.items():
            if name != "package.json":
                self.assertEqual(zip_payload[name], content, name)
        self.assertEqual((self.repo / "package.json").read_bytes(), source_package)
        original = json.loads(source_package)
        projected = json.loads(zip_payload["package.json"])
        for key in ("name", "version", "type", "license", "engines", "private", "description"):
            self.assertEqual(projected.get(key), original[key], key)
        self.assertEqual(
            set(projected),
            {"name", "version", "type", "license", "engines", "private", "description"},
        )

    def test_tar_manifest_and_member_bytes_must_match_payload(self) -> None:
        def missing(payload: dict[str, bytes]) -> bytes:
            return tar_gz(tar_entries({k: v for k, v in payload.items() if k != "LICENSE"}))

        def extra(payload: dict[str, bytes]) -> bytes:
            return tar_gz([*tar_entries(payload), tar_member("extra.txt", b"extra")])

        def changed(payload: dict[str, bytes]) -> bytes:
            entries = []
            for name in sorted(payload):
                data = b"different bytes with a valid TAR checksum" if name == "LICENSE" else payload[name]
                entries.append(tar_member(name, data))
            return tar_gz(entries)

        for label, factory, keyword in (
            ("missing-entry", missing, "manifest"),
            ("extra-entry", extra, "manifest"),
            ("changed-bytes", changed, "bytes"),
        ):
            with self.subTest(case=label):
                self.fresh_site(label)
                self.build_fixture()
                code, err, _ = self.run_with_tar(factory)
                self.assert_rejected(code, err, keyword)

    def test_tar_missing_each_required_screenshot_fails_without_outputs_or_handshake(self) -> None:
        for screenshot in SCREENSHOTS:
            with self.subTest(screenshot=screenshot):
                image = Path(screenshot)
                self.fresh_site(f"missing-tar-{image.parent.name}-{image.stem}")
                self.build_fixture()

                def missing(payload: dict[str, bytes], screenshot: str = screenshot) -> bytes:
                    del payload[screenshot]
                    return tar_gz(tar_entries(payload))

                code, err, _ = self.run_with_tar(missing)
                self.assert_rejected(code, err, "manifest")

    def test_tar_rejects_duplicate_members(self) -> None:
        self.build_fixture()

        def duplicate(payload: dict[str, bytes]) -> bytes:
            entries = tar_entries(payload)
            entries.insert(1, tar_member("README.md", payload["README.md"]))
            return tar_gz(entries)

        code, err, _ = self.run_with_tar(duplicate)
        self.assert_rejected(code, err, "duplicate")

    def test_tar_rejects_unsafe_member_paths_without_escaping(self) -> None:
        sentinel = self.scratch / "outside.txt"
        sentinel.write_bytes(b"untouched outside sentinel")
        for index, member in enumerate((
            "../outside.txt", "assets/../../outside.txt", "/outside.txt",
            "..\\outside.txt", "C:/outside.txt",
        )):
            with self.subTest(member=member):
                self.fresh_site(f"unsafe-path-{index}")
                self.build_fixture()

                def unsafe(payload: dict[str, bytes], member: str = member) -> bytes:
                    return tar_gz([*tar_entries(payload), tar_member(member, b"escaped")])

                code, err, _ = self.run_with_tar(unsafe)
                self.assert_rejected(code, err, "unsafe path")
                self.assertEqual(sentinel.read_bytes(), b"untouched outside sentinel")
                self.assertEqual(list(self.scratch.rglob("outside.txt")), [sentinel])

    def test_tar_rejects_nonregular_types_and_links(self) -> None:
        for label, kind, linkname in (
            ("directory", tarfile.DIRTYPE, ""),
            ("fifo", tarfile.FIFOTYPE, ""),
            ("char-device", tarfile.CHRTYPE, ""),
            ("block-device", tarfile.BLKTYPE, ""),
            ("symlink", tarfile.SYMTYPE, "../outside.txt"),
            ("hardlink", tarfile.LNKTYPE, "README.md"),
        ):
            with self.subTest(case=label):
                self.fresh_site(f"type-{label}")
                self.build_fixture()

                def nonregular(payload: dict[str, bytes], kind: bytes = kind, linkname: str = linkname) -> bytes:
                    entries = []
                    for name in sorted(payload):
                        if name == "assets/logo.png":
                            entries.append(tar_member(name, b"", kind=kind, linkname=linkname))
                        else:
                            entries.append(tar_member(name, payload[name]))
                    return tar_gz(entries)

                code, err, _ = self.run_with_tar(nonregular)
                self.assert_rejected(code, err, "regular file")
                self.assertFalse((self.scratch / "outside.txt").exists())

    def test_tar_rejects_pax_and_gnu_records(self) -> None:
        self.build_fixture()

        def pax(payload: dict[str, bytes]) -> bytes:
            entries = []
            for name in sorted(payload):
                info, data = tar_member(name, payload[name])
                if name == "README.md":
                    info.pax_headers = {"comment": "not a USTAR record"}
                entries.append((info, data))
            return tar_gz(entries, fmt=tarfile.PAX_FORMAT)

        code, err, _ = self.run_with_tar(pax)
        # tarfile hides PAX headers in getmembers(); the physical x record is not a regular entry.
        self.assert_rejected(code, err, "regular file")

        self.fresh_site("gnu-format")
        self.build_fixture()
        code, err, _ = self.run_with_tar(lambda payload: tar_gz(tar_entries(payload), fmt=tarfile.GNU_FORMAT))
        self.assert_rejected(code, err, "USTAR")

    def test_malformed_tar_gzip_and_bad_crc_fail_closed(self) -> None:
        self.build_fixture()

        def valid_bytes(payload: dict[str, bytes]) -> bytes:
            return tar_gz(tar_entries(payload))

        def bad_crc(payload: dict[str, bytes]) -> bytes:
            data = bytearray(valid_bytes(payload))
            data[-8] ^= 0xFF
            return bytes(data)

        def bad_size(payload: dict[str, bytes]) -> bytes:
            data = bytearray(valid_bytes(payload))
            data[-1] ^= 0xFF
            return bytes(data)

        def bad_header_checksum(payload: dict[str, bytes]) -> bytes:
            buffer = io.BytesIO()
            with tarfile.open(fileobj=buffer, mode="w", format=tarfile.USTAR_FORMAT) as archive:
                for info, data in tar_entries(payload):
                    archive.addfile(info, io.BytesIO(data))
            raw = bytearray(buffer.getvalue())
            raw[148] ^= 0xFF
            return gzip.compress(bytes(raw), mtime=0)

        def truncated_tar(payload: dict[str, bytes]) -> bytes:
            buffer = io.BytesIO()
            with tarfile.open(fileobj=buffer, mode="w", format=tarfile.USTAR_FORMAT) as archive:
                for info, data in tar_entries(payload):
                    archive.addfile(info, io.BytesIO(data))
            return gzip.compress(buffer.getvalue()[:512], mtime=0)

        cases = (
            ("empty", lambda payload: b"", "gzip"),
            ("garbage", lambda payload: b"not a gzip archive", "gzip"),
            ("gzip-of-non-tar", lambda payload: gzip.compress(b"not a tar archive", mtime=0), "TAR"),
            ("truncated-gzip", lambda payload: valid_bytes(payload)[:-12], "gzip"),
            ("bad-gzip-crc", bad_crc, "gzip"),
            ("bad-gzip-isize", bad_size, "gzip"),
            ("trailing-gzip-data", lambda payload: valid_bytes(payload) + b"extra", "gzip"),
            ("bad-tar-header-checksum", bad_header_checksum, "TAR"),
            ("truncated-tar-body", truncated_tar, "TAR"),
        )
        for label, factory, keyword in cases:
            with self.subTest(case=label):
                self.fresh_site(f"malformed-{label}")
                self.build_fixture()
                code, err, _ = self.run_with_tar(factory)
                self.assert_rejected(code, err, keyword)

    def test_either_handshake_failure_publishes_nothing(self) -> None:
        for failing_call in (1, 2):
            with self.subTest(failing_call=failing_call):
                self.fresh_site(f"handshake-{failing_call}")
                self.build_fixture()
                plugins: list[Path] = []

                def verify(verifier: Path, plugin: Path) -> None:
                    plugins.append(plugin)
                    if len(plugins) == failing_call:
                        raise release.ReleaseError("MCP verification failed (exit 9); simulated failure")

                with patch.object(release, "verify_mcp", side_effect=verify):
                    code, _, err = self.run_cli("--tag", f"v{VERSION}", "--output", str(self.output))
                self.assertEqual(code, 1, err)
                self.assertIn("MCP verification failed", err)
                self.assertEqual(len(plugins), failing_call)
                if failing_call == 2:
                    self.assertNotEqual(plugins[0], plugins[1])
                self.assertFalse(self.output.exists())

    def test_existing_asset_of_either_package_blocks_all_outputs(self) -> None:
        for index, name in enumerate(OUTPUT_NAMES):
            with self.subTest(existing=name):
                self.fresh_site(f"conflict-{index}")
                self.build_fixture()
                self.output.mkdir(parents=True)
                existing = self.output / name
                existing.write_bytes(b"existing asset must be preserved")
                with patch.object(release, "verify_mcp") as handshake:
                    code, _, err = self.run_cli("--tag", f"v{VERSION}", "--output", str(self.output))
                self.assertEqual(code, 1, err)
                self.assertIn("Refusing to overwrite", err)
                handshake.assert_not_called()
                self.assertEqual(existing.read_bytes(), b"existing asset must be preserved")
                self.assertEqual({path.name for path in self.output.iterdir()}, {name})

    def test_conflict_during_handshake_blocks_publication(self) -> None:
        self.build_fixture()
        calls = 0

        def verify(verifier: Path, plugin: Path) -> None:
            nonlocal calls
            calls += 1
            if calls == 2:
                self.output.mkdir(parents=True, exist_ok=True)
                (self.output / TAR_SHA).write_bytes(b"racing writer")

        with patch.object(release, "verify_mcp", side_effect=verify):
            code, _, err = self.run_cli("--tag", f"v{VERSION}", "--output", str(self.output))
        self.assertEqual(code, 1, err)
        self.assertIn("Refusing to overwrite", err)
        self.assertEqual(calls, 2)
        self.assertEqual((self.output / TAR_SHA).read_bytes(), b"racing writer")
        self.assertEqual({path.name for path in self.output.iterdir()}, {TAR_SHA})


if __name__ == "__main__":
    unittest.main()
