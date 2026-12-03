"""Attest the exact packaged 61e1e2f payload and optionally make a fixture-only successor."""
import argparse
from contextlib import contextmanager
from copy import copy
import hashlib
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
import subprocess
import sys
import tempfile
from zipfile import ZipFile

SOURCE = "61e1e2f259fd7c00ff0bb1c0f7040308303f6b52"
TREE = "eb88ed6cd78607277bae204bda1f17c9b099c072"
CURRENT = "2.0.3"
SUCCESSOR = "2.0.4"
COMBINED_FORK = "152e9fcfdc3cd5b2ebacfb3a850cec9f5a103fa10b0cc89d97df8a06b2a145b5"
DESKTOP_FORK = "ddead32d667fb6786cba5e90f7355dcfd0749444927e95c0f77416a5e8159077"
PAYLOAD = "20e954978a7aa32a86f6ae7757c927c6927af90cdcb286a0b8274266b91f431c"
SETUP = "2ef40a28826af5c507ad41566bc9ca8a1241be1641b50888cfb654651315fa35"
MANIFEST = "897f25269ecc218ca96d61659971544b1b1a4b9262b4e4dd1b6cbab21000e130"
INSTALLERS = "83fbe28bc6fef7cfc9ff9cdf715b519a0f6662cab3bcb12856df73dcce3fcc6e"
SKILL_TREE = "b74f5d5318e96e0b31efc678ef14753a0787d71b"
SKILL_COMMIT = "7fb41d7087aacc23e390441458e680d63c27d15a"
WEB_ENTRY = "80462d908c08e5e813e8e322123bdd204fe02770f04cd60ce68a4ba175ec1540"
UPDATES_ASSET = "control-ui/assets/updates-page-iVAcH_ZM.js"
UPDATES_HASH = "2fc5cc49c8c94916c40ed52238a8ab98b110b000f895a2c6346c89e0c3e6c16d"
NODE = "f5109dc868ec38703ad8f305e0aceece717cb60d4889873f434017af4e96cccb"
PYTHON = "d4e19e9a33268fb0ce575a24ab2d4b85972524f1933df008a6befc14dce19fbd"
PYTHON_ARCHIVE_NAME = "python-3.15.2-embed-amd64.zip"
PYTHON_ARCHIVE_URL = "https://www.python.org/ftp/python/3.15.2/" + PYTHON_ARCHIVE_NAME
PYTHON_ARCHIVE_SHA256 = "d012f3aa29cf07436dae8aea1fec0fd195c2612a0b059b1f915ae0afb9ad1f62"
DECLARATION = "release-manifest.json"
ZIP_METADATA = {"package.json", "package-lock.json", DECLARATION}
SETUP_TEMPLATE = "CypherTempre-ChainChat-Setup-{}-windows-x64.exe"
MAC = f"CypherTempre-ChainChat-Setup-{CURRENT}-macos.zip"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def digest(stream):
    return hashlib.file_digest(stream, "sha256").hexdigest()


def encoded(value):
    return (json.dumps(value, indent=2) + "\n").encode("utf-8")


@contextmanager
def canonical_assets(location):
    if location.is_dir():
        directory = location

        class Assets:
            def open(self, name):
                filename = directory / name
                if (not filename.is_file() or filename.is_symlink() or
                        filename.resolve(strict=True) != filename):
                    raise ValueError("Canonical installer input was redirected.")
                return filename.open("rb")

        yield Assets()
    else:
        with ZipFile(location) as assets:
            assert len(assets.namelist()) == len(set(assets.namelist())), "Duplicate installer asset"
            yield assets


def checksum(assets, name):
    with assets.open(name + ".sha256") as src:
        raw = src.read(512)
    expected, listed_name = raw.decode("ascii").strip().split()
    assert listed_name == name and len(expected) == 64, "Invalid installer checksum"
    return expected


def safe_member(info):
    key = PurePosixPath(info.filename)
    mode = info.external_attr >> 16
    return (not info.is_dir() and key.parts and not key.is_absolute() and
            key.as_posix() == info.filename and not {"..", "."}.intersection(key.parts) and
            not any("\\" in part or ":" in part or "\x00" in part for part in key.parts) and
            stat.S_IFMT(mode) in {0, stat.S_IFREG})


