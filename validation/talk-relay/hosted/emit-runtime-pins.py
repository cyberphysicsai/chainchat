"""Extract exact runtime hashes from an independently verified Windows artifact."""

import argparse
import base64
import hashlib
import json
import mmap
from pathlib import Path
import re
import stat
import struct
import tarfile
from zipfile import ZipFile


SOURCE = "33c4a1428c55337d7f0c06b9eeae8c3cb51113d0"
TREE = "8e1f6060ff93f51aeab3937e194869c2836c045b"
SKILL = "b74f5d5318e96e0b31efc678ef14753a0787d71b"
VERSION = "2.0.3"
OPENCLAW = "2026.11.13"
BUILD_RUN = 47165500997
INSTALLER = f"CypherTempre-ChainChat-Setup-{VERSION}-windows-x64.exe"
MIB = 1024 * 1024
FORK = "openclaw-fork.tgz"
# Setup stamps the owner marker after archive verification. The embedded fork
# has the same 20,779 original files and modes as the reviewed build archive.
EXPECTED_FORK = "2baa34465ac4ef37a66e77be7b10821d598eb534c73ef9f06c8643455c156e90"
VERIFIER = "chainchat/skill/proof-of-interaction/timechain.py"
# The reviewed candidate uses the byte-identical runtime lock from the earlier
# exact Windows package. Setup installs these executables from locked archives.
RUNTIME_LOCK = "e48bf8f359f7ed91f6d0f0eca2cb9060b2faaff850ce5407ce117c3aa6b8349e"
INSTALLED_EXECUTABLES = {
    "node/node.exe": "f5109dc868ec38703ad8f305e0aceece717cb60d4889873f434017af4e96cccb",
    "python/python.exe": "d4e19e9a33268fb0ce575a24ab2d4b85972524f1933df008a6befc14dce19fbd",
}
FORK_ROOT = "node_modules/openclaw/"
SDK = ["file-access-runtime", "gateway-runtime", "plugin-entry", "run-command", "state-paths"]
FORK_RUNTIME_PINS = ["openclaw.mjs", "package.json", "dist/build-info.json",
                     "dist/attempt-DdvJUQYd.mjs", "dist/chainchat-desktop-policy-DvL248v8.mjs",
                     *(f"dist/plugin-sdk/{name}.js" for name in SDK)]
