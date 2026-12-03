"""Verify and unpack only the exact completed Windows qualification artifact."""

import json
import os
from pathlib import Path
import runpy
import shutil
import stat
import zipfile


ZIP_SHA256 = "b2e6e75791815818fef6583d89b8d3b27d672b5f839f72889b09e26b06016330"
ZIP_SIZE = 147573976
SETUP_SHA256 = "38dc68b29b743054e179c3c631cd4ef82a16664403e117365807b5927f534a60"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def extract(archive, directory, installer):
    limits = {
        installer: 256 * 1024 * 1024,
        installer + ".sha256": 1024,
        "SHA256SUMS": 1024,
        "installers-manifest.json": 32 * 1024,
        "windows-qualification-receipt.json": 8 * 1024,
    }
    with zipfile.ZipFile(archive) as bundle:
        entries = bundle.infolist()
        require(len(entries) == len(limits) and {entry.filename for entry in entries} == limits.keys(),
                "Qualification ZIP contains unexpected or duplicate members")
        for entry in entries:
            file_kind = stat.S_IFMT(entry.external_attr >> 16)
            require(file_kind in (0, stat.S_IFREG) and not entry.flag_bits & 1
                    and 0 < entry.file_size <= limits[entry.filename], "Invalid qualification ZIP entry")
            with bundle.open(entry) as source, (directory / entry.filename).open("xb") as target:
                shutil.copyfileobj(source, target, length=1024 * 1024)


def main():
    require(os.environ.get("GITHUB_ACTIONS") == "true"
            and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
            and os.environ.get("RUNNER_OS") == "Windows", "Use a fresh hosted Windows qualification runner")
    owner = runpy.run_path(str(Path(__file__).resolve().with_name("verify-windows-artifact.py")))
    runner_temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    archive = owner["plain_file"](runner_temp / "cc-claude-823e60fc.zip")
    require(archive.stat().st_size == ZIP_SIZE and owner["sha256"](archive) == ZIP_SHA256,
            "Qualification ZIP differs from the completed build")

    directory = runner_temp / "cc-claude-823e60fc-assets"
    directory.mkdir()
    require(directory.resolve(strict=True) == directory, "Qualification output directory is redirected")
    extract(archive, directory, owner["INSTALLER"])
    _, _, computed = owner["read_artifact"](directory)
    receipt = owner["plain_file"](directory / "windows-qualification-receipt.json")
    require(json.loads(receipt.read_bytes()) == computed
            and computed["installerSha256"] == SETUP_SHA256, "Setup bytes or original build receipt differ")
    print(json.dumps({**computed, "artifactId": 15746470745, "artifactZipSha256": ZIP_SHA256}), flush=True)


if __name__ == "__main__":
    main()
