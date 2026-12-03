"""Qualify Threads Fork and row management on the pinned hosted Windows installer."""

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
from uuid import uuid4


SOURCE = "33c4a1428c55337d7f0c06b9eeae8c3cb51113d0"
TREE = "8e1f6060ff93f51aeab3937e194869c2836c045b"
VERSION = "2.0.3"
RUNTIME = "2026.11.13"
HERE = Path(__file__).resolve().parent
NODE_HASH = "f5109dc868ec38703ad8f305e0aceece717cb60d4889873f434017af4e96cccb"
PYTHON_HASH = "d4e19e9a33268fb0ce575a24ab2d4b85972524f1933df008a6befc14dce19fbd"
CHROME_HASH = "f77d8e27c8db1e4ac0399459a00e0c97bb9417adc393474cabaffebe2314ecb0"
PLAYWRIGHT_HASH = "3d36e2132d3c8b62397d23f0bb4177336aaee503203ae2a2c90fbeb5bf3317dd"
SUPERVISOR_HASH = "453c9a6176ac802e3dd5b48c7b86a38734efa97f5d77cec7ef626a466b343fd4"
GUARD_HASH = "c894a058ba9ebf989e6c0a16f917f99a6dd2607c75cff26be915e55e972ebbe0"
INSTALLER_HASH = "82e5a035ca4be8abda064be522ff9f97a221d9da87875d50b2c386fa27b74055"
PUBLISHER_HASH = "9ffeeb805cedf4fc4afbd23f721ef62e21d95768b90ca4b8bf04a63d739c2676"
DESKTOP_FORK_HASH = "2baa34465ac4ef37a66e77be7b10821d598eb534c73ef9f06c8643455c156e90"


def sha256(file):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def read_json(file):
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


