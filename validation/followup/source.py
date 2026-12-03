"""Reconstruct and verify the two pinned renderer deltas."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys


HERE = Path(__file__).resolve().parent
BASE = "61e1e2f259fd7c00ff0bb1c0f7040308303f6b52"
RENDERER = "1786089a9342a54e95a0a313693e9cc37d254312"
FOLLOWUP = "2dfbcf23b38307041798cffba634f629fd7076c0"


def file_digest(name):
    return hashlib.sha256((HERE / name).read_bytes()).hexdigest()


def verify_source(checkout, should_import):
    prior = json.loads((HERE / "prior-source-scope.json").read_bytes())
    followup = json.loads((HERE / "source-scope.json").read_bytes())
    assert (prior["baseCommit"], prior["candidateCommit"], followup["base"], followup["candidate"]) == (
        BASE, RENDERER, RENDERER, FOLLOWUP,
    )
    assert len(prior["files"]) == 24 and len(followup["files"]) == 16
    assert followup["baseTree"] == prior["candidateTree"]
    assert followup["skillTree"] == prior["skillTree"]
    assert followup["lockSha256"] == prior["lockSha256"]
    assert file_digest("renderer.patch") == prior["deltaSha256"]
    assert file_digest("renderer-followup.patch") == followup["patchSha256"]

    def git(*args):
        return subprocess.check_output(["git", "--no-optional-locks", "-C", str(checkout), *args])

    def ref(revision):
        return git("rev-parse", "--verify", revision).decode("ascii").strip()

    def import_bundle(name, digest, before, after):
        bundle = HERE / name
        assert bundle.resolve(strict=True) == bundle
        assert file_digest(name) == digest
        assert ref("HEAD") == before
        assert git("bundle", "list-heads", str(bundle)).decode("ascii").strip() == after + " HEAD"
        git("bundle", "verify", str(bundle))
        git("-c", "protocol.file.allow=always", "-c", "fetch.writeCommitGraph=false",
            "fetch", "--no-tags", "--no-write-fetch-head", str(bundle), "HEAD")
        git("-c", "advice.detachedHead=false", "checkout", "--detach", after)

    assert not git("status", "--porcelain", "--untracked-files=all")
    if should_import:
        assert ref("HEAD^{tree}") == prior["baseTree"]
        import_bundle("renderer-1786089.bundle", prior["candidateBundleSha256"], BASE, RENDERER)
        assert ref("HEAD^{tree}") == prior["candidateTree"]
        import_bundle("renderer-2dfbcf23.bundle", followup["bundleSha256"], RENDERER, FOLLOWUP)

    assert ref("HEAD") == FOLLOWUP
    assert ref(f"{BASE}^{{tree}}") == prior["baseTree"]
    assert ref(f"{RENDERER}^") == BASE
    assert ref(f"{RENDERER}^{{tree}}") == followup["baseTree"]
    assert ref("HEAD^") == followup["parent"]
    assert ref("HEAD~2") == RENDERER
    assert ref("HEAD^{tree}") == followup["tree"]
    assert ref("HEAD:pnpm-lock.yaml") == prior["lockBlob"]
    assert hashlib.sha256(git("show", "HEAD:pnpm-lock.yaml")).hexdigest() == followup["lockSha256"]
    assert ref("HEAD:extensions/chainchat/skill/proof-of-interaction") == followup["skillTree"]
    assert not git("status", "--porcelain", "--untracked-files=all")

    for base, candidate, files in ((BASE, RENDERER, prior["files"]), (RENDERER, FOLLOWUP, followup["files"])):
        names = git("diff", "--name-only", "--no-renames", "-z", base, candidate).decode("utf-8")
        assert names.split("\0")[:-1] == list(files)
        for name, expected in files.items():
            assert ref(f"{candidate}:{name}") == expected["blob"], name
            assert hashlib.sha256(git("show", f"{candidate}:{name}")).hexdigest() == expected["sha256"], name
    return {"source": FOLLOWUP, "tree": followup["tree"], "base": RENDERER,
            "lockSha256": followup["lockSha256"], "deltaSha256": followup["patchSha256"]}


if __name__ == "__main__":
    assert len(sys.argv) == 3 and sys.argv[1] in {"--import", "--verify"}
    print(json.dumps(verify_source(Path(sys.argv[2]).resolve(strict=True), sys.argv[1] == "--import")))
