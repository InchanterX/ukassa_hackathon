"""Inventory historical Git blobs without checking out or executing historical code."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import tomllib

REVISION = "fa0422e3278e9a02dc1fe5ec4b44b4127f707c52"
PREFIX = "experiments/9eed6e74-b0a2-4dc1-b1e5-b686be52acac/"
ROOT = Path(__file__).resolve().parents[3]
OUTPUT = Path(__file__).with_name("source-inventory.json")


def git(*args):
    return subprocess.run(["git", *args], cwd=ROOT, check=True, capture_output=True, timeout=30).stdout


def inventory():
    files = []
    for line in git("ls-tree", "-r", REVISION, "--", "experiments").decode().splitlines():
        metadata, path = line.split("\t", 1)
        mode, kind, oid = metadata.split()
        if kind != "blob":
            continue
        blob = git("cat-file", "blob", oid)
        files.append({"path": path, "git_blob": oid, "bytes": len(blob), "sha256": hashlib.sha256(blob).hexdigest()})
    lock = tomllib.loads(git("show", f"{REVISION}:{PREFIX}demo/uv.lock").decode())
    project = tomllib.loads(git("show", f"{REVISION}:{PREFIX}demo/pyproject.toml").decode())
    return {
        "revision": REVISION,
        "tree": git("rev-parse", f"{REVISION}^{{tree}}").decode().strip(),
        "scope": "all experiments/* blobs at the named revision; source inspection only",
        "audited_lineage": PREFIX.rstrip("/"),
        "python": project["project"]["requires-python"],
        "direct_dependencies": project["project"]["dependencies"],
        "locked_packages": [{"name": p["name"], "version": p.get("version")} for p in lock["package"]],
        "files": files,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", help="compare inventory without changing it")
    args = parser.parse_args()
    result = inventory()
    if args.check:
        if json.loads(OUTPUT.read_text()) != result:
            raise SystemExit("Historical blob inventory differs")
        print(f"Historical blob inventory matches: {len(result['files'])} files; no historical code executed")
    else:
        OUTPUT.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n")
        print(f"Wrote {len(result['files'])} source blob records")