def verify_browser(scratch, stage, release, playwright, chrome):
    monitor = regular_input(HERE / "monitor_windows_build.py")
    assert sha256(monitor) == SUPERVISOR_HASH
    assert sha256(regular_input(HERE / "loopback-only.mjs")) == GUARD_HASH
    node = regular_input(release / "node/node.exe")
    python = regular_input(release / "python/python.exe")
    assert sha256(node) == NODE_HASH and sha256(python) == PYTHON_HASH
    assert sha256(regular_input(playwright / "index.mjs")) == PLAYWRIGHT_HASH
    assert sha256(chrome) == CHROME_HASH
    env = {
        **isolated_environment(scratch, scratch),
        "OPENCLAW_HOME": str(scratch),
        "OPENCLAW_STATE_DIR": str(scratch / "state"),
        "OPENCLAW_CONFIG_PATH": str(scratch / "state/openclaw.json"),
        **{name: "1" for name in (
            "NODE_DISABLE_COMPILE_CACHE", "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD", "OPENCLAW_NO_RESPAWN",
            "OPENCLAW_NO_AUTO_UPDATE", "OPENCLAW_SKIP_CHANNELS", "OPENCLAW_SKIP_CRON",
            "OPENCLAW_SKIP_PROVIDERS", "OPENCLAW_SKIP_DISCOVERY", "OPENCLAW_SKIP_CANVAS_HOST", "CI", "NO_COLOR",
        )},
        "OPENCLAW_SERVICE_REPAIR_POLICY": "external",
        "OPENCLAW_SUPERVISOR_MODE": "external",
    }
    env["PATH"] = os.pathsep.join((str(node.parent), env["PATH"]))
    environment_file = stage / "bounded-environment.json"
    environment_file.write_text(json.dumps(env), encoding="utf-8")
    log = stage / "fixture.log"
    result = subprocess.run(
        [str(python), "-I", "-B", str(monitor), "--stage", "hosted-windows-203-threads-fork",
         "--cwd", str(scratch), "--env-file", str(environment_file), "--log", str(log),
         "--start-mib", "6144", "--floor-mib", "2304", "--job-cap-mib", "3328",
         "--baseline-seconds", "8", "--timeout-seconds", "310", "--", str(node), "--max-old-space-size=352",
         str(HERE / "verify-fork.mjs"), str(release), str(playwright), str(chrome)],
        cwd=stage, env=isolated_environment(scratch, scratch), check=False, timeout=370,
        text=True, encoding="utf-8", capture_output=True,
    )
    print(result.stdout, end="", flush=True)
    contents = log.read_text(encoding="utf-8", errors="replace") if log.exists() else ""
    print(contents, end="", flush=True)
    result.check_returncode()
    terminal = json.loads(result.stdout.splitlines()[-1])
    assert terminal["state"] == "completed" and terminal["remainingJobProcesses"] == 0
    receipts = [json.loads(line) for line in contents.splitlines()
                if line.startswith('{"event":"threads-fork-and-management-verified",')]
    assert len(receipts) == 1
    expected = {
        "exactThreadsForkAndManagement": True, "realGateway": True, "packagedControlUi": True,
        "source": SOURCE, "savedPrefixMessages": 2, "branchOnlyMessages": 1, "renamed": True,
        "pinRetainedAfterReload": True, "archiveReason": "manual", "mixedRosterArchivedCount": 1,
        "restored": True, "modelRequests": 0,
        "ownedBrokerConnected": True, "officialCatalogOffline": True,
    }
    assert all(receipts[0][key] == value for key, value in expected.items())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("assets", type=Path)
    parser.add_argument("playwright_core", type=Path)
    parser.add_argument("chrome_headless_shell", type=Path)
    parser.add_argument("--cache-dir", type=Path, required=True)
    args = parser.parse_args()

    assert platform.system() == "Windows" and platform.machine().lower() in ("amd64", "x86_64")
    assert os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
    assert os.environ.get("RUNNER_OS") == "Windows" and re.fullmatch(r"\d+", os.environ.get("GITHUB_RUN_ID", ""))
    runner_temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    cache = args.cache_dir.resolve(strict=True)
    assert cache != runner_temp and cache.is_relative_to(runner_temp) and cache.is_dir()
    source = args.source.resolve(strict=True)
    assets = args.assets.resolve(strict=True)
    playwright = args.playwright_core.resolve(strict=True)
    chrome = regular_input(args.chrome_headless_shell.resolve(strict=True))
    assert playwright.is_relative_to(source) and read_json(playwright / "package.json")["version"] == "1.64.1"
    assert chrome.is_relative_to(runner_temp) and chrome.name == "chrome-headless-shell.exe"
    assert chrome.parent.parent.name == "chromium_headless_shell-1248"
    assert sha256(chrome) == CHROME_HASH
    git = ["git", "--no-optional-locks", "-C", str(source)]
    assert subprocess.check_output([*git, "rev-parse", "HEAD", "HEAD^{tree}"], text=True).splitlines() == [SOURCE, TREE]
    assert not subprocess.check_output([*git, "status", "--porcelain", "--untracked-files=all"], text=True).strip()

    artifact = read_json(regular_input(assets / "installers-manifest.json"))
    assert artifact["version"] == VERSION and artifact["source"] == SOURCE and artifact["openclaw"] == RUNTIME
    assert artifact["forkRuntime"]["source"] == SOURCE
    proof = read_json(regular_input(assets / "windows-qualification-receipt.json"))
    assert proof["qualificationArtifact"] is True and proof["source"] == SOURCE and proof["tree"] == TREE
    assert sha256(regular_input(assets / "installers-manifest.json")) == proof["manifestSha256"] == PUBLISHER_HASH
    installer = regular_input(assets / f"CypherTempre-ChainChat-Setup-{VERSION}-windows-x64.exe")
    digest_file = regular_input(installer.with_name(installer.name + ".sha256"))
    digest = digest_file.read_text(encoding="ascii").split()[0]
    assert re.fullmatch(r"[a-f0-9]{64}", digest) and sha256(installer) == digest == proof["installerSha256"] == INSTALLER_HASH
    with tempfile.TemporaryDirectory(prefix="cc-doctor-install-", dir=runner_temp) as owned:
        stage = Path(owned).resolve(strict=True)
        assert stage.parent == runner_temp
        root, profile, temp = stage / "native", stage / "home", stage / "tmp"
        assert len(str(root)) <= 100
        profile.mkdir()
        temp.mkdir()
        install_env = isolated_environment(profile, temp)
        subprocess.run([str(installer), "--self-test"], cwd=stage, env=install_env, check=True, timeout=90)
        subprocess.run([str(installer), "--quiet", "--no-launch", "--install-root", str(root), "--cache-dir", str(cache)],
                       cwd=stage, env=install_env, check=True, timeout=1080)
        assert regular_input(root / "current").read_text(encoding="ascii").strip() == VERSION
        release = root / "releases" / VERSION
        installed = read_json(regular_input(release / "release-manifest.json"))
        assert installed["version"] == VERSION and installed["source"] == SOURCE and installed["openclaw"] == RUNTIME
        assert installed["forkRuntime"] == artifact["forkRuntime"]
        assert sha256(regular_input(release / "openclaw-fork.tgz")) == DESKTOP_FORK_HASH
        implementation = regular_input(release / "install.py")
        assert sha256(implementation) == installed["files"]["install.py"]
        spec = importlib.util.spec_from_file_location("qualified_installer_verifier", implementation)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module.verify_installed_openclaw(release, installed)
        assert not (release / "windows-openclaw-runtime-patch.json").exists()
        scratch = stage / ("cc-threads-fork-" + uuid4().hex)
        scratch.mkdir()
        verify_browser(scratch, stage, release, playwright, chrome)
    assert not stage.exists()
    print(json.dumps({"installedWindowsThreadsFork": True, "source": SOURCE, "tree": TREE,
                      "installerSha256": digest, "installationRemoved": True}), flush=True)


if __name__ == "__main__":
    main()
