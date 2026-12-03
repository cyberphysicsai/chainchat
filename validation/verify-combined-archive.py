"""Apply the fork's installer archive checks without building or publishing installers."""

import hashlib
import json
from pathlib import Path
import sys
import tempfile


def sha256(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def main():
    source_tree = Path(sys.argv[1]).resolve(strict=True)
    output = Path(sys.argv[2]).resolve(strict=True)
    sys.path.insert(0, str(source_tree / "chainchat-installer"))
    from build import OFFICIAL
    from fork_runtime import stage_fork_archive

    source = json.loads((Path(__file__).resolve().parent.parent / "native-distribution/source.json").read_text())
    candidate = output / "openclaw-2026.11.13.tgz"
    reference = output / "openclaw-official.tgz"
    if source["forkCommit"] != "2673e05884b414e26b7fa37e7466c235c3e90192":
        raise SystemExit("Qualification requires the exact audited desktop source.")
    with tempfile.TemporaryDirectory(prefix="chainchat-combined-archive-check-") as scratch:
        manifest = stage_fork_archive(Path(scratch), candidate, reference, source["forkCommit"], OFFICIAL)

    receipt = {
        "candidateSource": source["forkCommit"],
        "candidateTree": source["forkTree"],
        "publishedBaseSource": "5e770ac7461276369d7e21d907409c60f3382202",
        "upstreamSource": source["upstreamCommit"],
        "skillTree": source["skillTree"],
        "bundleSha256": source["bundleSha256"],
        "openclawVersion": source["openclaw"],
        "candidateSha256": sha256(candidate),
        "officialReferenceSha256": sha256(reference),
        "archiveManifest": manifest,
        "packagingChecksPassed": True,
        "publicReleaseAssigned": False,
    }
    encoded = json.dumps(receipt, indent=2) + "\n"
    (output / "combined-archive-receipt.json").write_text(encoded, encoding="utf-8")
    print(encoded, end="")


if __name__ == "__main__":
    main()
