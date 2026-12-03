#!/usr/bin/env python3
"""Restore the reviewed ChainChat commits on the exact OpenClaw Git base."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys


def main():
    bundle = Path(__file__).resolve().parent
    source = Path(sys.argv[1]).resolve(strict=True)
    receipt = json.loads((bundle / "source.json").read_text(encoding="utf-8"))
    archive = bundle / "openclaw-chainchat.bundle"

    def git(*args):
        return subprocess.check_output(["git", "-C", str(source), *args], text=True).strip()

    if git("rev-parse", "HEAD") != receipt["upstreamCommit"] or git("status", "--porcelain"):
        raise SystemExit("Use a clean checkout of the pinned OpenClaw commit.")
    if hashlib.sha256(archive.read_bytes()).hexdigest() != receipt["bundleSha256"]:
        raise SystemExit("ChainChat source bundle checksum mismatch.")
    if git("bundle", "list-heads", str(archive)) != f"{receipt['forkCommit']} {receipt['forkRef']}":
        raise SystemExit("ChainChat source bundle head mismatch.")
    git("bundle", "verify", str(archive))
    git("fetch", "--no-tags", str(archive), receipt["forkRef"])
    git("checkout", "--detach", receipt["forkCommit"])
    if git("rev-parse", "HEAD^{tree}") != receipt["forkTree"]:
        raise SystemExit("Reconstructed ChainChat source tree differs from the reviewed tree.")
    print(f"Verified fork source tree {receipt['forkTree']}")


if __name__ == "__main__":
    main()
