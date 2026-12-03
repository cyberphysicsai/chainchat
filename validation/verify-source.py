"""Attest the frozen Windows qualification candidate before either build."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys


ROOT = Path(__file__).resolve().parent.parent
COMMIT = "823e60fcb418a5edbb139d0f3b54ae087a865ac4"
TREE = "a2c96ada950c17413e00288c92b99230e95a2362"
PARENT = "bb7c40a229a191c1679fe85f06f35282c7a575ad"
UPSTREAM = "4325eea797d92cc7782964e0c4a6f1c48a9b0ab0"
CLAUDE = "ec18f7a370345c2fb6dd46d89689771961a34026"
LOCK = "e4dc56c734e9e35f440a1a63a2e6fe798fa1d2a9"
SKILL = "b74f5d5318e96e0b31efc678ef14753a0787d71b"
SKILL_COMMIT = "7fb41d7087aacc23e390441458e680d63c27d15a"
BUNDLE = "f42d3a0008cec5982cfdfb1e08927737e36a865165bda54283a57879ededafe3"
REF = "refs/heads/qualification/windows-823e60fc-20261203"


def main():
    checkout = Path(sys.argv[1]).resolve(strict=True)
    roots = ROOT / "native-distribution"
    source = json.loads((roots / "source.json").read_text(encoding="utf-8"))

    def git(*command):
        return subprocess.check_output(["git", "--no-optional-locks", "-C", str(checkout), *command],
                                       text=True).strip()

    assert source == {
        "version": None, "openclaw": "2026.11.13", "upstreamCommit": UPSTREAM,
        "forkCommit": COMMIT, "forkRef": REF, "forkTree": TREE, "skillCommit": SKILL_COMMIT,
        "skillTree": SKILL, "bundleSha256": BUNDLE,
    }
    archive = roots / "openclaw-chainchat.bundle"
    with archive.open("rb") as handle:
        assert hashlib.file_digest(handle, "sha256").hexdigest() == BUNDLE
    assert git("bundle", "list-heads", str(archive)) == f"{COMMIT} {REF}"
    assert git("rev-parse", "HEAD") == COMMIT and git("rev-parse", "HEAD^{tree}") == TREE
    assert git("rev-list", "--parents", "-n", "1", COMMIT) == f"{COMMIT} {PARENT}"
    git("merge-base", "--is-ancestor", UPSTREAM, COMMIT)
    git("merge-base", "--is-ancestor", CLAUDE, COMMIT)
    assert git("rev-parse", f"{COMMIT}:pnpm-lock.yaml") == LOCK
    assert git("rev-parse", f"{COMMIT}:extensions/chainchat/skill/proof-of-interaction") == SKILL
    assert not git("status", "--porcelain", "--untracked-files=all")
    print(json.dumps({**source, "parent": PARENT, "lockBlob": LOCK, "claudeWindowsProfileCommit": CLAUDE}),
          flush=True)


if __name__ == "__main__":
    main()
