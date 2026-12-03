"""Import the reviewed desktop qualification deltas over their exact bases."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys


HERE = Path(__file__).resolve().parent
BASE = "c8fb7d547db1af6a2669e4ff816e52f1915c64d6"
BASE_TREE = "288a28ae4aac5d093adfe2c16b6ad4350f6774e2"
SKILL_PATH = "extensions/chainchat/skill/proof-of-interaction"


def admit(checkout, directory=HERE, base=BASE, base_tree=BASE_TREE):
    scope = json.loads((directory / "scope.json").read_bytes())
    bundle = directory / "candidate.bundle"
    assert bundle.resolve(strict=True) == bundle
    assert hashlib.sha256(bundle.read_bytes()).hexdigest() == scope["bundleSha256"]

    def git(*args):
        return subprocess.check_output(["git", "--no-optional-locks", "-C", str(checkout), *args])

    def object_id(revision):
        return git("rev-parse", "--verify", revision).decode("ascii").strip()

    assert not git("status", "--porcelain", "--untracked-files=all")
    assert scope["base"] == object_id("HEAD") == base
    assert object_id("HEAD^{tree}") == base_tree
    candidate = scope["candidate"]
    assert git("bundle", "list-heads", str(bundle)).decode("ascii").strip() == candidate + " HEAD"
    git("bundle", "verify", str(bundle))
    git("-c", "protocol.file.allow=always", "fetch", "--no-tags", "--no-write-fetch-head", str(bundle), "HEAD")
    assert object_id(candidate + "^") == base
    assert object_id(candidate + "^{tree}") == scope["tree"]
    for pinned_path in ("pnpm-lock.yaml", SKILL_PATH):
        assert object_id(f"{candidate}:{pinned_path}") == object_id(f"{base}:{pinned_path}")
    names = git("diff", "--name-only", "--no-renames", "-z", base, candidate).decode("utf-8")
    assert names.split("\0")[:-1] == list(scope["files"])
    for name, expected in scope["files"].items():
        blob = f"{candidate}:{name}"
        assert object_id(blob) == expected["blob"], name
        assert hashlib.sha256(git("show", blob)).hexdigest() == expected["sha256"], name
    git("-c", "advice.detachedHead=false", "checkout", "--detach", candidate)
    assert not git("status", "--porcelain", "--untracked-files=all")
    return {"source": candidate, "tree": scope["tree"], "changedFiles": len(scope["files"])}


if __name__ == "__main__":
    stages = ["--poi-thread", "--managed-titles", "--talk-model-selection"]
    assert len(sys.argv) >= 2 and sys.argv[2:] == stages[: len(sys.argv) - 2]
    checkout = Path(sys.argv[1]).resolve(strict=True)
    advisor = admit(checkout)
    print(json.dumps(advisor))
    if "--poi-thread" in sys.argv[2:]:
        poi_thread = admit(checkout, HERE.parent / "poi-thread", advisor["source"], advisor["tree"])
        print(json.dumps(poi_thread))
    if "--managed-titles" in sys.argv[2:]:
        managed_titles = admit(checkout, HERE.parent / "managed-titles", poi_thread["source"], poi_thread["tree"])
        print(json.dumps(managed_titles))
    if "--talk-model-selection" in sys.argv[2:]:
        print(json.dumps(admit(checkout, HERE.parent / "talk-model-selection", managed_titles["source"], managed_titles["tree"])))
