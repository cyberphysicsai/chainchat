"""Verify the managed, desktop audit and Cron source scopes independently."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys


ROOT = Path(__file__).resolve().parent.parent
COMMIT = "61e1e2f259fd7c00ff0bb1c0f7040308303f6b52"
TREE = "eb88ed6cd78607277bae204bda1f17c9b099c072"
AUDIT = "44c7ffe7c750347b2a1f59f66cf7a6f7d86a5ec6"
AUDIT_TREE = "c0679b650fdadd5c1347b9d337978616118671d2"
MANAGED = "a124ecd886c87104168766ae429527f07ce6503a"
MANAGED_BASE = "805a810779303eeac865d70ff6007493e60e9351"
UPSTREAM = "4325eea797d92cc7782964e0c4a6f1c48a9b0ab0"
LOCK_BLOB = "e4dc56c734e9e35f440a1a63a2e6fe798fa1d2a9"
SKILL_TREE = "b74f5d5318e96e0b31efc678ef14753a0787d71b"
BUNDLE_SHA256 = "be714d5cbbba409a0753d25f19b725fff18c65d4dd45de9f7a8c49035807e8cd"
FORK_REF = "refs/heads/qualification/desktop-integrated-20261203"


def load(relative):
    return json.loads((ROOT / relative).read_text(encoding="utf-8"))


def main():
    checkout = Path(sys.argv[1]).resolve(strict=True)
    source = load("native-distribution/source.json")
    managed_scope = load("validation/managed-scope.json")
    desktop_scope = load("validation/desktop-scope.json")

    def git(*command):
        return subprocess.check_output(
            ["git", "--no-optional-locks", "-C", str(checkout), *command],
            text=True,
        ).strip()

    assert source["forkCommit"] == git("rev-parse", "HEAD") == COMMIT
    assert source["forkTree"] == git("rev-parse", "HEAD^{tree}") == TREE
    assert source["upstreamCommit"] == UPSTREAM
    assert source["openclaw"] == "2026.11.13" and source["version"] is None
    assert source["forkRef"] == FORK_REF
    with (ROOT / "native-distribution/openclaw-chainchat.bundle").open("rb") as bundle:
        assert hashlib.file_digest(bundle, "sha256").hexdigest() == source["bundleSha256"] == BUNDLE_SHA256
    assert git("rev-list", "--parents", "-n", "1", COMMIT) == f"{COMMIT} {AUDIT}"
    assert git("rev-list", "--parents", "-n", "1", AUDIT) == f"{AUDIT} {MANAGED}"

    managed_range = f"{MANAGED_BASE}..{MANAGED}"
    assert managed_scope["predecessor"] == MANAGED_BASE
    assert len(managed_scope["commits"]) == 20
    assert git("rev-list", "--reverse", managed_range).splitlines() == managed_scope["commits"]
    assert len(managed_scope["changes"]) == 26
    assert git("diff", "--name-status", managed_range).splitlines() == managed_scope["changes"]

    def verify_snapshot(key, predecessor, commit, tree, count):
        record = desktop_scope[key]
        assert record["predecessor"] == predecessor and record["commit"] == commit
        assert git("rev-parse", f"{commit}^{{tree}}") == record["tree"] == tree
        assert len(record["changes"]) == count
        assert git("diff", "--name-status", "--no-renames", f"{predecessor}..{commit}").splitlines() == record["changes"]

    verify_snapshot("audit", MANAGED, AUDIT, AUDIT_TREE, 41)
    verify_snapshot("integrated", AUDIT, COMMIT, TREE, 22)
    assert desktop_scope["lockBlob"] == LOCK_BLOB
    assert source["skillTree"] == managed_scope["skillTree"] == desktop_scope["skillTree"] == SKILL_TREE
    for revision in (MANAGED, AUDIT, COMMIT):
        assert git("rev-parse", f"{revision}:pnpm-lock.yaml") == LOCK_BLOB
        assert git("rev-parse", f"{revision}:extensions/chainchat/skill/proof-of-interaction") == SKILL_TREE
    assert not git("status", "--porcelain", "--untracked-files=all"), "Qualification must start from a clean tree"
    print(json.dumps({
        "source": COMMIT, "tree": TREE, "upstream": UPSTREAM,
        "managedCommits": 20, "managedPaths": 26, "auditPaths": 41, "integratedPaths": 22,
        "lockBlob": LOCK_BLOB, "skillTree": SKILL_TREE, "bundleSha256": BUNDLE_SHA256,
    }))


if __name__ == "__main__":
    main()
