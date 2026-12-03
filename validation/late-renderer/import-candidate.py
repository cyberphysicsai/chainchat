"""Import the exact renderer delta into a disposable, verified base checkout."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys


draft = Path(__file__).resolve().parent
pin = json.loads((draft / "source-scope.json").read_bytes())
checkout = Path(sys.argv[1]).resolve(strict=True)
assert len(sys.argv) == 2
bundle = draft / "renderer-1786089.bundle"
assert bundle.resolve(strict=True) == bundle
with bundle.open("rb") as stream:
    assert hashlib.file_digest(stream, "sha256").hexdigest() == pin["candidateBundleSha256"]


def git(*command):
    return subprocess.check_output(["git", "--no-optional-locks", "-C", str(checkout), *command], text=True).strip()


assert git("rev-parse", "HEAD") == pin["baseCommit"]
assert git("rev-parse", "HEAD^{tree}") == pin["baseTree"]
assert not git("status", "--porcelain", "--untracked-files=all")
assert git("bundle", "list-heads", str(bundle)) == f"{pin['candidateCommit']} HEAD"
git("bundle", "verify", str(bundle))
git("-c", "protocol.file.allow=always", "-c", "fetch.writeCommitGraph=false",
    "fetch", "--no-tags", "--no-write-fetch-head", str(bundle), "HEAD")
git("-c", "advice.detachedHead=false", "checkout", "--detach", pin["candidateCommit"])
assert git("rev-parse", "HEAD^{tree}") == pin["candidateTree"]
assert git("rev-parse", "HEAD^") == pin["baseCommit"]
assert not git("status", "--porcelain", "--untracked-files=all")
print(json.dumps({"candidate": pin["candidateCommit"], "tree": pin["candidateTree"],
                  "base": pin["baseCommit"], "bundleSha256": pin["candidateBundleSha256"]}))
