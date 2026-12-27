"""Check synchronized versions and package the built Antigravity plugin."""

from __future__ import annotations

import argparse
from collections.abc import Callable
from functools import cache
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
import zipfile
import zlib


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUTPUT = Path("artifacts/release")
TAR_NAME = "agent-team.tar.gz"
VERSION = r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"
RUNTIME_PACKAGE_FIELDS = ("name", "version", "type", "license", "engines", "private", "description")

# This is the plugin payload, not a source checkout. Keep the dist list in
# sync with build.mjs; never scan dist or any other directory for extra files.
PLUGIN_FILES = (
    "AVATAR-PACK-SPEC.md",
    "CHANGELOG.md",
    "LICENSE",
    "README.md",
    "THIRD_PARTY_NOTICES.md",
    "agents/team-reviewer.md",
    "agents/team-worker.md",
    "agy-market.json",
    "assets/logo.png",
    "assets/screenshots/en/board.png",
    "assets/screenshots/en/review.png",
    "assets/screenshots/en/sidebar.png",
    "assets/screenshots/zh-CN/board.png",
    "assets/screenshots/zh-CN/review.png",
    "assets/screenshots/zh-CN/sidebar.png",
    "examples/models.example.json",
    "hooks.json",
    "i18n/zh-CN/AVATAR-PACK-SPEC.md",
    "i18n/zh-CN/CHANGELOG.md",
    "i18n/zh-CN/README.md",
    "mcp_config.json",
    "package.json",
    "plugin.json",
    "sidecars/team-wake/index.mjs",
    "sidecars/team-wake/sidecar.json",
    "skills/agent-team/SKILL.md",
    "skills/agent-team/references/hooks-and-cli.md",
    "skills/agent-team/references/ui-and-avatars.md",
)
AVATAR_FILES = (
    "pack.json", "claude.png", "deepseek.png", "gemini.png", "grok.png",
    "kimi.png", "llama.png", "minimax.png", "openai.png", "qwen.png", "zai.png",
)
DIST_FILES = (
    "dist/hooks/check-write-scope.js",
    "dist/hooks/track-activity.js",
    "dist/mcp-server/index.js",
    "dist/ui/task-board.html",
    "dist/assets/avatar-packs/community-vendor-logos/NOTICE.txt",
    *(
        f"dist/assets/avatar-packs/{pack}/{name}"
        for pack in ("chibi-doll", "community-vendor-logos")
        for name in AVATAR_FILES
    ),
)


class ReleaseError(Exception):
    """Release inputs, package validation or the MCP check failed."""


