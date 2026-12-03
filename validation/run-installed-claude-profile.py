"""Run the optional synthetic Claude profile check on the admitted Windows artifact."""

import argparse
import importlib.util
import json
import os
from pathlib import Path
import platform
import re
import runpy
import shutil
import subprocess
import sys
from uuid import uuid4


HERE = Path(__file__).resolve().parent
FIXTURE = HERE / "native-claude-windows-profile-packaged-fixture"
MONITOR = HERE / "monitor_windows_build.py"
ARTIFACT = runpy.run_path(str(HERE / "verify-windows-artifact.py"))
SOURCE, VERSION = ARTIFACT["SOURCE"], ARTIFACT["VERSION"]
sha256, plain_file = ARTIFACT["sha256"], ARTIFACT["plain_file"]


def isolated_environment(home, temporary):
    system = Path(os.environ["SystemRoot"]).resolve(strict=True)
    system32 = system / "System32"
    return {
        "SystemRoot": str(system), "SystemDrive": system.drive, "WINDIR": str(system),
        "COMSPEC": str(system32 / "cmd.exe"), "PATH": os.pathsep.join((str(system32), str(system))),
        **{name: str(home) for name in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA")},
        **{name: str(temporary) for name in ("TEMP", "TMP", "TMPDIR")},
        "CI": "1", "NO_COLOR": "1", "NODE_DISABLE_COMPILE_CACHE": "1",
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("assets", type=Path)
    parser.add_argument("--cache-dir", type=Path, required=True)
    parser.add_argument("--installer-sha256", required=True)
    args = parser.parse_args()

    assert platform.system() == "Windows" and platform.machine().lower() in ("amd64", "x86_64")
    assert os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
    assert os.environ.get("RUNNER_OS") == "Windows" and re.fullmatch(r"\d+", os.environ.get("GITHUB_RUN_ID", ""))
    runner_temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    cache = args.cache_dir.resolve(strict=True)
    assert cache != runner_temp and cache.is_relative_to(runner_temp) and cache.is_dir()
    assert re.fullmatch(r"[a-f0-9]{64}", args.installer_sha256)
    source = args.source.resolve(strict=True)
    subprocess.run([sys.executable, "-B", str(HERE / "verify-source.py"), str(source)], check=True, timeout=60)
    installer, manifest, built = ARTIFACT["read_artifact"](args.assets.resolve(strict=True))
    assert built["installerSha256"] == args.installer_sha256
    assert sha256(plain_file(MONITOR)) == "453c9a6176ac802e3dd5b48c7b86a38734efa97f5d77cec7ef626a466b343fd4"
    assert sha256(plain_file(FIXTURE / "prepare.py")) == "eb7c297c7d5ce99261dfdd27822b060d8e9b0a8fe193764fa4756e74227fddbc"
    assert sha256(plain_file(FIXTURE / "read.mjs")) == "4ab0afdd17842916b11bed024d51938c0e8d2988f885cf08bd219e5aac279b60"

    stage = runner_temp / ("cc-claude-profile-install-" + uuid4().hex[:12])
    stage.mkdir()
    # Provide the absolute task-owned installation stem expected by the fixture.
    temp, profile = stage / "tmp", stage / "home"
    workspace = stage / "native"
    can_remove = True
    try:
        assert stage.resolve(strict=True) == stage and len(str(workspace)) <= 100
        for folder in (temp, profile):
            folder.mkdir()
        install_env = isolated_environment(profile, temp)
        subprocess.run([str(installer), "--self-test"], cwd=stage, env=install_env, check=True, timeout=90)
        subprocess.run([str(installer), "--quiet", "--no-launch", "--install-root", str(workspace),
                        "--cache-dir", str(cache)], cwd=stage, env=install_env, check=True, timeout=1080)
        assert plain_file(workspace / "current").read_text(encoding="ascii").strip() == VERSION
        release = workspace / "releases" / VERSION
        manifest_path = plain_file(release / "release-manifest.json")
        installed = json.loads(manifest_path.read_text(encoding="utf-8"))
        assert installed["source"] == SOURCE and installed["forkRuntime"] == manifest["forkRuntime"]
        implementation = plain_file(release / "install.py")
        assert sha256(implementation) == installed["files"]["install.py"]
        spec = importlib.util.spec_from_file_location("qualified_installer_verifier", implementation)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module.verify_installed_openclaw(release, installed)
        assert not (release / "windows-openclaw-runtime-patch.json").exists()
        installed_identity = sha256(manifest_path)
        python = plain_file(release / "python/python.exe")
        assert sha256(python) == "d4e19e9a33268fb0ce575a24ab2d4b85972524f1933df008a6befc14dce19fbd"

        scratch = stage / ("cc-claude-win-fixture-" + uuid4().hex)
        scratch.mkdir()
        fixture_env = isolated_environment(scratch, scratch)
        environment = stage / "fixture-env.json"
        environment.write_text(json.dumps(fixture_env), encoding="utf-8")
        log = stage / "fixture.log"
        can_remove = False
        result = subprocess.run(
            [str(python), "-I", "-B", str(MONITOR), "--stage", "823e60fc-windows-claude-profile",
             "--cwd", str(scratch), "--env-file", str(environment), "--log", str(log),
             "--start-mib", "3328", "--floor-mib", "2304", "--job-cap-mib", "768",
             "--baseline-seconds", "5", "--timeout-seconds", "120", "--", str(python), "-I", "-B",
             str(FIXTURE / "prepare.py"), str(release), SOURCE, installed_identity],
            cwd=stage, env=fixture_env, check=False, timeout=175, text=True, encoding="utf-8", capture_output=True,
        )
        print(result.stdout, end="", flush=True)
        output = log.read_text(encoding="utf-8", errors="replace") if log.exists() else ""
        print(output, end="", flush=True)
        terminal = json.loads(result.stdout.splitlines()[-1])
        can_remove = terminal["state"] == "insufficient-headroom" or terminal.get("remainingJobProcesses") == 0
        result.check_returncode()
        assert terminal["state"] == "completed" and terminal["remainingJobProcesses"] == 0
        receipts = [json.loads(line) for line in output.splitlines()
                    if line.strip().startswith('{"exactWindowsClaudeProfileCatalog":')]
        assert receipts == [{"exactWindowsClaudeProfileCatalog": True, "source": SOURCE, "layouts": 3,
                             "realProfilesOpened": 0, "nativeClientProcesses": 0, "externalRequests": 0}]
    finally:
        if can_remove:
            assert stage.resolve(strict=True) == stage and stage.parent == runner_temp
            assert re.fullmatch(r"cc-claude-profile-install-[a-f0-9]{12}", stage.name)
            shutil.rmtree(stage)
    assert not stage.exists()
    print(json.dumps({"installedWindowsClaudeProfileVerified": True, "source": SOURCE,
                      "installedManifestSha256": installed_identity, "installationRemoved": True}), flush=True)


if __name__ == "__main__":
    main()
