"""Apply the fork's installer archive checks without building or publishing installers."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile


def sha256(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def verify_archive(source_tree, output, source):
    sys.path.insert(0, str(source_tree / "chainchat-installer"))
    from build import OFFICIAL
    from fork_runtime import stage_fork_archive

    distribution = Path(__file__).resolve().parents[2]
    version = json.loads((distribution / "native-distribution/source.json").read_bytes())
    candidate = output / "openclaw-2026.11.13.tgz"
    reference = output / "openclaw-official.tgz"
    checked_out = subprocess.check_output(
        ["git", "-C", str(source_tree), "rev-parse", "HEAD", "HEAD^{tree}"], text=True
    ).splitlines()
    if checked_out != [source["candidate"], source["tree"]]:
        raise SystemExit("Qualification requires the exact audited desktop source.")
    with tempfile.TemporaryDirectory(prefix="chainchat-combined-archive-check-") as scratch:
        manifest = stage_fork_archive(Path(scratch), candidate, reference, source["candidate"], OFFICIAL)

    return {
        "candidateSource": source["candidate"],
        "candidateTree": source["tree"],
        "publishedBaseSource": "5e770ac7461276369d7e21d907409c60f3382202",
        "upstreamSource": version["upstreamCommit"],
        "skillTree": version["skillTree"],
        "bundleSha256": source["bundleSha256"],
        "openclawVersion": version["openclaw"],
        "candidateSha256": sha256(candidate),
        "officialReferenceSha256": sha256(reference),
        "archiveManifest": manifest,
        "packagingChecksPassed": True,
        "publicReleaseAssigned": False,
    }


def main():
    source_tree = Path(sys.argv[1]).resolve(strict=True)
    output = Path(sys.argv[2]).resolve(strict=True)
    source = json.loads((Path(__file__).resolve().parent.parent / "talk-steering-observation" / "scope.json").read_bytes())
    receipt = verify_archive(source_tree, output, source)
    encoded = json.dumps(receipt, indent=2) + "\n"
    (output / "combined-archive-receipt.json").write_text(encoded, encoding="utf-8")
    print(encoded, end="")


if __name__ == "__main__":
    main()