def validate_contents(payload, declaration):
    info = payload.infolist()
    inventory = declaration["files"]
    assert len(info) == len({entry.filename for entry in info})
    assert all(safe_member(entry) for entry in info)
    assert {entry.filename for entry in info} == set(inventory) | {DECLARATION}
    for entry in info:
        if entry.filename in inventory:
            with payload.open(entry) as stream:
                assert digest(stream) == inventory[entry.filename], f"Payload digest mismatch: {entry.filename}"
    return len(info)


@contextmanager
def canonical_payload(location):
    with canonical_assets(location) as assets:
        win = SETUP_TEMPLATE.format(CURRENT)
        with assets.open("installers-manifest.json") as src:
            manifest_bytes = src.read(64 * 1024)
        assert sha(manifest_bytes) == INSTALLERS
        official = json.loads(manifest_bytes)
        assert official["version"] == CURRENT and official["source"] == SOURCE and official["payloadSha256"] == PAYLOAD
        assert win in official["installers"] and MAC in official["installers"]
        assert checksum(assets, win) == SETUP
        with assets.open(win) as wrapper:
            assert digest(wrapper) == SETUP
        with assets.open(MAC) as wrapper:
            assert digest(wrapper) == checksum(assets, MAC)
        with assets.open(MAC) as wrapper, ZipFile(wrapper) as mac, mac.open("chainchat-setup.zip") as embedded:
            assert digest(embedded) == PAYLOAD
            embedded.seek(0)
            with ZipFile(embedded) as payload:
                manifest_bytes = payload.read(DECLARATION)
                assert sha(manifest_bytes) == MANIFEST
                manifest = json.loads(manifest_bytes)
                assert manifest["version"] == CURRENT and manifest["source"] == SOURCE
                assert manifest["forkRuntime"] == official["forkRuntime"]
                assert manifest["forkRuntime"]["source"] == SOURCE
                assert manifest["updateProtocol"] == "chainchat-stage-v1"
                assert manifest["canonicalSkillTree"] == SKILL_TREE
                assert manifest["files"]["openclaw-fork.tgz"] == DESKTOP_FORK
                assert manifest["files"]["control-ui/index.html"] == WEB_ENTRY
                assert manifest["files"][UPDATES_ASSET] == UPDATES_HASH
                assert json.loads(payload.read("chainchat/skill/provenance.json"))["commit"] == SKILL_COMMIT
                total = validate_contents(payload, manifest)
                portable_python = json.loads(payload.read("runtime-pins.json"))["win32-x64"]["python"]
                assert portable_python["url"] == PYTHON_ARCHIVE_URL
                assert portable_python["sha256"] == PYTHON_ARCHIVE_SHA256
                yield payload, manifest, official, total


def updated_members(payload, manifest):
    package = json.loads(payload.read("package.json"))
    lock = json.loads(payload.read("package-lock.json"))
    assert package == {**lock["packages"][""], "private": True}
    assert package["version"] == lock["version"] == lock["packages"][""]["version"] == CURRENT
    package["version"] = lock["version"] = lock["packages"][""]["version"] = SUCCESSOR
    replacements = {"package.json": encoded(package), "package-lock.json": encoded(lock)}
    successor = {**manifest, "version": SUCCESSOR, "files": {**manifest["files"]}}
    for filename, data in replacements.items():
        successor["files"][filename] = sha(data)
    assert {name for name, old in manifest["files"].items()
            if old != successor["files"][name]} == ZIP_METADATA - {DECLARATION}
    return {**replacements, DECLARATION: encoded(successor)}, successor


def write_successor(payload, out, replacements, expected):
    with ZipFile(out, "x") as archive:
        for original in payload.infolist():
            entry = copy(original)
            if entry.filename in replacements:
                archive.writestr(entry, replacements[entry.filename])
            else:
                with payload.open(original) as source, archive.open(entry, "w") as destination:
                    shutil.copyfileobj(source, destination, length=1024 * 1024)
    with ZipFile(out) as reread:
        assert json.loads(reread.read(DECLARATION)) == expected
        validate_contents(reread, expected)


