"""Admit the separately reviewed, single-commit Talk correction."""

import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys

BASE = "d2b560e2b26135dfb32f7e7182d6953b988dd2c4"
BASE_TREE = "ebd48f4c77e8d15ce4175c3148f8eaef1366be1c"
FROZEN = {
    "pnpm-lock.yaml": "e4dc56c734e9e35f440a1a63a2e6fe798fa1d2a9",
    "extensions/chainchat/skill/proof-of-interaction": "b74f5d5318e96e0b31efc678ef14753a0787d71b",
}
PRODUCT = "src/gateway/talk/client-agent-consult.ts"
REGRESSIONS = {
    "src/gateway/talk/client-gateway-control.agent-consult.test.ts",
    "src/gateway/talk/client-authority.test.ts",
}
SUPPORT = "src/gateway/talk/client-gateway-control.agent-consult.test-support.ts"
HERE = Path(__file__).resolve().parent


def demand(valid, message):
    if not valid:
        raise SystemExit(message)


def hash_id(value, digits):
    return isinstance(value, str) and bool(re.fullmatch("[0-9a-f]{" + str(digits) + "}", value))


def read_scope(directory):
    scope = json.loads((directory / "scope.json").read_bytes())
    demand(
        set(scope) == {"base", "candidate", "tree", "bundleSha256", "files"} and scope["base"] == BASE,
        "Unexpected Talk qualification scope",
    )
    names = scope["files"]
    demand(
        hash_id(scope["candidate"], 40)
        and scope["candidate"] != BASE
        and hash_id(scope["tree"], 40)
        and hash_id(scope["bundleSha256"], 64)
        and isinstance(names, dict),
        "The Talk fix remains inactive until its source, tree, reviewed files and bundle are pinned",
    )
    demand(
        PRODUCT in names
        and bool(REGRESSIONS.intersection(names))
        and set(names).issubset({PRODUCT, SUPPORT} | REGRESSIONS),
        "Only the reviewed Talk implementation and its focused regression may be qualified",
    )
    for expected in names.values():
        demand(
            isinstance(expected, dict)
            and set(expected) == {"blob", "sha256"}
            and hash_id(expected["blob"], 40)
            and hash_id(expected["sha256"], 64),
            "A reviewed file is missing its exact Git blob or SHA-256",
        )
    bundle = directory / "candidate.bundle"
    demand(bundle.is_file() and bundle.resolve(strict=True) == bundle, "Missing exact local candidate bundle")
    demand(hashlib.sha256(bundle.read_bytes()).hexdigest() == scope["bundleSha256"], "Candidate bundle digest differs")
    return scope, bundle


def admit(checkout, scope, bundle):
    def git(*args):
        return subprocess.check_output(["git", "--no-optional-locks", "-C", str(checkout), *args])

    def oid(revision):
        return git("rev-parse", "--verify", revision).decode("ascii").strip()

    demand(not git("status", "--porcelain", "--untracked-files=all"), "Source checkout is dirty")
    demand(oid("HEAD") == BASE and oid("HEAD^{tree}") == BASE_TREE, "Wrong reconstructed Talk base")
    for name, old in FROZEN.items():
        demand(oid(f"{BASE}:{name}") == old, "The baseline lockfile or skill pin differs")
    candidate = scope["candidate"]
    demand(git("bundle", "list-heads", str(bundle)).splitlines() == [f"{candidate} HEAD".encode()], "Wrong bundle head")
    git("bundle", "verify", str(bundle))
    git("-c", "protocol.file.allow=always", "fetch", "--no-tags", "--no-write-fetch-head", str(bundle), "HEAD")
    demand(
        git("rev-list", "--parents", "--max-count=1", candidate).decode("ascii").split() == [candidate, BASE],
        "The reviewed Talk change must be a direct, non-merge child of the pinned base",
    )
    demand(oid(candidate + "^{tree}") == scope["tree"], "Candidate tree differs")
    for name, old in FROZEN.items():
        demand(oid(f"{candidate}:{name}") == old, "The candidate changed the lockfile or canonical skill")
    changed = git("diff", "--name-only", "--no-renames", "-z", BASE, candidate).decode("utf-8").split("\0")[:-1]
    demand(changed == sorted(scope["files"]), "Candidate changed files outside the reviewed byte pins")
    for name, expected in scope["files"].items():
        blob = expected["blob"]
        demand(
            git("ls-tree", candidate, "--", name) == f"100644 blob {blob}\t{name}\n".encode(),
            "A reviewed file no longer names the exact regular-file blob",
        )
        raw = git("cat-file", "blob", blob)
        demand(hashlib.sha256(raw).hexdigest() == expected["sha256"], "Reviewed file byte digest differs")
    git("-c", "advice.detachedHead=false", "checkout", "--detach", candidate)
    demand(not git("status", "--porcelain", "--untracked-files=all"), "Checked-out candidate is dirty")
    print(json.dumps({"source": candidate, "tree": scope["tree"], "changedFiles": changed}))


if __name__ == "__main__":
    demand(len(sys.argv) == 2, "Usage: admit.py --check-pins | SOURCE_CHECKOUT")
    scope, bundle = read_scope(HERE)
    if sys.argv[1] != "--check-pins":
        admit(Path(sys.argv[1]).resolve(strict=True), scope, bundle)
