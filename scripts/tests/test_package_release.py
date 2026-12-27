"""Exercise release inputs, archive validation and fail-closed publication."""

from __future__ import annotations

from contextlib import redirect_stderr, redirect_stdout
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import zipfile


REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "scripts"))
import package_release as release


VERSION = "1.2.3"
ZIP_NAME = f"agent-team-v{VERSION}.zip"
SHA_NAME = f"{ZIP_NAME}.sha256"
TAR_NAME = "agent-team.tar.gz"
TAR_SHA_NAME = "agent-team.tar.gz.sha256"
ASSET_NAMES = (ZIP_NAME, SHA_NAME, TAR_NAME, TAR_SHA_NAME)
NOTICE = "dist/assets/avatar-packs/community-vendor-logos/NOTICE.txt"
SCREENSHOTS = (
    "assets/screenshots/en/board.png",
    "assets/screenshots/en/review.png",
    "assets/screenshots/en/sidebar.png",
    "assets/screenshots/zh-CN/board.png",
    "assets/screenshots/zh-CN/review.png",
    "assets/screenshots/zh-CN/sidebar.png",
)

# Explicit expected release contents; do not generate fixtures from the
# implementation under test, or a mistaken allowlist could pass silently.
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


class PackagingTests(unittest.TestCase):
    def setUp(self) -> None:
        project_tmp = REPO / ".tmp"
        project_tmp.mkdir(exist_ok=True)
        self.scratch = Path(tempfile.mkdtemp(dir=project_tmp, prefix="package-test-"))
        self.repo = self.scratch / "checkout with spaces"
        self.repo.mkdir()
        self.output = self.scratch / "custom output"

    def put(self, relative: str, content: bytes) -> None:
        path = self.repo / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)

    def put_json(self, relative: str, data: object) -> None:
        self.put(relative, json.dumps(data).encode("utf-8"))

    def versions(self) -> None:
        self.put_json("package.json", {"version": VERSION})
        self.put_json("package-lock.json", {"version": VERSION, "packages": {"": {"version": VERSION}}})
        self.put_json("plugin.json", {"version": VERSION})
        self.put_json("mcp_config.json", {
            "mcpServers": {"task-board": {"env": {"AGENT_TEAM_PLUGIN_VERSION": VERSION}}},
        })
        self.put("mcp-server/src/ui/contract.ts", f'export const PLUGIN_VERSION = "{VERSION}";\r\n'.encode())
        self.put("README.md", f"# Agent Team\n\nVersion `{VERSION}`. Notes.\n\n2.0.0 history entry.\n".encode("utf-8"))
        self.put("i18n/zh-CN/README.md", f"# Agent Team\n\n版本 `{VERSION}`。说明。\n\n2.0.0 历史条目。\n".encode("utf-8"))
        self.put("skills/agent-team/SKILL.md", f"---\nname: agent-team\n---\n\n# Agent Team Protocol (v{VERSION})\n".encode())

    def build_fixture(self, *, omit: str | None = None) -> dict[str, bytes]:
        for relative in EXPECTED_FILES - {omit}:
            self.put(relative, f"fixture for {relative}\r\n".encode() + bytes((0, 255)))
        self.versions()
        self.put("scripts/verify-mcp.mjs", b"// fixture verifier; replaced by a test double\n")
        return {p: (self.repo / p).read_bytes() for p in EXPECTED_FILES - {omit}}

    def run_cli(self, *args: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = release.main(list(args), root=self.repo)
        return code, out.getvalue(), err.getvalue()

    def test_check_version_does_not_need_dist_or_create_outputs(self) -> None:
        self.versions()
        self.assertFalse((self.repo / "assets").exists(), "versions only: no screenshots required")
        for args in (("--check-version",), ("--check-version", "--tag", f"v{VERSION}")):
            with self.subTest(args=args):
                code, out, err = self.run_cli(*args)
                self.assertEqual(code, 0, err)
                self.assertIn(f"v{VERSION}", out)
        self.assertFalse((self.repo / ".tmp").exists())
        self.assertFalse((self.repo / "artifacts").exists())

    def test_check_version_rejects_mismatches_in_each_declared_location(self) -> None:
        old = "1.2.2"
        lock_top = {"version": old, "packages": {"": {"version": VERSION}}}
        lock_root = {"version": VERSION, "packages": {"": {"version": old}}}
        mcp = {"mcpServers": {"task-board": {"env": {"AGENT_TEAM_PLUGIN_VERSION": old}}}}
        for relative, content, expected_error in (
            ("package.json", b'{"version":"invalid"}', "package.json"),
            ("package-lock.json", json.dumps(lock_top).encode(), "package-lock.json (version)"),
            ("package-lock.json", json.dumps(lock_root).encode(), "package-lock.json (packages..version)"),
            ("plugin.json", json.dumps({"version": old}).encode(), "plugin.json"),
            ("mcp_config.json", json.dumps(mcp).encode(), "AGENT_TEAM_PLUGIN_VERSION"),
            ("mcp-server/src/ui/contract.ts", f'export const PLUGIN_VERSION = "{old}";'.encode(), "contract.ts"),
            ("README.md", f"Version `{old}`.\n\nOld section mentions `{VERSION}`.".encode(), "README.md"),
            ("i18n/zh-CN/README.md", f"版本 `{old}`。\n\n旧小节里的 `{VERSION}`。".encode(), "i18n/zh-CN/README.md"),
            ("skills/agent-team/SKILL.md", f"# Agent Team Protocol (v{old})\n{VERSION}".encode(), "SKILL.md"),
        ):
            with self.subTest(path=relative, expected_error=expected_error):
                self.versions()
                self.put(relative, content)
                code, _, err = self.run_cli("--check-version")
                self.assertEqual(code, 1)
                self.assertIn(expected_error, err)

    def test_check_version_rejects_wrong_and_malformed_tags(self) -> None:
        self.versions()
        for tag in ("v1.2.2", "v1.2.03", "v1.2.3-rc.1", "1.2.3", "../v1.2.3"):
            with self.subTest(tag=tag):
                code, _, err = self.run_cli("--check-version", "--tag", tag)
                self.assertEqual(code, 1)
                self.assertIn("tag", err.lower())

    def test_publishes_only_allowlisted_bytes_after_extracted_handshake(self) -> None:
        payload = self.build_fixture()
        # Test the seven source values, not just the absence of unwanted keys.
        runtime = {
            "name": "antigravity-agent-team", "version": VERSION, "type": "commonjs",
            "license": "MIT", "engines": {"node": ">=22.19.0"}, "private": True,
            "description": "Agent Team 测试",
        }
        self.put_json("package.json", {
            **runtime,
            "scripts": {"build": "source only"},
            "dependencies": {"bundled-js": "1.0.0"},
            "optionalDependencies": {"sharp": "0.35.6"},
            "devDependencies": {"build-tool": "1.0.0"},
            "peerDependencies": {"other": "1.0.0"},
        })
        source_manifest = (self.repo / "package.json").read_bytes()
        unpacked_payloads: list[dict[str, bytes]] = []
        for sentinel in (
            ".git/config", ".local/checkouts/nested/.git", ".worktrees/copy/dist/mcp-server/index.js",
            ".agent-team/models.json", ".env", "node_modules/leak/index.js", "dist/.env",
            "dist/spare.js", "dist/assets/avatar-packs/chibi-doll/forgotten.png",
            "dist/local-checkout/.git", "dist/local-checkout/dist/mcp-server/index.js",
            "skills/agent-team/references/private.md", "mcp-server/src/private.ts",
            "CONTRIBUTING.md", "i18n/zh-CN/CONTRIBUTING.md", "README.en.md", "CHANGELOG.en.md",
            "artifacts/older.zip",
            "assets/screenshots/board.png", "assets/screenshots/review.png", "assets/screenshots/sidebar.png",
            "assets/screenshots/board.png.orig", "assets/screenshots/dependencies.png",
            "assets/screenshots/extra.png", "assets/screenshots/nested/board.png",
            "assets/screenshots/team.png",
        ):
            self.put(sentinel, b"must not ship")

        def verify(verifier: Path, plugin: Path) -> None:
            self.assertEqual(verifier, self.repo / "scripts/verify-mcp.mjs")
            self.assertTrue(verifier.is_absolute() and plugin.is_absolute())
            self.assertEqual(plugin.parent.parent, self.repo / ".tmp")
            self.assertTrue(plugin.parent.name.startswith("package-"))
            self.assertFalse(self.output.exists(), "outputs must not exist before handshake succeeds")
            unpacked = {p.relative_to(plugin).as_posix(): p.read_bytes() for p in plugin.rglob("*") if p.is_file()}
            self.assertEqual(json.loads(unpacked["package.json"]), runtime)
            self.assertEqual(unpacked | {"package.json": payload["package.json"]}, payload)
            unpacked_payloads.append(unpacked)

        with patch.object(release, "verify_mcp", side_effect=verify) as handshake:
            code, out, err = self.run_cli("--tag", f"v{VERSION}", "--output", str(self.output))
        self.assertEqual(code, 0, err)
        self.assertEqual(handshake.call_count, 2)
        self.assertEqual(len({call.args[1].parent for call in handshake.call_args_list}), 2)
        self.assertEqual(unpacked_payloads[0], unpacked_payloads[1])
        self.assertEqual((self.repo / "package.json").read_bytes(), source_manifest)
        self.assertEqual({p.name for p in self.output.iterdir()}, set(ASSET_NAMES))
        self.assertEqual(out.splitlines(), [f"Created {self.output / name}" for name in ASSET_NAMES])
        data = {}
        for name, checksum in ((ZIP_NAME, SHA_NAME), (TAR_NAME, TAR_SHA_NAME)):
            data[name] = (self.output / name).read_bytes()
            expected_digest = hashlib.sha256(data[name]).hexdigest()
            self.assertEqual((self.output / checksum).read_bytes(), f"{expected_digest}  {name}\n".encode("ascii"))
        with zipfile.ZipFile(io.BytesIO(data[ZIP_NAME])) as archive:
            self.assertEqual(sorted(archive.namelist()), sorted(EXPECTED_FILES))
            self.assertEqual({name: archive.read(name) for name in archive.namelist()}, unpacked_payloads[0])
        with tarfile.open(fileobj=io.BytesIO(data[TAR_NAME]), mode="r:gz") as archive:
            self.assertEqual(sorted(archive.getnames()), sorted(EXPECTED_FILES))
            self.assertTrue(all(entry.type == tarfile.REGTYPE for entry in archive.getmembers()))
            self.assertEqual({name: archive.extractfile(name).read() for name in archive.getnames()}, unpacked_payloads[1])

    def test_version_only_fixture_does_not_gain_fabricated_package_metadata(self) -> None:
        self.build_fixture()
        with patch.object(release, "verify_mcp"):
            code, _, err = self.run_cli("--output", str(self.output))
        self.assertEqual(code, 0, err)
        with zipfile.ZipFile(self.output / ZIP_NAME) as archive:
            self.assertEqual(json.loads(archive.read("package.json")), {"version": VERSION})
        with tarfile.open(self.output / TAR_NAME, mode="r:gz") as archive:
            self.assertEqual(json.load(archive.extractfile("package.json")), {"version": VERSION})

    def test_missing_required_market_manifest_fails_without_outputs_or_handshake(self) -> None:
        self.build_fixture(omit="agy-market.json")
        with patch.object(release, "verify_mcp") as handshake:
            code, out, err = self.run_cli("--output", str(self.output))
        self.assertEqual(code, 1, err)
        self.assertIn("Required file is missing: agy-market.json", err)
        self.assertEqual(out, "")
        self.assertFalse(self.output.exists())
        handshake.assert_not_called()

    def test_missing_required_notice_fails_without_outputs(self) -> None:
        self.build_fixture(omit=NOTICE)
        with patch.object(release, "verify_mcp") as handshake:
            code, _, err = self.run_cli("--output", str(self.output))
        self.assertEqual(code, 1)
        self.assertIn(NOTICE, err)
        self.assertFalse(self.output.exists())
        handshake.assert_not_called()

    def test_missing_required_screenshots_each_fail_without_outputs_or_handshake(self) -> None:
        for screenshot in SCREENSHOTS:
            with self.subTest(screenshot=screenshot):
                # A fresh checkout per locale and image: no omitted file can be left over.
                image = Path(screenshot)
                case = self.scratch / f"{image.parent.name}-{image.stem}"
                self.repo = case / "checkout"
                self.output = case / "output"
                self.repo.mkdir(parents=True)
                self.build_fixture(omit=screenshot)
                with patch.object(release, "verify_mcp") as handshake:
                    code, _, err = self.run_cli("--output", str(self.output))
                self.assertEqual(code, 1)
                self.assertIn(screenshot, err)
                self.assertFalse(self.output.exists())
                handshake.assert_not_called()

    def test_does_not_treat_nested_checkout_as_build_output(self) -> None:
        self.build_fixture()
        self.put("dist/mcp-server/.git", b"gitdir: not in this checkout")
        code, _, err = self.run_cli("--output", str(self.output))
        self.assertEqual(code, 1)
        self.assertIn("nested Git checkout", err)
        self.assertFalse(self.output.exists())

    def test_nonregular_input_fails_without_outputs(self) -> None:
        self.build_fixture(omit=NOTICE)
        (self.repo / NOTICE).mkdir()
        code, _, err = self.run_cli("--output", str(self.output))
        self.assertEqual(code, 1)
        self.assertIn("Not a regular file", err)
        self.assertFalse(self.output.exists())

    def test_required_payload_is_not_read_through_a_hardlink(self) -> None:
        self.build_fixture(omit=NOTICE)
        outside = self.scratch / "unrelated.txt"
        outside.write_bytes(b"not intended for the release")
        os.link(outside, self.repo / NOTICE)
        code, _, err = self.run_cli("--output", str(self.output))
        self.assertEqual(code, 1)
        self.assertIn("links are not allowed", err)
        self.assertFalse(self.output.exists())

    def test_output_cannot_traverse_a_linked_directory(self) -> None:
        self.build_fixture()
        # A Windows directory junction needs no developer-mode symlink privileges.
        target = self.scratch / "outside output"
        target.mkdir()
        linked = self.scratch / "linked output"
        if os.name == "nt":
            result = subprocess.run(
                [os.environ["COMSPEC"], "/d", "/c", "mklink", "/J", linked.name, target.name],
                cwd=self.scratch, capture_output=True, timeout=10,
            )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        else:
            linked.symlink_to(target, target_is_directory=True)
        for output in (linked, linked / "more output"):
            code, _, err = self.run_cli("--output", str(output))
            self.assertEqual(code, 1)
            self.assertIn("links are not allowed", err)
            self.assertEqual(list(target.iterdir()), [])

    def test_collision_does_not_overwrite_or_start_handshake(self) -> None:
        self.build_fixture()
        self.output.mkdir()
        earlier = self.output / SHA_NAME
        earlier.write_bytes(b"retained checksum")
        with patch.object(release, "verify_mcp") as handshake:
            code, _, err = self.run_cli("--output", str(self.output))
        self.assertEqual(code, 1)
        self.assertIn("Refusing to overwrite", err)
        self.assertEqual(earlier.read_bytes(), b"retained checksum")
        self.assertFalse((self.output / ZIP_NAME).exists())
        handshake.assert_not_called()

    def test_exclusive_publish_rolls_back_only_this_runs_file_on_collision(self) -> None:
        self.output.mkdir()
        earlier = self.output / SHA_NAME
        earlier.write_bytes(b"racing writer")
        with self.assertRaises(FileExistsError):
            release.publish(self.output, {ZIP_NAME: b"new zip", SHA_NAME: b"new checksum"})
        self.assertEqual(earlier.read_bytes(), b"racing writer")
        self.assertFalse((self.output / ZIP_NAME).exists())

    def test_late_fourth_asset_collision_rolls_back_the_other_three(self) -> None:
        self.build_fixture()
        publish = release.publish

        def race(output: Path, files: dict[str, bytes]) -> None:
            self.assertEqual(tuple(files), ASSET_NAMES)
            output.mkdir()
            (output / TAR_SHA_NAME).write_bytes(b"racing writer")
            publish(output, files)

        with patch.object(release, "verify_mcp") as handshake, patch.object(release, "publish", side_effect=race):
            code, _, err = self.run_cli("--output", str(self.output))
        self.assertEqual(code, 1, err)
        self.assertIn(TAR_SHA_NAME, err)
        self.assertEqual(handshake.call_count, 2)
        self.assertEqual({path.name for path in self.output.iterdir()}, {TAR_SHA_NAME})
        self.assertEqual((self.output / TAR_SHA_NAME).read_bytes(), b"racing writer")

    def test_failed_mcp_process_neither_inherits_environment_nor_publishes(self) -> None:
        self.build_fixture()
        node = Path(sys.executable).parent / ("node.exe" if os.name == "nt" else "node")
        env = {"NODE_OPTIONS": "must-not-pass", "NODE_PATH": "private-modules", "HOME": "real-home"}
        for failure, diagnostic in (
            (subprocess.CalledProcessError(9, str(node)), "MCP verification failed (exit 9)"),
            (subprocess.TimeoutExpired(str(node), 60), "MCP verification timed out"),
        ):
            with self.subTest(failure=failure):
                with patch.dict(os.environ, env), patch.object(release, "node_executable", return_value=node), \
                     patch.object(release.subprocess, "run", side_effect=failure) as run:
                    code, _, err = self.run_cli("--output", str(self.output))
                self.assertEqual(code, 1)
                self.assertIn(diagnostic, err)
                self.assertFalse(self.output.exists())
                run.assert_called_once()
                kwargs = run.call_args.kwargs
                self.assertNotIn("NODE_OPTIONS", kwargs["env"])
                self.assertNotIn("NODE_PATH", kwargs["env"])
                self.assertEqual(kwargs["env"]["HOME"], str(kwargs["cwd"].parent))
                self.assertTrue(kwargs["check"])
                self.assertGreater(kwargs["timeout"], 0)

    def test_unexpected_archive_manifest_and_bytes_prevent_publication(self) -> None:
        self.build_fixture()
        original = release.build_zip
        for extra_or_changed, message in (
            ({"../outside.txt": b"unexpected"}, "ZIP manifest"),
            ({"assets/logo.png": b"new bytes with valid ZIP checksum"}, "ZIP bytes"),
        ):
            with self.subTest(entries=extra_or_changed):
                with patch.object(release, "build_zip", side_effect=lambda entries: original(entries | extra_or_changed)), \
                     patch.object(release, "verify_mcp") as handshake:
                    code, _, err = self.run_cli("--output", str(self.output))
                self.assertEqual(code, 1)
                self.assertIn(message, err)
                self.assertFalse(self.output.exists())
                self.assertEqual(list((self.repo / ".tmp").rglob("outside.txt")), [])
                handshake.assert_not_called()

    def test_zip_physical_deviations_are_rejected_before_extraction_and_handshake(self) -> None:
        self.build_fixture()
        original = release.build_zip
        original_extract = zipfile.ZipFile.extractall

        def replace_names(data: bytes, old: bytes, new: bytes) -> bytes:
            self.assertEqual(len(old), len(new))
            self.assertEqual(data.count(old), 2)  # Local header and central directory.
            return data.replace(old, new)

        def nul_suffix(payload: dict[str, bytes]) -> bytes:
            renamed = dict(payload)
            renamed["LICENSE+extra"] = renamed.pop("LICENSE")
            return replace_names(original(renamed), b"LICENSE+extra", b"LICENSE\x00extra")

        def change_crc(data: bytes, signature: bytes, offset: int) -> bytes:
            position = data.index(signature) + offset
            return data[:position] + bytes((data[position] ^ 0xff,)) + data[position + 1:]

        def invalid_deflate(payload: dict[str, bytes]) -> bytes:
            data = original(payload)
            self.assertTrue(data.startswith(b"PK\x03\x04"))
            name_and_extra_size = int.from_bytes(data[26:28], "little") + int.from_bytes(data[28:30], "little")
            position = 30 + name_and_extra_size
            # BTYPE=3 is reserved; a DEFLATE decoder rejects this first block.
            return data[:position] + bytes((data[position] | 0b110,)) + data[position + 1:]

        for label, generate in (
            ("backslash", lambda p: replace_names(original(p), b"assets/logo.png", b"assets\\logo.png")),
            ("nul-suffix", nul_suffix),
            ("local-crc", lambda p: change_crc(original(p), b"PK\x03\x04", 14)),
            ("central-crc", lambda p: change_crc(original(p), b"PK\x01\x02", 16)),
            ("malformed-deflate", invalid_deflate),
            ("trailer", lambda p: original(p) + b"trailing data"),
            ("concatenated", lambda p: original(p) * 2),
            ("prefix", lambda p: b"leading data" + original(p)),
        ):
            self.output = self.scratch / f"zip-output-{label}"
            with self.subTest(case=label), patch.object(release, "build_zip", side_effect=generate) as build, \
                 patch.object(zipfile.ZipFile, "extractall", autospec=True, side_effect=original_extract) as extract, \
                 patch.object(release, "verify_mcp") as handshake:
                code, _, err = self.run_cli("--output", str(self.output))
                self.assertEqual(code, 1, err)
                self.assertTrue(err.startswith("Release error:"), err)
                self.assertIn("ZIP", err)
                self.assertFalse(self.output.exists())
                build.assert_called_once()
                extract.assert_not_called()
                handshake.assert_not_called()

    def test_zip_bytes_written_to_staging_are_still_verified(self) -> None:
        self.build_fixture()
        original = zipfile.ZipFile.extractall

        def alter_extracted(archive: zipfile.ZipFile, plugin: Path) -> None:
            original(archive, plugin)
            (plugin / "assets/logo.png").write_bytes(b"different bytes after extraction")

        with patch.object(zipfile.ZipFile, "extractall", new=alter_extracted), \
             patch.object(release, "verify_mcp") as handshake:
            code, _, err = self.run_cli("--output", str(self.output))
        self.assertEqual(code, 1, err)
        self.assertIn("Extracted bytes", err)
        self.assertFalse(self.output.exists())
        handshake.assert_not_called()


if __name__ == "__main__":
    unittest.main()
