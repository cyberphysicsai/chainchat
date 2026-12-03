"""Check the Windows-only installer artifact and emit its qualification identity."""

import hashlib
import json
from pathlib import Path
import re
import sys


SCOPE = Path(__file__).resolve().parent.parent / "talk-steering-observation" / "scope.json"
SKILL = "b74f5d5318e96e0b31efc678ef14753a0787d71b"
VERSION = "2.0.3"
RUNTIME = "2026.11.13"
INSTALLER = f"CypherTempre-ChainChat-Setup-{VERSION}-windows-x64.exe"


def sha256(path):
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def plain_file(path):
    assert path.resolve(strict=True) == path and path.is_file()
    return path


def read_artifact(directory, scope=None):
    if scope is None:
        scope = json.loads(SCOPE.read_bytes())
    source, tree = scope["candidate"], scope["tree"]
    manifest_path = plain_file(directory / "installers-manifest.json")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert manifest["version"] == VERSION and manifest["openclaw"] == RUNTIME and manifest["source"] == source
    assert manifest["canonicalSkillTree"] == SKILL and manifest["unsigned"] is True
    assert manifest["installers"] == [INSTALLER]
    assert manifest["forkRuntime"]["source"] == source
    assert manifest["forkRuntime"]["resolved"] == "file:openclaw-fork.tgz"
    installer = plain_file(directory / INSTALLER)
    digest = sha256(installer)
    expected = f"{digest}  {INSTALLER}"
    for checklist in (directory / "SHA256SUMS", directory / (INSTALLER + ".sha256")):
        assert plain_file(checklist).read_text(encoding="ascii").strip() == expected
    assert re.fullmatch(r"[a-f0-9]{64}", manifest["payloadSha256"])
    return installer, manifest, {"qualificationArtifact": True, "source": source, "tree": tree,
                                 "openclaw": RUNTIME, "installer": INSTALLER, "installerSha256": digest,
                                 "manifestSha256": sha256(manifest_path)}


def main():
    directory = Path(sys.argv[1]).resolve(strict=True)
    _, _, receipt = read_artifact(directory)
    encoded = json.dumps(receipt, indent=2) + "\n"
    (directory / "windows-qualification-receipt.json").write_text(encoded, encoding="utf-8")
    print(encoded, end="", flush=True)


if __name__ == "__main__":
    main()