GUARD_PINS = {
    "dist/process/spawn-broker/worker.js": "03105e4edb9a32530ee8b044ef0a50a6291cab6a337b8e88a61affbcbf9c6a5c",
    "dist/resource-client-DY7p-12y.mjs": "9a9924f09ad430bb4b4941959982682e4b070eeae74aacd08222cdf2db4c7c36",
    "dist/worker-native-lifecycle-BGULPPz3.mjs": "a474aab7e0e120a41ee3ce650fcf19960437ef4520e39d7d3fbc583f0a11c03b",
    "dist/infra/worker-native-lifecycle.worker.js": "bfa91c4bf158de5265cc21b3c19f1aab2fd1701de3453f30b3d41a7d0c3b0f3e",
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def hex_digest(value):
    if not re.fullmatch(r"[a-f0-9]{64}", value):
        raise argparse.ArgumentTypeError("An independent 64-digit lowercase SHA-256 is required")
    return value


def plain(path):
    require(path.resolve(strict=True) == path and path.is_file(), "Artifact path redirected")
    for item in (path, *path.parents):
        require(not getattr(item.lstat(), "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT,
                "Artifact path traverses a reparse point")
    return path


def zip_member(bundle, name, limit):
    member = bundle.getinfo(name)
    require(stat.S_IFMT(member.external_attr >> 16) in (0, stat.S_IFREG) and not member.flag_bits & 1
            and 0 < member.file_size <= limit, "Unsupported embedded file")
    return member


def embedded_offset(setup, expected):
    with setup.open("rb") as handle, mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ) as binary:
        start = binary.find(b"PK\x03\x04")
        require(binary[:2] == b"MZ" and 4 <= start <= 65536, "Unexpected Setup PE resource layout")
        size = struct.unpack_from("<I", binary, start - 4)[0]
        require(0 < size <= 256 * MIB and start + size <= len(binary), "Invalid Setup payload extent")
        with memoryview(binary)[start:start + size] as resource:
            require(hashlib.sha256(resource).hexdigest() == expected, "Setup payload digest differs")
        return start, start + size


def stream_member_hashes(bundle, member):
    sha256, sha512 = hashlib.sha256(), hashlib.sha512()
    with bundle.open(member) as handle:
        for chunk in iter(lambda: handle.read(MIB), b""):
            sha256.update(chunk)
            sha512.update(chunk)
    return sha256.hexdigest(), "sha512-" + base64.b64encode(sha512.digest()).decode("ascii")


def read_fork(bundle, member):
    expected = {f"package/{name}": name for name in [*FORK_RUNTIME_PINS, *GUARD_PINS]}
    contents = {}
    with bundle.open(member) as handle, tarfile.open(fileobj=handle, mode="r|gz") as tar:
        for entry in tar:
            if entry.name not in expected:
                continue
            name = expected[entry.name]
            require(name not in contents and entry.isfile() and 0 < entry.size <= 4 * MIB,
                    "Unexpected or duplicate required fork member")
            with tar.extractfile(entry) as stream:
                contents[name] = stream.read()
    require(set(contents) == set(expected.values()), "Required fork member absent")
    build = json.loads(contents["dist/build-info.json"])
    require(build["commit"] == SOURCE and build["version"] == OPENCLAW, "Unexpected embedded build identity")
    hashes = {name: hashlib.sha256(data).hexdigest() for name, data in contents.items()}
    require(all(hashes[name] == digest for name, digest in GUARD_PINS.items()),
            "Existing loopback guard requires review against a changed packaged broker member")
    return {FORK_ROOT + name: hashes[name] for name in FORK_RUNTIME_PINS}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("artifact_dir", type=Path, help="Management plane authenticated Windows artifact directory")
    parser.add_argument("output", type=Path)
    parser.add_argument("--artifact-id", type=int, required=True)
    parser.add_argument("--artifact-zip-sha256", type=hex_digest, required=True)
    parser.add_argument("--installer-sha256", type=hex_digest, required=True)
    parser.add_argument("--publisher-manifest-sha256", type=hex_digest, required=True)
    args = parser.parse_args()
    require(args.artifact_id > 0, "Invalid authenticated artifact ID")
    directory = args.artifact_dir.absolute()
    setup = plain(directory / INSTALLER)
    publisher_file = plain(directory / "installers-manifest.json")
    require(0 < publisher_file.stat().st_size <= 32 * 1024 and 0 < setup.stat().st_size <= 256 * MIB,
            "Publisher artifact unexpectedly sized")
    publisher_data = publisher_file.read_bytes()
    require(hashlib.sha256(publisher_data).hexdigest() == args.publisher_manifest_sha256,
            "Publisher manifest digest differs from independently verified artifact")
    with setup.open("rb") as handle:
        require(hashlib.file_digest(handle, "sha256").hexdigest() == args.installer_sha256,
                "Installer digest differs from independently verified artifact")
    publisher = json.loads(publisher_data)
    require(publisher["source"] == SOURCE and publisher["version"] == VERSION and publisher["openclaw"] == OPENCLAW
            and publisher["canonicalSkillTree"] == SKILL and publisher["installers"] == [INSTALLER],
            "Wrong candidate publisher manifest")
    start, end = embedded_offset(setup, publisher["payloadSha256"])
    with ZipFile(setup) as bundle:
        entries = bundle.infolist()
        require(len(entries) == len({entry.filename for entry in entries}) and
                min(entry.header_offset for entry in entries) == start and
                start <= bundle.start_dir < end and all(start <= entry.header_offset < end for entry in entries),
                "Setup ZIP is not the admitted PE resource")
        manifest_bytes = bundle.read(zip_member(bundle, "release-manifest.json", MIB))
        release = json.loads(manifest_bytes)
        require({key: value for key, value in release.items() if key != "files"} ==
                {key: value for key, value in publisher.items() if key not in ("payloadSha256", "unsigned", "installers")},
                "Embedded release identity differs from verified publisher manifest")
        lock = bundle.read(zip_member(bundle, "runtime-pins.json", 16 * 1024))
        require(hashlib.sha256(lock).hexdigest() == RUNTIME_LOCK == release["files"]["runtime-pins.json"],
                "Locked portable executables require review against a changed runtime lock")
        files = {"release-manifest.json": hashlib.sha256(manifest_bytes).hexdigest(), **INSTALLED_EXECUTABLES}
        for name, limit in ((FORK, 256 * MIB),
                            ("chainchat/index.js", MIB), (VERIFIER, MIB)):
            member = zip_member(bundle, name, limit)
            sha256, sha512 = stream_member_hashes(bundle, member)
            require(sha256 == release["files"][name], "Embedded file differs from its release pin")
            files[name] = sha256
            if name == FORK:
                require(sha256 == EXPECTED_FORK and sha512 == release["forkRuntime"]["integrity"],
                        "Fork integrity differs from the verified build")
                files.update(read_fork(bundle, member))
    receipt = {
        "source": SOURCE, "tree": TREE, "skillTree": SKILL, "version": VERSION, "workflowRun": BUILD_RUN,
        "artifactId": args.artifact_id, "artifactZipSha256": args.artifact_zip_sha256,
        "installerSha256": args.installer_sha256, "files": dict(sorted(files.items())),
    }
    payload = (json.dumps(receipt, indent=2) + "\n").encode()
    with args.output.open("xb") as handle:
        handle.write(payload)
    print(json.dumps({"verifiedPoiRuntimePins": True, "source": SOURCE, "pinSha256": hashlib.sha256(payload).hexdigest(),
                      "verifiedGuardMembers": len(GUARD_PINS)}))


if __name__ == "__main__":
    main()
