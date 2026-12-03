"""Check the pinned Windows installer and run the hosted-only archive-pressure fixture."""

import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import tempfile


SOURCE = "2673e05884b414e26b7fa37e7466c235c3e90192"
TREE = "ec11f82cb9c1be124111da77c551e734bc671792"
VERSION = "2.0.3"
RUNTIME = "2026.11.13"
HERE = Path(__file__).resolve().parent
HOSTED_IDENTITY = ("GITHUB_ACTIONS", "GITHUB_RUN_ID", "RUNNER_ENVIRONMENT", "RUNNER_OS", "RUNNER_TEMP")


def sha256(file):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def json_file(file):
    return json.loads(file.read_text(encoding="utf-8"))


def regular_input(file):
    assert file.resolve(strict=True) == file and file.is_file()
    return file


def isolated_environment(profile, temp):
    system = Path(os.environ["SystemRoot"]).resolve(strict=True)
    system32 = system / "System32"
    return {
        "SystemRoot": str(system),
        "SystemDrive": system.drive,
        "WINDIR": str(system),
        "COMSPEC": str(system32 / "cmd.exe"),
        "PATH": os.pathsep.join((str(system32), str(system))),
        **{name: str(profile) for name in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA")},
        **{name: str(temp) for name in ("TEMP", "TMP", "TMPDIR")},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("assets", type=Path)
    parser.add_argument("--cache-dir", type=Path, required=True)
    args = parser.parse_args()

    hosted = {name: os.environ.get(name) for name in HOSTED_IDENTITY}
    assert platform.system() == "Windows" and platform.machine().lower() in ("amd64", "x86_64")
    assert hosted["GITHUB_ACTIONS"] == "true" and hosted["RUNNER_ENVIRONMENT"] == "github-hosted"
    assert hosted["RUNNER_OS"] == "Windows" and re.fullmatch(r"\d+", hosted["GITHUB_RUN_ID"] or "")
    runner_temp = Path(hosted["RUNNER_TEMP"]).resolve(strict=True)
    cache = args.cache_dir.resolve(strict=True)
    assert cache != runner_temp and cache.is_relative_to(runner_temp) and cache.is_dir()
    source = args.source.resolve(strict=True)
    assets = args.assets.resolve(strict=True)
    git = ["git", "--no-optional-locks", "-C", str(source)]
    assert subprocess.check_output([*git, "rev-parse", "HEAD", "HEAD^{tree}"], text=True).splitlines() == [
        SOURCE, TREE,
    ]
    assert not subprocess.check_output([*git, "status", "--porcelain", "--untracked-files=all"], text=True).strip()
    artifact = json_file(regular_input(assets / "installers-manifest.json"))
    assert artifact["version"] == VERSION and artifact["source"] == SOURCE and artifact["openclaw"] == RUNTIME
    assert artifact["forkRuntime"]["source"] == SOURCE
    installer = regular_input(assets / f"CypherTempre-ChainChat-Setup-{VERSION}-windows-x64.exe")
    digest_file = regular_input(installer.with_name(installer.name + ".sha256"))
    digest = digest_file.read_text(encoding="ascii").split()[0]
    assert re.fullmatch(r"[a-f0-9]{64}", digest) and sha256(installer) == digest

    with tempfile.TemporaryDirectory(prefix="cc-doctor-install-", dir=runner_temp) as owned:
        stage = Path(owned).resolve(strict=True)
        assert stage.parent == runner_temp
        root, profile, temp = stage / "native", stage / "home", stage / "tmp"
        assert len(str(root)) <= 100
        profile.mkdir()
        temp.mkdir()
        install_env = isolated_environment(profile, temp)
        subprocess.run([str(installer), "--self-test"], cwd=stage, env=install_env, check=True, timeout=90)
        subprocess.run(
            [str(installer), "--quiet", "--no-launch", "--install-root", str(root), "--cache-dir", str(cache)],
            cwd=stage, env=install_env, check=True, timeout=1080,
        )
        pointer = regular_input(root / "current")
        assert pointer.read_text(encoding="ascii").strip() == VERSION
        release = root / "releases" / VERSION
        installed = json_file(regular_input(release / "release-manifest.json"))
        assert installed["version"] == VERSION and installed["source"] == SOURCE and installed["openclaw"] == RUNTIME
        assert installed["forkRuntime"] == artifact["forkRuntime"]
        implementation = regular_input(release / "install.py")
        assert sha256(implementation) == installed["files"]["install.py"]
        spec = importlib.util.spec_from_file_location("qualified_installer_verifier", implementation)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module.verify_installed_openclaw(release, installed)
        assert not (release / "windows-openclaw-runtime-patch.json").exists()
        result = subprocess.run(
            [str(release / "node/node.exe"), str(HERE / "verify.mjs"), str(release)],
            cwd=stage, env={**install_env, **hosted}, check=False, timeout=720,
            text=True, encoding="utf-8", capture_output=True,
        )
        print(result.stdout, end="", flush=True)
        if result.returncode != 0:
            print(result.stderr, end="", flush=True)
        result.check_returncode()
        receipt = '"event":"automatic-archive-pressure-verified"'
        measured = [json.loads(line) for line in result.stdout.splitlines() if receipt in line]
        assert len(measured) == 1
        assert measured[0]["source"] == SOURCE and measured[0]["exactHostedWindowsAutomaticArchivePressure"] is True
        assert measured[0]["capEntriesDeleted"] == 1 and measured[0]["protectedArchivesRetained"] == 74
        assert measured[0]["checkpointReachedHighWater"] is True and measured[0]["warnPreservedAllArchives"] is True
        cleanup = '"event":"automatic-archive-pressure-owned-scratch-removed"'
        assert sum(cleanup in line for line in result.stdout.splitlines()) == 1
    assert not stage.exists()
    print(json.dumps({"installedWindowsAutomaticArchivePressureFixture": True, "source": SOURCE, "tree": TREE,
                      "installerSha256": digest, "installationRemoved": True}), flush=True)


if __name__ == "__main__":
    main()
