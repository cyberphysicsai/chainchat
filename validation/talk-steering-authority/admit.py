"""Admit only the individually reviewed failure-only diagnostic overlay."""

import hashlib
import importlib.util
import json
from pathlib import Path
import re
import subprocess
import sys


HERE = Path(__file__).resolve().parent
BASE = "e73e8da283ad47853f36f24d0a83f43156b56fef"
BASE_TREE = "20a1d5a7211ae928fc46b63fc19ac5c8233b985e"
APPROVED_FILES = (
    "src/gateway/talk/client-agent-consult.ts",
    "src/infra/native-talk-steering-diagnostics.ts",
    "src/talk/agent-run-control.ts",
)
LOCKS = (
    "pnpm-lock.yaml",
    "package.json",
    "chainchat-installer/package-lock.json",
    "chainchat-installer/runtime-pins.json",
    "extensions/chainchat/skill/provenance.json",
)
SKILL_PATH = "extensions/chainchat/skill/proof-of-interaction"


def require(condition, error):
    if not condition:
        raise SystemExit(error)


def load_helper(filename, name):
    path = HERE.parent / "advisor-durable" / filename
    spec = importlib.util.spec_from_file_location(name, path)
    require(spec is not None and spec.loader is not None, "Qualification helper is unavailable.")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def validated_scope():
    scope = json.loads((HERE / "scope.json").read_bytes())
    require(type(scope) is dict and set(scope) == {"enabled", "base", "baseTree", "candidate", "tree", "bundleSha256", "files"},
            "Wrong authority scope structure.")
    require(scope["enabled"] is True and bool(APPROVED_FILES), "Authority candidate is inactive pending review.")
    require(scope["base"] == BASE and scope["baseTree"] == BASE_TREE, "Wrong authority base and tree.")
    for key, width in (("candidate", 40), ("tree", 40), ("bundleSha256", 64)):
        value = scope[key]
        require(type(value) is str and bool(re.fullmatch(fr"[0-9a-f]{{{width}}}", value)),
                "Authority candidate has missing or malformed pins.")
    require(scope["candidate"] != BASE and scope["tree"] != BASE_TREE, "Authority overlay must have a distinct identity.")
    files = scope["files"]
    require(type(files) is dict and tuple(files) == APPROVED_FILES, "Authority overlay path allowlist differs.")
    for path, pin in files.items():
        require(path.startswith("src/") and re.fullmatch(r"[A-Za-z0-9._/-]+", path) and ".." not in path.split("/"),
                "Unexpected authority overlay path.")
        require(type(pin) is dict and set(pin) == {"blob", "sha256"} and all(
            type(pin[key]) is str and bool(re.fullmatch(fr"[0-9a-f]{{{width}}}", pin[key]))
            for key, width in (("blob", 40), ("sha256", 64))), "Authority overlay file pin is malformed.")
    bundle = HERE / "candidate.bundle"
    require(bundle.is_file() and not bundle.is_symlink() and bundle.resolve(strict=True) == bundle
            and 0 < bundle.stat().st_size <= 4 * 1024 * 1024, "Authority candidate bundle is missing or oversized.")
    with bundle.open("rb") as handle:
        require(hashlib.file_digest(handle, "sha256").hexdigest() == scope["bundleSha256"],
                "Authority candidate bundle checksum differs.")
    return scope


def git(checkout, *args):
    return subprocess.check_output(["git", "--no-optional-locks", "-C", str(checkout), *args])


def locked_inputs(checkout, scope):
    head = git(checkout, "rev-parse", "HEAD", "HEAD^{tree}").decode("ascii").splitlines()
    require(head == [scope["candidate"], scope["tree"]], "Wrong authority checkout.")
    parents = git(checkout, "show", "-s", "--format=%P", scope["candidate"]).decode("ascii").split()
    require(parents == [BASE], "Authority candidate must have exactly one pinned parent.")
    for path in (*LOCKS, SKILL_PATH):
        old = git(checkout, "rev-parse", f"{BASE}:{path}")
        new = git(checkout, "rev-parse", f"{scope['candidate']}:{path}")
        require(old == new, "Authority overlay changed a locked dependency, manifest, or skill input.")
    return {
        path: hashlib.sha256(git(checkout, "show", f"{scope['candidate']}:{path}")).hexdigest()
        for path in LOCKS
    }


def main():
    require(len(sys.argv) == 2, "Expected an authority validation mode or checkout.")
    scope = validated_scope()
    if sys.argv[1] == "--check-scope":
        return
    checkout = Path(sys.argv[1]).resolve(strict=True)
    reviewed = load_helper("source.py", "admit_reviewed_authority_overlay")
    receipt = reviewed.admit(checkout, HERE, BASE, BASE_TREE)
    pins = locked_inputs(checkout, scope)
    print(json.dumps({**receipt, "unchangedLockedInputs": len(pins), "observationOnly": True, "releaseCandidate": False}))


if __name__ == "__main__":
    main()