def stock_builder(source):
    def git(*args):
        return subprocess.check_output(
            ["git", "--no-optional-locks", "-C", str(source), *args], text=True,
        ).strip()

    assert git("rev-parse", "HEAD") == SOURCE and git("rev-parse", "HEAD^{tree}") == TREE
    subprocess.run(["git", "--no-optional-locks", "-C", str(source), "diff", "--quiet",
                    "HEAD", "--", "chainchat-installer"], check=True)
    installer = source / "chainchat-installer"
    sys.path.insert(0, str(installer))
    spec = importlib.util.spec_from_file_location("qualification_stock_builder", installer / "build.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def prepare_fixture_successor(payload, manifest, source, output):
    assert os.name == "nt" and os.environ.get("GITHUB_ACTIONS") == "true"
    temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    assert output.name.startswith("cc-l135-") and output.parent == output.parent.resolve(strict=True)
    assert output.parent == temp or (output.parent.parent == temp and output.parent.name.startswith("cc-l135-"))
    assert not output.exists()
    builder = stock_builder(source)
    pins = json.loads(payload.read("runtime-pins.json"))
    replacements, successor = updated_members(payload, manifest)
    output.mkdir()
    with tempfile.TemporaryDirectory(prefix="cc-l135-pack-", dir=temp) as temporary:
        stage = Path(temporary)
        bundle = stage / "payload.zip"
        write_successor(payload, bundle, replacements, successor)
        with bundle.open("rb") as stream:
            bundle_sha = digest(stream)
        name = SETUP_TEMPLATE.format(SUCCESSOR)
        executable = output / name
        builder.windows(executable, bundle, bundle_sha, pins, stage)
    with executable.open("rb") as stream:
        installer_sha = digest(stream)
    one_checksum = f"{installer_sha}  {name}\n"
    (output / (name + ".sha256")).write_bytes(one_checksum.encode("ascii"))
    (output / "SHA256SUMS").write_bytes(one_checksum.encode("ascii"))
    (output / "installers-manifest.json").write_bytes(encoded({
        **{key: val for key, val in successor.items() if key != "files"},
        "payloadSha256": bundle_sha, "unsigned": True, "installers": [name],
    }))
    return {"successorSetupSha256": installer_sha, "successorPayloadSha256": bundle_sha,
            "successorInstalledManifestSha256": sha(replacements[DECLARATION])}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("canonical_assets", type=Path)
    parser.add_argument("--combined-fork", type=Path, help="Optionally verify the original, pre-stamp fork artifact.")
    parser.add_argument("--source-root", type=Path)
    parser.add_argument("--prepare-successor", type=Path, metavar="FRESH_HOSTED_TEMP_DIRECTORY")
    args = parser.parse_args()
    if bool(args.source_root) != bool(args.prepare_successor):
        parser.error("Supply --source-root alongside --prepare-successor to package a fixture successor.")
    if args.combined_fork:
        with args.combined_fork.open("rb") as original:
            assert digest(original) == COMBINED_FORK, "Combined fork artifact differs from its attested source."
    with canonical_payload(args.canonical_assets.resolve(strict=True)) as (payload, manifest, _, total):
        _, successor = updated_members(payload, manifest)
        receipt = {"source": SOURCE, "tree": TREE, "previousVersion": CURRENT, "syntheticSuccessorVersion": SUCCESSOR,
                   "baseSetupSha256": SETUP, "basePayloadSha256": PAYLOAD, "baseReleaseManifestSha256": MANIFEST,
                   "combinedForkSha256": COMBINED_FORK, "combinedForkBytesChecked": bool(args.combined_fork),
                   "stampedDesktopForkSha256": DESKTOP_FORK,
                   "updatesAsset": UPDATES_ASSET, "updatesAssetSha256": UPDATES_HASH,
                   "canonicalSkillTree": SKILL_TREE, "skillCommit": SKILL_COMMIT, "payloadMembersChecked": total,
                   "successorChangedMembers": sorted(ZIP_METADATA),
                   "successorInstalledManifestSha256": sha(encoded(successor)), "artifactWritten": False}
        if args.prepare_successor:
            receipt.update(prepare_fixture_successor(payload, manifest, args.source_root.resolve(strict=True),
                                                     args.prepare_successor.absolute()))
            receipt["artifactWritten"] = True
        print(json.dumps(receipt, sort_keys=True))


if __name__ == "__main__":
    main()
