"""Admit the exact hosted Windows build before a no-launch disposable install."""

import base64
import hashlib
import json
from mmap import ACCESS_READ, mmap
import os
from pathlib import Path
import re
import runpy
import shutil
import stat
import struct
import subprocess
import sys
import tarfile
from zipfile import ZipFile


BUILD_RUN = 47156472256
BUILD_HEAD = "b08b1f093417b6c818c66f5d62fa1d410201d589"
ARTIFACT_NAME = "chainchat-advisor-durable-16ad011-windows-qualification-installer"
MIB = 1024 * 1024
FORK = "openclaw-fork.tgz"
MONITOR_SHA = "453c9a6176ac802e3dd5b48c7b86a38734efa97f5d77cec7ef626a466b343fd4"
FIXED_MEMBERS = {
    "package/openclaw.mjs": "eebed013b2713107b1ff2bda6efac3a101b639c75db73a56d748255a6d39d05a",
    "package/dist/process/spawn-broker/worker.js": "03105e4edb9a32530ee8b044ef0a50a6291cab6a337b8e88a61affbcbf9c6a5c",
    "package/dist/resource-client-DY7p-12y.mjs": "9a9924f09ad430bb4b4941959982682e4b070eeae74aacd08222cdf2db4c7c36",
    "package/dist/worker-native-lifecycle-BGULPPz3.mjs": "a474aab7e0e120a41ee3ce650fcf19960437ef4520e39d7d3fbc583f0a11c03b",
}
BUILD_INFO = "package/dist/build-info.json"
ADVISOR = "package/dist/extensions/advisor/openclaw.plugin.json"
MEMBERS = {
    BUILD_INFO, ADVISOR, "package/dist/plugin-sdk/gateway-runtime.js",
    "package/dist/extensions/advisor/index.js", *FIXED_MEMBERS,
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(content):
    return hashlib.sha256(content).hexdigest()


def plain(path, kind):
    require(path.resolve(strict=True) == path and kind(path), "Unexpected or redirected qualification path")
    for item in (path, *path.parents):
        require(not getattr(item.lstat(), "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT,
                "Qualification path traverses a reparse point")
    return path


def read_metadata(runner, sha256):
    archive = plain(runner / "cc-advisor-16ad011.zip", Path.is_file)
    sidecar = plain(archive.with_suffix(".zip.json"), Path.is_file)
    require(sidecar.stat().st_size <= 2048, "Invalid qualification metadata length")
    metadata = json.loads(sidecar.read_bytes())
    require(set(metadata) == {"id", "name", "run", "head", "size", "digest"}
            and metadata["name"] == ARTIFACT_NAME and metadata["run"] == BUILD_RUN
            and metadata["head"] == BUILD_HEAD and type(metadata["id"]) is int and metadata["id"] > 0
            and type(metadata["size"]) is int and 0 < metadata["size"] <= 260 * MIB
            and re.fullmatch(r"sha256:[a-f0-9]{64}", metadata["digest"]), "Unapproved build metadata")
    require(archive.stat().st_size == metadata["size"] and "sha256:" + sha256(archive) == metadata["digest"],
            "Downloaded artifact bytes failed their authenticated digest")
    return archive, metadata


def zip_entry(bundle, name, limit):
    item = bundle.getinfo(name)
    require(stat.S_IFMT(item.external_attr >> 16) in (0, stat.S_IFREG) and not item.flag_bits & 1
            and 0 < item.file_size <= limit, "Unsafe or oversized qualification archive member")
    return item


def extract(archive, assets, installer_name):
    allowed = {installer_name: 256 * MIB, installer_name + ".sha256": 1024, "SHA256SUMS": 1024,
               "installers-manifest.json": 32 * 1024, "windows-qualification-receipt.json": 8 * 1024}
    with ZipFile(archive) as bundle:
        entries = bundle.namelist()
        require(len(entries) == len(allowed) and set(entries) == allowed.keys(),
                "Qualification ZIP contains unexpected or duplicate members")
        for name, limit in allowed.items():
            with bundle.open(zip_entry(bundle, name, limit)) as origin, (assets / name).open("xb") as target:
                shutil.copyfileobj(origin, target, length=MIB)


def read_fork(bundle, fork_info, manifest, source, version):
    sha256, sha512 = hashlib.sha256(), hashlib.sha512()
    with bundle.open(fork_info) as member:
        for chunk in iter(lambda: member.read(MIB), b""):
            sha256.update(chunk)
            sha512.update(chunk)
    fork = sha256.hexdigest()
    integrity = "sha512-" + base64.b64encode(sha512.digest()).decode("ascii")
    require(fork == manifest["files"][FORK] and integrity == manifest["forkRuntime"]["integrity"],
            "Embedded OpenClaw fork failed its manifest digests")
    selected = {}
    with bundle.open(fork_info) as member, tarfile.open(fileobj=member, mode="r|gz") as tar:
        for item in tar:
            if item.name not in MEMBERS:
                continue
            require(item.name not in selected and item.isfile() and 0 < item.size <= 4 * MIB,
                    "Unexpected required runtime member")
            with tar.extractfile(item) as stream:
                selected[item.name] = stream.read()
    require(set(selected) == MEMBERS, "The exact guarded runtime member set has changed")
    installed_build = json.loads(selected[BUILD_INFO])
    advisor_manifest = json.loads(selected[ADVISOR])
    require(installed_build["commit"] == source and installed_build["version"] == version,
            "Embedded fork build identity differs from the reviewed source")
    require(advisor_manifest["id"] == "advisor" and advisor_manifest["enabledByDefault"] is False,
            "The Advisor declaration differs from the reviewed opt-in fixture")
    hashes = {name: digest(data) for name, data in sorted(selected.items())}
    require(all(hashes[name] == value for name, value in FIXED_MEMBERS.items()),
            "Broker guard requires review against the canonical build before use")
    return fork, hashes


def read_embedded(setup, publisher, receipt):
    with setup.open("rb") as handle, mmap(handle.fileno(), 0, access=ACCESS_READ) as binary:
        start = binary.find(b"PK\x03\x04")
        require(binary[:2] == b"MZ" and 4 <= start <= 65536, "Unexpected Setup resource layout")
        length = struct.unpack_from("<I", binary, start - 4)[0]
        require(0 < length <= 256 * MIB and start + length <= len(binary), "Invalid Setup resource extent")
        with memoryview(binary)[start:start + length] as resource:
            require(digest(resource) == publisher["payloadSha256"], "Setup resource failed its exact digest")
    with ZipFile(setup) as bundle:
        # archive offsets must point into the verified PE resource.
        entries = bundle.infolist()
        require(len(entries) == len({item.filename for item in entries}) and
                min(item.header_offset for item in entries) == start and start <= bundle.start_dir < start + length,
                "Setup archive differs from the verified PE resource")
        entry = zip_entry(bundle, "release-manifest.json", MIB)
        manifest_bytes = bundle.read(entry)
        require(len(manifest_bytes) == 495776 and
                digest(manifest_bytes) == "4c82106541bcbbd07927f5846b418f91b6701a720a050feccab6e269db7cd474",
                "Embedded release manifest differs from the independently verified Windows installer")
        manifest = json.loads(manifest_bytes)
        require({key: value for key, value in manifest.items() if key != "files"} ==
                {key: value for key, value in publisher.items() if key not in ("payloadSha256", "unsigned", "installers")},
                "Embedded release identity disagrees with the qualification manifest")
        fork, members = read_fork(bundle, zip_entry(bundle, FORK, 256 * MIB), manifest, receipt["source"], receipt["openclaw"])
    return {"releaseManifestSha256": digest(manifest_bytes), "desktopForkSha256": fork,
            "payloadSha256": publisher["payloadSha256"], "members": members}


def isolated_environment(profile, temporary):
    system = Path(os.environ["SystemRoot"]).resolve(strict=True)
    return {
        "SystemRoot": str(system), "SystemDrive": system.drive, "WINDIR": str(system),
        "COMSPEC": str(system / "System32" / "cmd.exe"),
        "PATH": os.pathsep.join((str(system / "System32"), str(system))),
        **{name: str(profile) for name in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA")},
        **{name: str(temporary) for name in ("TEMP", "TMP", "TMPDIR")},
        "CI": "1", "NO_COLOR": "1", "NODE_DISABLE_COMPILE_CACHE": "1",
    }


def install(setup, stage, monitor, sha256, pins, version):
    root = stage / "native"
    temporary, profile, cache = (stage / name for name in ("tmp", "home", "cache"))
    require(len(str(root)) <= 100 and len(str(temporary)) <= 54, "Runner stage exceeds native Setup path limits")
    for folder in (temporary, profile, cache):
        folder.mkdir()
        plain(folder, Path.is_dir)
    environment = stage / "setup-env.json"
    environment.write_text(json.dumps(isolated_environment(profile, temporary)), encoding="utf-8")
    setup_job = stage / "setup-job.jsonl"
    with setup_job.open("x", encoding="utf-8") as receipt:
        run = subprocess.run([sys.executable, "-I", "-B", str(monitor), "--stage", "advisor-durable-setup",
                              "--cwd", str(stage), "--env-file", str(environment), "--log", str(stage / "setup.log"),
                              "--start-mib", "5120", "--floor-mib", "2304", "--job-cap-mib", "2560",
                              "--baseline-seconds", "6", "--timeout-seconds", "1020", "--",
                              str(setup), "--quiet", "--no-launch", "--install-root", str(root), "--cache-dir", str(cache)],
                             cwd=stage, stdin=subprocess.DEVNULL, stdout=receipt, timeout=1100, check=False)
    terminal = json.loads(setup_job.read_text(encoding="utf-8").splitlines()[-1])
    print(json.dumps({"advisorSetupJob": terminal["state"], "remainingJobProcesses": terminal.get("remainingJobProcesses")}), flush=True)
    require(run.returncode == 0 and terminal["state"] == "completed" and terminal["remainingJobProcesses"] == 0,
            "Setup did not complete with isolated process retirement")
    require(plain(root / "current", Path.is_file).read_text(encoding="ascii").strip() == version and
            not (root / "update-control" / "owner.json").exists(), "Setup did not leave an idle selected release")
    release = plain(root / "releases" / version, Path.is_dir)
    expected = {"release-manifest.json": pins["releaseManifestSha256"], FORK: pins["desktopForkSha256"]}
    expected.update({"node_modules/openclaw/" + name.removeprefix("package/"): value for name, value in pins["members"].items()})
    for relative, value in expected.items():
        require(sha256(plain(release / relative, Path.is_file)) == value, "An installed file disagrees with the exact payload")


def main():
    require(os.name == "nt" and os.environ.get("GITHUB_ACTIONS") == "true" and
            os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted" and os.environ.get("RUNNER_OS") == "Windows" and
            os.environ.get("RUNNER_ARCH") == "X64" and os.environ.get("GITHUB_REPOSITORY") == "cyberphysicsai/chainchat" and
            re.fullmatch(r"\d+", os.environ.get("GITHUB_RUN_ID", "")), "Use a disposable GitHub-hosted Windows x64 job")
    owner_path = Path(__file__).resolve().parents[1]
    owner = runpy.run_path(str(owner_path / "advisor-durable" / "verify-windows-artifact.py"))
    sha256 = owner["sha256"]
    monitor = plain(owner_path / "monitor_windows_build.py", Path.is_file)
    require(sha256(monitor) == MONITOR_SHA, "Monitor digest differs from the validated Job control")
    runner = plain(Path(os.environ["RUNNER_TEMP"]), Path.is_dir)
    archive, metadata = read_metadata(runner, sha256)
    stage = runner / "cc-advisor-16ad011-package"
    stage.mkdir()
    assets = plain(stage, Path.is_dir) / "assets"
    assets.mkdir()
    extract(archive, plain(assets, Path.is_dir), owner["INSTALLER"])
    setup, publisher, receipt = owner["read_artifact"](assets)
    require(
        receipt["installerSha256"] == "ae7634a24d945701cf9474c7a9d917b88822d3f91fbbfd3c858c8860676be6c9"
        and receipt["manifestSha256"] == "29479477dd8c55f095ff3ecab42bacc2381e4eb0ecd1428e77b41c4a6401b8fc",
        "Setup or its publisher manifest differs from the exact Windows build receipt",
    )
    original = plain(assets / "windows-qualification-receipt.json", Path.is_file)
    require(json.loads(original.read_bytes()) == receipt, "Setup and archived build receipt disagree")
    pins = {**receipt, **read_embedded(setup, publisher, receipt), "buildRun": BUILD_RUN, "buildHead": BUILD_HEAD,
            "artifactId": metadata["id"], "artifactZipSha256": metadata["digest"].removeprefix("sha256:")}
    install(setup, stage, monitor, sha256, pins, owner["VERSION"])
    pin_file = stage / "packaged-runtime-pins.json"
    with pin_file.open("x", encoding="utf-8", newline="\n") as handle:
        handle.write(json.dumps(pins, indent=2) + "\n")
    pin_hash = sha256(pin_file)
    with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8", newline="\n") as output:
        output.write(f"pins_sha256={pin_hash}\n")
    print(json.dumps({"verifiedAdvisorInstall": True, "appLaunched": False, "pinSha256": pin_hash, **pins},
                     separators=(",", ":")), flush=True)


if __name__ == "__main__":
    main()
