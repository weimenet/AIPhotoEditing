#!/usr/bin/env python3
"""Download and verify the pinned desktop dependencies.

Usage:
  python scripts/fetch-deps.py --vendor                 # vendor JS libs -> desktop/vendor
  python scripts/fetch-deps.py --target windows-x64     # full edition: stage runtime into src-tauri/resources
  python scripts/fetch-deps.py --target macos-arm64 --stage /tmp/stage

The same manifest (config/dependencies.json) is shipped to the installer for the
"online slim" edition: the Windows NSIS hook / macOS app runs the installer scripts
which download, verify and unpack these exact archives at install time.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sys
import tarfile
import tempfile
import time
import urllib.request
from pathlib import Path

DESKTOP = Path(__file__).resolve().parent.parent
MANIFEST = DESKTOP / "config" / "dependencies.json"
CACHE = DESKTOP / ".cache" / "deps"
UA = "AIPhotoWorkbenchBuild/0.1 (+https://github.com/)"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def download(url: str, dest: Path, expected: str | None, size: int | None = None) -> Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists():
        if expected and sha256_file(dest) == expected:
            print(f"  cached {dest.name} ({dest.stat().st_size} bytes)")
            return dest
        print(f"  stale {dest.name}, re-downloading")
        dest.unlink()
    tmp = dest.with_suffix(dest.suffix + ".part")
    print(f"  GET {url}")
    request = urllib.request.Request(url, headers={"User-Agent": UA})
    started = time.time()
    total = 0
    last_print = 0.0
    try:
        with urllib.request.urlopen(request, timeout=120) as response, tmp.open("wb") as out:
            while True:
                chunk = response.read(1024 * 1024)
                if not chunk:
                    break
                out.write(chunk)
                total += len(chunk)
                if time.time() - last_print > 2:
                    last_print = time.time()
                    print(f"    {total / 1048576:7.1f} MiB ({total / 1048576 / max(0.1, time.time() - started):5.1f} MiB/s)", flush=True)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise
    if size and total != size:
        tmp.unlink(missing_ok=True)
        raise RuntimeError(f"size mismatch for {url}: got {total}, expected {size}")
    acquired = sha256_file(tmp)
    if expected and acquired != expected.lower():
        tmp.unlink(missing_ok=True)
        raise RuntimeError(f"sha256 mismatch for {url}: got {acquired}, expected {expected}")
    tmp.replace(dest)
    print(f"  OK {dest.name} sha256={acquired}")
    return dest


def safe_extract(archive: Path, target: Path) -> None:
    with tarfile.open(archive, "r:gz") as tar:
        members = tar.getmembers()
        for member in members:
            resolved = (target / member.name).resolve()
            if not str(resolved).startswith(str(target.resolve())):
                raise RuntimeError(f"unsafe path in archive: {member.name}")
        try:
            tar.extractall(target, filter="data")
        except TypeError:  # Python < 3.12
            tar.extractall(target)


def stage_python(entry: dict, runtime: Path, cache: Path, target_key: str) -> Path:
    archive = cache / f"{target_key}-python.tar.gz"
    download(entry["url"], archive, entry["sha256"], entry.get("size"))
    dest = runtime / "python"
    if dest.exists():
        shutil.rmtree(dest)
    runtime.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="aiphoto-py-") as temp:
        temp_path = Path(temp)
        safe_extract(archive, temp_path)
        source = temp_path / "python"
        if not source.is_dir():
            candidates = [p for p in temp_path.iterdir() if p.is_dir()]
            if len(candidates) != 1:
                raise RuntimeError("unexpected python archive layout")
            source = candidates[0]
        shutil.move(str(source), str(dest))
    exe = dest / ("python.exe" if (dest / "python.exe").exists() else "bin/python3")
    if not exe.exists():
        raise RuntimeError(f"python executable missing after extraction: {dest}")
    print(f"  staged python -> {dest}")
    return dest


def stage_codex(entry: dict, runtime: Path, cache: Path, target_key: str) -> Path:
    archive_kind = entry.get("archive", "exe")
    dest_dir = runtime / "codex"
    dest_dir.mkdir(parents=True, exist_ok=True)
    if archive_kind in ("exe", "zip"):
        suffix = ".exe" if archive_kind == "exe" else ".zip"
        archive = cache / f"{target_key}-codex{suffix}"
        download(entry["url"], archive, entry["sha256"], entry.get("size"))
        dest = dest_dir / ("codex.exe" if os.name == "nt" or archive_kind == "exe" else "codex")
        shutil.copyfile(archive, dest)
    else:
        archive = cache / f"{target_key}-codex.tar.gz"
        download(entry["url"], archive, entry["sha256"], entry.get("size"))
        with tempfile.TemporaryDirectory(prefix="aiphoto-codex-") as temp:
            temp_path = Path(temp)
            safe_extract(archive, temp_path)
            candidates = []
            for candidate in temp_path.rglob("*"):
                if not candidate.is_file():
                    continue
                name = candidate.name
                if name in ("codex", "codex.exe") or (name.startswith("codex") and (name.endswith(".exe") or "." not in name)):
                    candidates.append(candidate)
            if not candidates:
                names = [str(p.relative_to(temp_path)) for p in temp_path.rglob("*") if p.is_file()][:10]
                raise RuntimeError(f"no codex binary found in archive: {names}")
            picked = candidates[0]
            dest = dest_dir / ("codex.exe" if picked.name.endswith(".exe") else "codex")
            shutil.copyfile(picked, dest)
    try:
        dest.chmod(dest.stat().st_mode | 0o755)
    except OSError:
        pass
    print(f"  staged codex -> {dest}")
    return dest


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--vendor", action="store_true", help="fetch pinned vendor JS libraries into desktop/vendor")
    parser.add_argument("--target", choices=["windows-x64", "windows-arm64", "macos-arm64", "macos-x64"])
    parser.add_argument("--stage", default=str(DESKTOP / "src-tauri" / "resources"), help="runtime staging directory (full edition)")
    parser.add_argument("--cache", default=str(CACHE))
    parser.add_argument("--only", choices=["python", "codex"], help="with --target: stage only one component")
    args = parser.parse_args()
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    cache = Path(args.cache)
    failed = False

    if args.vendor:
        print("vendor libraries:")
        vendor_dir = DESKTOP / "vendor"
        vendor_dir.mkdir(parents=True, exist_ok=True)
        for name, entry in manifest["vendor"].items():
            try:
                dest = vendor_dir / entry["target"]
                download(entry["url"], dest, entry["sha256"], entry.get("size"))
                print(f"  vendor {name} {entry['version']} -> {dest}")
            except Exception as exc:  # noqa: BLE001
                failed = True
                print(f"  FAILED vendor {name}: {exc}")
    if args.target:
        target = manifest["targets"][args.target]
        stage = Path(args.stage)
        runtime = stage / "runtime"
        runtime.mkdir(parents=True, exist_ok=True)
        components = [args.only] if args.only else ["python", "codex"]
        for component in components:
            try:
                print(f"{args.target} {component}:")
                if component == "python":
                    stage_python(target["python"], runtime, cache, args.target)
                else:
                    stage_codex(target["codex"], runtime, cache, args.target)
            except Exception as exc:  # noqa: BLE001
                failed = True
                print(f"  FAILED {component}: {exc}")
    if not args.vendor and not args.target:
        parser.print_help()
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
