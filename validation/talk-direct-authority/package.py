"""Package the authority diagnostic from the independently verified canonical fork."""

import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import sys
import tarfile
import tempfile

from package_scope import load_helper, locked_inputs, require, validated_scope


MIB = 1024 * 1024
FORK_ARCHIVE = "openclaw-2026.11.13.tgz"
PRODUCER_RECEIPT = "combined-archive-receipt.json"
BUILD = "dist/build-info.json"
UI = "dist/control-ui/"
INDEX = UI + "index.html"
POI = b"Proof of Interaction"
DEVICE = re.compile(r"(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])", re.I)


def hash_path(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def real_path(path, *, directory=False):
    require((path.is_dir() if directory else path.is_file()) and path.resolve(strict=True) == path
            and not getattr(path.lstat(), "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT,
            "Qualification path is missing, linked, or redirected.")
    return path


def relative_parts(relative):
    path = PurePosixPath(relative)
    require(relative == path.as_posix() and not path.is_absolute() and bool(path.parts),
            "Fork UI path is not canonical.")
    require(all(part not in (".", "..") and not part.endswith((".", " "))
                and not DEVICE.fullmatch(part.partition(".")[0])
                and not any(ord(char) < 32 or ord(char) == 127 or char in '\\:"<>|?*' for char in part)
                for part in path.parts), "Fork UI path is unsafe on Windows.")
    return path.parts


def write_selected(member, source, destination):
    digest = hashlib.sha256()
    tail = b""
    has_poi = False
    remaining = member.size
    with destination.open("xb") as stream:
        while remaining:
            chunk = source.read(min(MIB, remaining))
            require(chunk, "Fork UI member ended prematurely.")
            digest.update(chunk)
            stream.write(chunk)
            remaining -= len(chunk)
            if destination.suffix == ".js":
                has_poi |= POI in tail + chunk
                tail = chunk[-len(POI):] if len(chunk) >= len(POI) else (tail + chunk)[-len(POI):]
    return digest.hexdigest(), has_poi


def stage_ui(archive, checkout, receipt):
    checkout = real_path(checkout, directory=True)
    archive = real_path(archive)
    destination = checkout / "dist"
    require(not destination.exists() and not destination.is_symlink(), "The exact source checkout already contains dist.")
    expected_sha = receipt["candidateSha256"]
    require(hash_path(archive) == expected_sha, "Canonical fork digest changed before UI staging.")
    observed, spellings = {}, {}
    selected_size = 0
    poi = False
    with tempfile.TemporaryDirectory(prefix=".talk-ui-", dir=checkout) as temporary:
        stage = real_path(Path(temporary), directory=True)
        require(stage.parent == checkout and stage.name.startswith(".talk-ui-"), "Unexpected owned staging path.")
        with tarfile.open(archive, "r|gz") as tar:
            for member in tar:
                relative = member.name.removeprefix("package/")
                if relative != BUILD and not relative.startswith(UI):
                    continue
                require(member.name == "package/" + relative and member.isfile() and not member.issparse()
                        and 0 <= member.size <= 16 * MIB, "Fork UI member is not an allowed regular file.")
                parts = relative_parts(relative)
                key = "/".join(parts).casefold()
                require(key not in observed and len(observed) < 4096, "Duplicate or oversized UI inventory.")
                selected_size += member.size
                require(selected_size <= 128 * MIB, "Fork UI inventory exceeds its byte budget.")
                here = stage
                for position, part in enumerate(parts):
                    folded = "/".join(parts[:position + 1]).casefold()
                    spelled = "/".join(parts[:position + 1])
                    require(spellings.setdefault(folded, spelled) == spelled, "Windows UI path spelling collision.")
                    here = here / part
                    if position < len(parts) - 1:
                        here.mkdir(exist_ok=True)
                        real_path(here, directory=True)
                require(here.is_relative_to(stage) and not here.exists() and not here.is_symlink(),
                        "Fork UI member destination is already occupied.")
                with tar.extractfile(member) as source:
                    digest, seen = write_selected(member, source, here)
                observed[key] = digest
                poi |= seen
        expected_files = receipt["archiveManifest"]["files"]
        require(observed.get(BUILD) == expected_files[BUILD] and observed.get(INDEX) == expected_files[INDEX]
                and poi and len(observed) > 2, "Canonical UI, build info or Proof of Interaction bytes are missing.")
        build_info = json.loads(real_path(stage / BUILD).read_bytes())
        require(build_info["commit"] == receipt["candidateSource"]
                and build_info["version"] == receipt["openclawVersion"], "Staged build info identity differs.")
        require(hash_path(archive) == expected_sha, "Canonical fork digest changed during UI staging.")
        staged_dist = real_path(stage / "dist", directory=True)
        require(staged_dist.parent == stage and destination.parent == checkout
                and not destination.exists() and not destination.is_symlink(), "Unexpected UI publication path.")
        staged_dist.rename(destination)
    return {"stagedCanonicalControlUi": True, "fileCount": len(observed) - 1,
            "selectedBytes": selected_size, "canonicalArchiveSha256": expected_sha}


def verified_archive(checkout, directory, scope):
    for name in (FORK_ARCHIVE, "openclaw-official.tgz"):
        real_path(directory / name)
    verifier = load_helper("verify-combined-archive.py", "verify_authority_combined_archive")
    return {**verifier.verify_archive(checkout, directory, scope), "lockedInputsSha256": locked_inputs(checkout, scope)}


def compare_producer(checkout, directory, scope):
    report = real_path(directory / PRODUCER_RECEIPT)
    require(0 < report.stat().st_size <= 64 * 1024, "Canonical fork receipt is oversized.")
    received = json.loads(report.read_bytes())
    require(received == verified_archive(checkout, directory, scope), "Canonical producer receipt differs from replay.")
    return received


def write_report(destination, receipt):
    payload = (json.dumps(receipt, indent=2) + "\n").encode("utf-8")
    with destination.open("xb") as handle:
        handle.write(payload)


def main():
    require(len(sys.argv) in (4, 5), "Expected package mode, checkout and archive directory.")
    scope = validated_scope()
    mode, checkout_arg, archive_arg, *installer_arg = sys.argv[1:]
    checkout = Path(checkout_arg).resolve(strict=True)
    archives = Path(archive_arg).resolve(strict=True)
    if mode == "verify-linux" and not installer_arg:
        receipt = verified_archive(checkout, archives, scope)
        write_report(archives / PRODUCER_RECEIPT, receipt)
        print(json.dumps(receipt))
    elif mode == "restore-windows" and not installer_arg:
        receipt = compare_producer(checkout, archives, scope)
        print(json.dumps(stage_ui(archives / FORK_ARCHIVE, checkout, receipt)))
    elif mode == "verify-windows" and len(installer_arg) == 1:
        report = real_path(archives / PRODUCER_RECEIPT)
        producer = json.loads(report.read_bytes())
        root = Path(installer_arg[0]).resolve(strict=True)
        verifier = load_helper("verify-windows-artifact.py", "verify_authority_windows_artifact")
        _, manifest, receipt = verifier.read_artifact(root, scope)
        require(manifest["forkRuntime"] == producer["archiveManifest"], "Windows installer embedded a different fork.")
        require(producer["candidateSource"] == scope["candidate"]
                and producer["candidateTree"] == scope["tree"]
                and producer["lockedInputsSha256"] == locked_inputs(checkout, scope), "Wrong Windows packaging provenance.")
        write_report(root / "windows-qualification-receipt.json", receipt)
        print(json.dumps(receipt))
    else:
        raise SystemExit("Unsupported authority packaging mode.")


if __name__ == "__main__":
    main()
