"""Use the canonical installer harness to prepare an owned browser-test profile."""

import argparse
import importlib.util
import json
import os
from pathlib import Path
import platform
import subprocess
import tempfile


SOURCE = "61e1e2f259fd7c00ff0bb1c0f7040308303f6b52"
HERE = Path(__file__).resolve().parent


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("assets", type=Path)
    parser.add_argument("playwright_core", type=Path)
    parser.add_argument("chrome", type=Path)
    parser.add_argument("--cache-dir", type=Path)
    args = parser.parse_args()

    source = args.source.resolve(strict=True)
    assets = args.assets.resolve(strict=True)
    playwright = args.playwright_core.resolve(strict=True)
    chrome = args.chrome.resolve(strict=True)
    assert playwright.joinpath("index.mjs").is_file() and chrome.is_file()
    commit = subprocess.check_output(["git", "-C", str(source), "rev-parse", "HEAD"], text=True).strip()
    assert commit == SOURCE
    manifest = json.loads(assets.joinpath("installers-manifest.json").read_text(encoding="utf-8"))
    assert manifest["source"] == SOURCE and manifest["openclaw"] == "2026.11.13"
    assert manifest.get("forkRuntime"), "Use the verified full-fork installer"

    verifier = load_module("chainchat_test_installer", source / "chainchat-installer" / "verify-install.py")
    with tempfile.TemporaryDirectory(prefix="cc-combined-browser-install-") as temporary:
        stage = Path(temporary).resolve()
        root = stage / "native"
        setup = verifier.installer(assets, stage, manifest["version"])
        command = [*setup, "--quiet", "--no-launch", "--install-root", str(root)]
        if args.cache_dir:
            command.extend(["--cache-dir", str(args.cache_dir.resolve(strict=True))])
        subprocess.run(command, check=True, timeout=1080)
        assert root.joinpath("current").read_text(encoding="utf-8").strip() == manifest["version"]
        release = root / "releases" / manifest["version"]
        installed = json.loads(release.joinpath("release-manifest.json").read_text(encoding="utf-8"))
        assert installed["source"] == SOURCE and installed["version"] == manifest["version"]
        assert installed.get("forkRuntime") == manifest["forkRuntime"]
        implementation = load_module("chainchat_test_release_installer", release / "install.py")
        implementation.verify_installed_openclaw(release, installed)

        node = release / ("node/node.exe" if os.name == "nt" else "node/bin/node")
        env = {
            name: value for name, value in os.environ.items()
            if name.upper() in {"SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "LANG", "LC_ALL"}
        }
        env.update(HOME=str(stage), USERPROFILE=str(stage), APPDATA=str(stage), LOCALAPPDATA=str(stage),
                   TEMP=str(stage), TMP=str(stage), TMPDIR=str(stage))
        flags = [str(release), str(playwright), str(chrome)]
        subprocess.run([str(node), str(HERE / "installed-option-shortcut.mjs"), *flags],
                       cwd=stage, env=env, check=True, timeout=660)
        if platform.system() == "Windows":
            subprocess.run([str(node), str(HERE / "installed-windows-settings-apply.mjs"), *flags, manifest["version"]],
                           cwd=stage, env=env, check=True, timeout=660)
            subprocess.run([str(node), str(HERE / "installed-windows-managed-update-owner.mjs"), *flags],
                           cwd=stage, env={**env, "CHAINCHAT_QUALIFICATION_SCRATCH": str(root)},
                           check=True, timeout=660)
        print(json.dumps({"source": SOURCE, "platform": platform.system(), "architecture": platform.machine(),
                          "installedShortcutVerified": True,
                          "installedWindowsSettingsApplyVerified": platform.system() == "Windows",
                          "installedWindowsManagedOwnerAndReadOnlyCheckVerified": platform.system() == "Windows"}))


if __name__ == "__main__":
    main()
