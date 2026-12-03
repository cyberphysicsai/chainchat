"""Import the reviewed Advisor delta on top of the pinned desktop candidate."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys


HERE = Path(__file__).resolve().parent
BASE = "c8fb7d547db1af6a2669e4ff816e52f1915c64d6"
BASE_TREE = "288a28ae4aac5d093adfe2c16b6ad4350f6774e2"
SKILL_PATH = "extensions/chainchat/skill/proof-of-interaction"


def admit(checkout):
    scope = json.loads((HERE / "scope.json").read_bytes())
    bundle = HERE / "candidate.bundle"
    assert bundle.resolve(strict=True) == bundle
    assert hashlib.sha256(bundle.read_bytes()).hexdigest() == scope["bundleSha256"]

    def git(*args):
        return subprocess.check_output(["git", "--no-optional-locks", "-C", str(checkout), *args])

    def object_id(revision):
        return git("rev-parse", "--verify", revision).decode("ascii").strip()

    assert not git("status", "--porcelain", "--untracked-files=all")
    assert scope["base"] == object_id("HEAD") == BASE
    assert object_id("HEAD^{tree}") == BASE_TREE
    candidate = scope["candidate"]
    assert git("bundle", "list-heads", str(bundle)).decode("ascii").strip() == candidate + " HEAD"
    git("bundle", "verify", str(bundle))
    git("-c", "protocol.file.allow=always", "fetch", "--no-tags", "--no-write-fetch-head", str(bundle), "HEAD")
    assert object_id(candidate + "^") == BASE
    assert object_id(candidate + "^{tree}") == scope["tree"]
    for pinned_path in ("pnpm-lock.yaml", SKILL_PATH):
        assert object_id(f"{candidate}:{pinned_path}") == object_id(f"{BASE}:{pinned_path}")
    names = git("diff", "--name-only", "--no-renames", "-z", BASE, candidate).decode("utf-8")
    assert names.split("\0")[:-1] == list(scope["files"])
    for name, expected in scope["files"].items():
        blob = f"{candidate}:{name}"
        assert object_id(blob) == expected["blob"], name
        assert hashlib.sha256(git("show", blob)).hexdigest() == expected["sha256"], name
    git("-c", "advice.detachedHead=false", "checkout", "--detach", candidate)
    assert not git("status", "--porcelain", "--untracked-files=all")
    return {"source": candidate, "tree": scope["tree"], "changedFiles": len(scope["files"])}


if __name__ == "__main__":
    assert len(sys.argv) == 2
    print(json.dumps(admit(Path(sys.argv[1]).resolve(strict=True))))