def is_reparse_point(info: os.stat_result) -> bool:
    # Windows junctions (including older Python) need more than is_symlink().
    return bool(getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def require_directory(path: Path) -> None:
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or is_reparse_point(info):
        raise ReleaseError(f"Not a regular directory (links are not allowed): {path}")


def required_file(root: Path, relative: str) -> Path:
    file = root / relative
    try:
        for parent in reversed(Path(relative).parents[:-1]):
            directory = root / parent
            require_directory(directory)
            if os.path.lexists(directory / ".git"):
                raise ReleaseError(f"Required file is inside a nested Git checkout: {relative}")
        info = file.lstat()
    except FileNotFoundError as error:
        raise ReleaseError(f"Required file is missing: {relative}") from error
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or is_reparse_point(info):
        raise ReleaseError(f"Not a regular file (links are not allowed): {relative}")
    return file


def version_from_json(read_input: Callable[[str], bytes], relative: str, *keys: str) -> object:
    field = f"{relative} ({'.'.join(keys)})"
    try:
        value = json.loads(read_input(relative).decode("utf-8"))
        for key in keys:
            value = value[key]
    except (ValueError, KeyError, TypeError) as error:
        raise ReleaseError(f"Could not read version from {field}") from error
    return value


def version_from_text(read_input: Callable[[str], bytes], relative: str, pattern: str) -> str:
    text = read_input(relative).decode("utf-8").replace("\r\n", "\n")
    matches = re.findall(pattern, text, re.MULTILINE)
    if len(matches) != 1:
        raise ReleaseError(f"Expected one current version declaration in {relative}")
    return matches[0]


def check_version(read_input: Callable[[str], bytes], tag: str | None) -> str:
    if tag is not None and not re.fullmatch(f"v{VERSION}", tag):
        raise ReleaseError(f"Invalid release tag {tag!r}; expected vX.Y.Z")
    version = version_from_json(read_input, "package.json", "version")
    if not isinstance(version, str) or not re.fullmatch(VERSION, version):
        raise ReleaseError("package.json version must be X.Y.Z")
    if tag is not None and tag != f"v{version}":
        raise ReleaseError(f"Tag {tag!r} does not match package.json version {version}")

    for relative, keys in (
        ("package-lock.json", ("version",)),
        ("package-lock.json", ("packages", "", "version")),
        ("plugin.json", ("version",)),
        ("mcp_config.json", ("mcpServers", "task-board", "env", "AGENT_TEAM_PLUGIN_VERSION")),
    ):
        if version_from_json(read_input, relative, *keys) != version:
            raise ReleaseError(f"{relative} ({'.'.join(keys)}) does not match package.json version {version}")

    for relative, pattern in (
        ("mcp-server/src/ui/contract.ts", r"^export const PLUGIN_VERSION[ \t]*=[ \t]*[\"']([^\"'\n]+)[\"'];[ \t]*$"),
        ("README.md", r"^Version[ \t]+`([^`\n]+)`\."),
        ("i18n/zh-CN/README.md", r"^版本[ \t]+`([^`\n]+)`。"),
        ("skills/agent-team/SKILL.md", r"^# Agent Team Protocol \(v([^()\n]+)\)[ \t]*$"),
    ):
        if version_from_text(read_input, relative, pattern) != version:
            raise ReleaseError(f"{relative} does not match package.json version {version}")
    return version


def runtime_package_json(content: bytes) -> bytes:
    source = json.loads(content.decode("utf-8"))
    if not isinstance(source, dict):
        raise ReleaseError("package.json must be a JSON object")
    # The bundles already contain their JS dependencies. In particular, do not
    # advertise the source checkout's optional native module as a runtime dep.
    projected = {key: source[key] for key in RUNTIME_PACKAGE_FIELDS if key in source}
    return (json.dumps(projected, ensure_ascii=False, allow_nan=False, indent=2) + "\n").encode("utf-8")


def _canonical_zip(payload: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name in sorted(payload):
            entry = zipfile.ZipInfo(name)
            entry.create_system = 3  # Unix mode bits, even on Windows.
            entry.external_attr = (stat.S_IFREG | 0o644) << 16
            archive.writestr(entry, payload[name], compress_type=zipfile.ZIP_DEFLATED)
    return buffer.getvalue()


def build_zip(payload: dict[str, bytes]) -> bytes:
    return _canonical_zip(payload)


def verify_zip_bytes(data: bytes, payload: dict[str, bytes]) -> None:
    """Check the entire ZIP against a trusted expected payload, without extracting."""
    # Do not call build_zip here: re-encode from trusted input separately from
    # the candidate producer. zipfile reads can normalize raw names and ignore
    # local header fields, leading/trailing bytes, or earlier concatenated ZIPs.
    if data != _canonical_zip(payload):
        raise ReleaseError("ZIP bytes do not match the canonical archive for the release inputs")


def tar_member(name: str, size: int) -> tarfile.TarInfo:
    entry = tarfile.TarInfo(name)
    entry.mode = 0o644
    entry.size = size
    return entry


def build_tar_gz(payload: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=buffer, mtime=0) as compressed:
        with tarfile.open(mode="w", fileobj=compressed, format=tarfile.USTAR_FORMAT, encoding="utf-8") as archive:
            for name, content in sorted(payload.items()):
                archive.addfile(tar_member(name, len(content)), io.BytesIO(content))
    return buffer.getvalue()


def extract_and_verify(data: bytes, payload: dict[str, bytes], plugin: Path) -> None:
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        # List equality also rejects duplicates, not just unexpected paths.
        if sorted(archive.namelist()) != sorted(payload):
            raise ReleaseError("ZIP manifest does not match the release allowlist")
        for entry in archive.infolist():
            if not stat.S_ISREG(entry.external_attr >> 16):
                raise ReleaseError(f"ZIP entry is not a regular file: {entry.filename}")
        verify_zip_bytes(data, payload)
        # Only extract after checking every name and the complete physical ZIP.
        archive.extractall(plugin)
    verify_extracted(payload, plugin)


def tar_padded_size(size: int) -> int:
    block = tarfile.BLOCKSIZE
    return (size + block - 1) // block * block


def verify_tar_bytes(data: bytes, payload: dict[str, bytes]) -> dict[str, memoryview]:
    """Check the entire TAR gzip against a trusted expected payload, without extracting."""
    block = tarfile.BLOCKSIZE
    # Read a single gzip stream to its trailer (CRC32 and size), with room for
    # the known payload, TAR end blocks and the final record padding.
    member_bytes = sum(block + tar_padded_size(len(content)) for content in payload.values())
    limit = member_bytes + 2 * block + tarfile.RECORDSIZE
    decoder = zlib.decompressobj(16 + zlib.MAX_WBITS)
    try:
        raw = decoder.decompress(data, limit + 1)
    except zlib.error as error:
        raise ReleaseError(f"Invalid TAR gzip stream: {error}") from error
    if len(raw) > limit:
        raise ReleaseError("TAR exceeds the uncompressed release size limit")
    if not decoder.eof or decoder.unused_data:
        raise ReleaseError("Invalid TAR gzip stream: truncated or trailing data")

    # Inspect physical headers. tarfile.open() can hide PAX/GNU extensions
    # and stop at the first zero block without checking the rest of the TAR.
    offset = 0
    members: dict[str, memoryview] = {}
    while offset + block <= len(raw):
        header = raw[offset:offset + block]
        offset += block
        if not any(header):
            if len(raw) - offset < block or len(raw) % block or any(raw[offset:]):
                raise ReleaseError("Invalid TAR end-of-archive padding")
            break
        if header[257:265] != tarfile.POSIX_MAGIC:
            raise ReleaseError("TAR entry is not in POSIX USTAR format")
        try:
            entry = tarfile.TarInfo.frombuf(header, "utf-8", "strict")
        except (tarfile.HeaderError, UnicodeError) as error:
            raise ReleaseError(f"Invalid TAR header: {error}") from error
        name = entry.name
        if entry.type != tarfile.REGTYPE or any(header[157:257]):
            raise ReleaseError(f"TAR entry is not a regular file: {name!r}")
        if "\\" in name or ":" in name or any(part in ("", ".", "..") for part in name.split("/")):
            raise ReleaseError(f"TAR entry has an unsafe path: {name!r}")
        if name in members:
            raise ReleaseError(f"TAR has a duplicate entry: {name!r}")
        if name not in payload:
            raise ReleaseError(f"TAR manifest does not match the release allowlist: {name!r}")
        expected = payload[name]
        end = offset + tar_padded_size(len(expected))
        if end > len(raw):
            raise ReleaseError(f"Truncated TAR entry bytes: {name!r}")
        content = memoryview(raw)[offset:offset + len(expected)]
        if entry.size != len(expected) or content != expected:
            raise ReleaseError(f"TAR entry bytes do not match release input: {name!r}")
        # Enforce the emitted USTAR subset: fixed modes/owners/times, no
        # hidden data in unused fields, and no GNU numeric encodings.
        if header != tar_member(name, len(expected)).tobuf(format=tarfile.USTAR_FORMAT, encoding="utf-8"):
            raise ReleaseError(f"TAR entry has noncanonical USTAR metadata: {name!r}")
        if any(raw[offset + len(expected):end]):
            raise ReleaseError(f"Invalid TAR entry padding: {name!r}")
        members[name] = content
        offset = end
    else:
        raise ReleaseError("Missing TAR end-of-archive records")
    if set(members) != set(payload):
        raise ReleaseError("TAR manifest does not match the release allowlist")
    return members


def extract_and_verify_tar(data: bytes, payload: dict[str, bytes], plugin: Path) -> None:
    # Do not let the archive create links, set modes or resolve paths. Write
    # only the fully checked regular files to a fresh staging directory.
    for name, content in verify_tar_bytes(data, payload).items():
        path = plugin / name
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("xb") as stream:
            stream.write(content)
    verify_extracted(payload, plugin)


def verify_extracted(payload: dict[str, bytes], plugin: Path) -> None:
    extracted = sorted(path.relative_to(plugin).as_posix() for path in plugin.rglob("*") if not path.is_dir())
    if extracted != sorted(payload):
        raise ReleaseError("Extracted manifest does not match the release allowlist")
    for name, content in payload.items():
        if required_file(plugin, name).read_bytes() != content:
            raise ReleaseError(f"Extracted bytes do not match release input: {name}")


def make_staging(root: Path) -> Path:
    directory = root / ".tmp"
    directory.mkdir(exist_ok=True)
    require_directory(directory)
    return Path(tempfile.mkdtemp(dir=directory, prefix="package-"))


def node_executable() -> Path:
    # Search only absolute PATH directories, never the working directory.
    command = "node.exe" if os.name == "nt" else "node"
    for directory in os.get_exec_path():
        candidate = Path(directory) / command
        if candidate.is_absolute() and candidate.is_file() and os.access(candidate, os.X_OK):
            return candidate.resolve()
    raise ReleaseError("Node.js not found on PATH; install a supported Node.js 22.x before packaging")


def verify_mcp(verifier: Path, plugin: Path) -> None:
    executable = node_executable()
    env = {key: os.environ[key] for key in ("SYSTEMROOT", "WINDIR") if key in os.environ}
    env["PATH"] = str(executable.parent)
    env.update(dict.fromkeys(("HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR"), str(plugin.parent)))
    # The Node verifier separately isolates the bundled server (including module lookup).
    try:
        subprocess.run([str(executable), str(verifier), str(plugin)], cwd=plugin, env=env, check=True, timeout=60)
    except subprocess.CalledProcessError as error:
        raise ReleaseError(f"MCP verification failed (exit {error.returncode}); extracted plugin: {plugin}") from error
    except subprocess.TimeoutExpired as error:
        raise ReleaseError(f"MCP verification timed out; extracted plugin: {plugin}") from error


def check_output(output: Path, names: tuple[str, ...]) -> None:
    for directory in (*reversed(output.parents), output):
        try:
            require_directory(directory)
        except FileNotFoundError:
            break  # A missing ancestor implies the remaining path cannot exist.
    for name in names:
        path = output / name
        if os.path.lexists(path):  # Includes dangling links.
            raise ReleaseError(f"Refusing to overwrite an existing release output: {path}")


def publish(output: Path, files: dict[str, bytes]) -> None:
    output.mkdir(parents=True, exist_ok=True)
    created: list[tuple[Path, os.stat_result]] = []
    try:
        for name, content in files.items():
            path = output / name
            with path.open("xb") as stream:
                created.append((path, os.fstat(stream.fileno())))
                stream.write(content)
    except (OSError, KeyboardInterrupt):
        # Never roll back a pre-existing file or a file replaced by someone else.
        for path, original in reversed(created):
            try:
                if os.path.samestat(path.lstat(), original):
                    path.unlink()
            except OSError as error:
                print(f"Could not roll back this run's incomplete output: {error}", file=sys.stderr)
        raise


def package_release(
    root: Path, read_input: Callable[[str], bytes], version: str, output: Path,
) -> tuple[Path, ...]:
    output = Path(os.path.abspath(output))
    formats = (
        (f"agent-team-v{version}.zip", build_zip, extract_and_verify),
        (TAR_NAME, build_tar_gz, extract_and_verify_tar),
    )
    names = tuple(name for basename, _, _ in formats for name in (basename, f"{basename}.sha256"))
    check_output(output, names)
    payload = {name: read_input(name) for name in (*PLUGIN_FILES, *DIST_FILES)}
    payload["package.json"] = runtime_package_json(payload["package.json"])
    verifier = required_file(root, "scripts/verify-mcp.mjs")
    files: dict[str, bytes] = {}
    plugins: list[Path] = []
    for basename, build, extract in formats:
        archive = build(payload)
        plugin = make_staging(root) / "plugin"
        plugin.mkdir()
        extract(archive, payload, plugin)
        plugins.append(plugin)
        files[basename] = archive
        digest = hashlib.sha256(archive).hexdigest()
        files[f"{basename}.sha256"] = f"{digest}  {basename}\n".encode("ascii")
    # Both archives must pass byte checks before either runs. Verify each
    # independently even though they were built from the same payload.
    for plugin in plugins:
        verify_mcp(verifier, plugin)
    check_output(output, names)
    publish(output, files)
    return tuple(output / name for name in names)


def main(argv: list[str] | None = None, *, root: Path = ROOT) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tag", metavar="vX.Y.Z", help="require this release tag to match the project version")
    parser.add_argument("--check-version", action="store_true", help="check versions only; do not package")
    parser.add_argument("--output", type=Path, metavar="DIR", help=f"output directory (default: {DEFAULT_OUTPUT})")
    args = parser.parse_args(argv)
    if args.check_version and args.output is not None:
        parser.error("--output cannot be combined with --check-version")

    # Version checks and both archives must use the same snapshot of inputs.
    @cache
    def read_input(relative: str) -> bytes:
        return required_file(root, relative).read_bytes()

    try:
        version = check_version(read_input, args.tag)
        if args.check_version:
            print(f"Version check passed: v{version}")
        else:
            for asset in package_release(root, read_input, version, args.output or DEFAULT_OUTPUT):
                print(f"Created {asset}")
    except (ReleaseError, OSError, ValueError, zipfile.BadZipFile) as error:
        print(f"Release error: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
