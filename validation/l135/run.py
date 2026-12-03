"""Hosted Windows acceptance of a real ChainChat stage, restart and browser reconnect."""
import argparse
import ctypes
from ctypes import wintypes
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time

from browser_diagnostics import browser_command
from fixture_https import release_fixture
from https_probe import VERIFY_CATEGORIES
from prepare import (CURRENT, MANIFEST, NODE, PYTHON, PYTHON_ARCHIVE_NAME, PYTHON_ARCHIVE_SHA256,
                     SETUP_TEMPLATE, SOURCE, SUCCESSOR,
                     canonical_assets, canonical_payload, digest, prepare_fixture_successor)
from stage_diagnostics import StageQualificationError, stage_command


def module(name, filename):
    spec = importlib.util.spec_from_file_location(name, filename)
    loaded = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(loaded)
    return loaded


def sha_file(filename):
    with filename.open("rb") as stream:
        return digest(stream)


def read(filename):
    return json.loads(filename.read_bytes())


def fingerprint(root):
    assert root.is_dir() and root.resolve(strict=True) == root
    entries = list(root.rglob("*"))
    assert all(not file.is_symlink() and not file.is_junction() and file.resolve(strict=True) == file
               for file in entries)
    return {file.relative_to(root).as_posix(): sha_file(file) for file in entries if file.is_file()}


def owned_environment(scratch):
    home = scratch / "home"
    home.mkdir()
    env = {name: value for name, value in os.environ.items() if name.upper() in {
        "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "PATHEXT", "RUNNER_TRACKING_ID",
    }}
    for key in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR"):
        env[key] = str(home)
    env["PATH"] = str(Path(os.environ["SystemRoot"]) / "System32")
    return env


def checked(command, cwd, env, timeout):
    return subprocess.run(list(map(str, command)), cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
                          check=True, timeout=timeout).stdout


def verify_fixture_https(python, cwd, environment):
    probe = Path(__file__).with_name("https_probe.py")
    try:
        response = subprocess.run([str(python), "-I", "-B", str(probe)], cwd=cwd, env=environment,
                                  stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                  timeout=15)
    except (OSError, subprocess.TimeoutExpired) as error:
        outcome = "timeout" if isinstance(error, subprocess.TimeoutExpired) else "process-launch-failed"
        print(json.dumps({"phase": "fixture-https-preflight", "outcome": outcome}), flush=True)
        raise StageQualificationError("The fixture HTTPS preflight could not finish.") from None
    try:
        raw = json.loads(response.stdout) if len(response.stdout) <= 2048 else {}
    except (ValueError, RecursionError):
        raw = {}
    record = {"phase": "fixture-https-preflight", "exitCode": response.returncode}
    if isinstance(raw, dict):
        for name in ("strictX509", "certificateRequired", "hostnameChecked", "fixtureCaLoaded"):
            record[name] = raw.get(name) is True
        outcome = raw.get("outcome")
        known_outcomes = ("verified", "unexpected-metadata", "http-rejected", "certificate-verification-failed",
                          "tls-handshake-failed", "transport-failed")
        record["outcome"] = outcome if outcome in known_outcomes else "unreported"
        code = raw.get("verifyCode")
        if type(code) is int and code in VERIFY_CATEGORIES:
            record.update(verifyCode=code, verifyCategory=VERIFY_CATEGORIES[code])
    print(json.dumps(record), flush=True)
    if response.returncode or record.get("outcome") != "verified" or not all(
        record.get(flag) is True for flag in ("strictX509", "certificateRequired", "hostnameChecked", "fixtureCaLoaded")
    ):
        raise StageQualificationError("The fixture HTTPS preflight did not verify.")


def await_owner(root, supervisor):
    end = time.monotonic() + 190
    filename = root / "update-control/owner.json"
    while time.monotonic() < end and supervisor.poll() is None:
        try:
            value = read(filename)
        except FileNotFoundError:
            time.sleep(0.2)
            continue
        assert value["release"] == CURRENT and value["schemaVersion"] == 1
        assert re.fullmatch(r"[a-f0-9-]{36}", value["supervisorId"])
        assert type(value["gatewayPid"]) is int and value["gatewayPid"] > 0
        assert value["gatewayPid"] != supervisor.pid
        return value
    raise RuntimeError("The previous version did not publish its installed Gateway ownership receipt.")


class GatewayLifetime:
    def __init__(self, pid):
        self.windows = ctypes.WinDLL("kernel32", use_last_error=True)
        self.windows.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        self.windows.OpenProcess.restype = wintypes.HANDLE
        self.windows.GetProcessTimes.argtypes = [wintypes.HANDLE, *([ctypes.POINTER(wintypes.FILETIME)] * 4)]
        self.windows.GetProcessTimes.restype = wintypes.BOOL
        self.windows.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
        self.windows.GetExitCodeProcess.restype = wintypes.BOOL
        self.windows.CloseHandle.argtypes = [wintypes.HANDLE]
        self.handle = self.windows.OpenProcess(0x1000, False, pid)
        if not self.handle:
            raise RuntimeError("Could not retain a read-only owned Gateway process handle.")

    def times(self):
        creation, exit_time, kernel, user = (wintypes.FILETIME() for _ in range(4))
        assert self.windows.GetProcessTimes(self.handle, *map(ctypes.byref, (creation, exit_time, kernel, user)))
        return tuple((value.dwHighDateTime << 32) + value.dwLowDateTime for value in (creation, exit_time))

    def exit_code(self):
        result = wintypes.DWORD()
        assert self.windows.GetExitCodeProcess(self.handle, ctypes.byref(result))
        return result.value

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.windows.CloseHandle(self.handle)


def retire(root, supervisor, native):
    owner_file = root / "update-control/owner.json"
    if supervisor.poll() is not None:
        return supervisor.returncode == 0 and not owner_file.exists()
    owner = read(owner_file)
    version = (root / "current").read_text(encoding="ascii").strip()
    assert version in {CURRENT, SUCCESSOR} and owner["release"] == version
    release = root / "releases" / version
    environment, command = native(release)
    helper = release / "bootstrap/gateway_handoff.mjs"
    assert sha_file(helper) == read(release / "release-manifest.json")["files"]["bootstrap/gateway_handoff.mjs"]
    pid = owner["gatewayPid"]
    with GatewayLifetime(pid) as lifetime:
        for delay in (20, 20, 0):
            assert supervisor.poll() is None and read(owner_file) == owner
            status = json.loads(checked([command[0], helper, pid], root / "state", environment, 55))
            if status.get("status") == "committed":
                return (status["pid"] == pid and supervisor.wait(timeout=60) == 0 and lifetime.exit_code() == 0
                        and not owner_file.exists())
            if status.get("status") != "busy" or status.get("reason") not in {"active-work", "gateway-draining"}:
                return False
            if delay:
                time.sleep(delay)
    return False


def run_case(args, scratch):
    root = scratch / "native"
    root.mkdir()
    cache = root / "downloads"
    assert args.cache.is_dir() and args.cache.name.endswith("-runtime-cache")
    assert args.cache.resolve(strict=True).is_relative_to(scratch.parent)
    assert not any(file.is_symlink() or file.is_junction() for file in args.cache.rglob("*"))
    portable_python = args.cache / PYTHON_ARCHIVE_NAME
    assert portable_python.is_file() and sha_file(portable_python) == PYTHON_ARCHIVE_SHA256, (
        "The closed update proxy requires a verified portable Python cache entry."
    )
    shutil.copytree(args.cache, cache)
    env = owned_environment(scratch)
    successor_assets = scratch / "cc-l135-successor"
    with canonical_payload(args.assets) as (payload, manifest, _, _):
        successor_attestation = prepare_fixture_successor(payload, manifest, args.source, successor_assets)

    before_filename = SETUP_TEMPLATE.format(CURRENT)
    before_installer = scratch / before_filename
    with canonical_assets(args.assets) as assets, assets.open(before_filename) as source, before_installer.open("xb") as out:
        shutil.copyfileobj(source, out, length=1024 * 1024)

    with release_fixture(scratch, env, successor_assets, SUCCESSOR, SETUP_TEMPLATE.format(SUCCESSOR)) as (child_env, traffic):
        print("Install the exact predecessor in a disposable profile.", flush=True)
        checked([before_installer, "--quiet", "--no-launch", "--install-root", root, "--cache-dir", cache],
                scratch, child_env, 900)
        prior = root / "releases" / CURRENT
        launcher = module("fixture_install_launcher", prior / "launcher.py")
        assert sha_file(prior / "release-manifest.json") == MANIFEST
        assert sha_file(prior / "python/python.exe") == PYTHON and sha_file(prior / "node/node.exe") == NODE
        assert (root / "current").read_text(encoding="ascii").strip() == CURRENT

        def native(release):
            _, environment, command = launcher.native_environment(root, release)
            keys = {"OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH", "OPENCLAW_PROFILE",
                    "CHAINCHAT_PLUGIN_DIR", "CHAINCHAT_UI_DIR", "CHAINCHAT_PYTHON", "CHAINCHAT_RELEASE"}
            paths = [release / "node", release / "python", child_env["PATH"]]
            return {**child_env, **{key: environment[key] for key in keys},
                    "PATH": os.pathsep.join(map(str, paths))}, command

        prior_manifest = read(prior / "release-manifest.json")
        module("fixture_install_validator", prior / "install.py").verify_installed_openclaw(prior, prior_manifest)
        state = root / "state"
        config = launcher.own_config(state)
        initial = read(config)
        initial["cron"] = {"enabled": False}
        initial["models"] = {"mode": "replace", "catalogRefresh": {"enabled": False}}
        initial["plugins"]["allow"] = ["chainchat"]
        initial["plugins"]["slots"] = {"memory": "none"}
        config.write_text(json.dumps(initial), encoding="utf-8")
        seed = scratch / "seed"
        seed.mkdir()
        python = prior / "python/python.exe"
        skill = prior / "chainchat/skill/proof-of-interaction"
        shutil.copytree(skill / "registry", seed / "registry")
        checked([python, "-I", "-B", skill / "timechain.py", "init", "--name", "Managed update fixture", "--root", seed],
                scratch, child_env, 45)
        checked([python, "-I", "-B", prior / "import-timechain.py", "--source", seed,
                 "--state-dir", state, "--agent", "handoff"], scratch, child_env, 45)
        chain = state / "chainchat/agents/agent-handoff"
        before_chain, before_seed, config_hash = fingerprint(chain), fingerprint(seed), sha_file(config)
        assert before_chain["chain/rings.jsonl"] == before_seed["chain/rings.jsonl"]

        environment, _ = native(prior)
        verify_fixture_https(python, scratch, environment)
        print("Stage the compatible successor through the installed update launcher.", flush=True)
        staged = stage_command(
            [python, "-I", "-B", prior / "launcher.py", "--root", root, "--stage-update", SUCCESSOR],
            root, environment, traffic, SETUP_TEMPLATE.format(SUCCESSOR), 1_100,
        )
        assert staged["staged"] is True and staged["version"] == SUCCESSOR
        successor = root / "releases" / SUCCESSOR
        assert sha_file(successor / "release-manifest.json") == successor_attestation["successorInstalledManifestSha256"]
        assert sha_file(successor / "node/node.exe") == NODE and sha_file(successor / "python/python.exe") == PYTHON
        assert (root / "current").read_text(encoding="ascii").strip() == CURRENT

        print("Confirm Apply in the installed browser and verify the replacement.", flush=True)
        with (scratch / "owned-gateway.log").open("wb") as log:
            supervisor = None
            phase = "predecessor-process-launch"
            try:
                supervisor = subprocess.Popen([str(python), "-I", "-B", str(prior / "launcher.py"),
                                               "--root", str(root), "--supervise-gateway", CURRENT],
                                              env=child_env, cwd=root, stdin=subprocess.DEVNULL,
                                              stdout=log, stderr=log)
                phase = "predecessor-process-ownership"
                owner = await_owner(root, supervisor)
                with GatewayLifetime(owner["gatewayPid"]) as predecessor:
                    driver = Path(__file__).with_name("installed-apply.mjs")
                    phase = "browser-driver"
                    result = browser_command([prior / "node/node.exe", driver, root, args.playwright, args.chromium],
                                             root, environment, 500)
                    phase = "serial-replacement-proof"
                    assert result["originalPid"] == owner["gatewayPid"] and result["source"] == SOURCE
                    assert result["oneApply"] and result["reconciledAfterReconnect"] and result["nativeReadyAndServing"]
                    assert result["packagedOwnerHandoff"] is True
                    with GatewayLifetime(result["successorPid"]) as replacement:
                        _, exit_time = predecessor.times()
                        creation, _ = replacement.times()
                        assert predecessor.exit_code() == 0 and 0 < exit_time <= creation
                phase = "state-and-proxy-preservation"
                assert (fingerprint(chain), fingerprint(seed), sha_file(config)) == (before_chain, before_seed, config_hash)
                assert all(traffic[name] == 1 for name in (SETUP_TEMPLATE.format(SUCCESSOR),
                           SETUP_TEMPLATE.format(SUCCESSOR) + ".sha256", "installers-manifest.json"))
                assert traffic["metadata"] >= 2 and traffic["denied"] == 0
                phase = "owned-gateway-retirement"
                assert retire(root, supervisor, native)
                print(json.dumps({"exactIntegratedL135": True, "stage": "native launcher", "oneApply": True,
                                  "serialProcessHandoff": True, "reconnectStatus": True, "poiReady": True,
                                  "timechainAndConfigPreserved": True, "cleanRetirement": True, "source": SOURCE}))
            except StageQualificationError:
                raise
            except Exception as error:
                reason = ("assertion" if isinstance(error, AssertionError) else
                          "timeout" if isinstance(error, subprocess.TimeoutExpired) else
                          "process-error" if isinstance(error, (OSError, subprocess.CalledProcessError)) else
                          "invalid-json" if isinstance(error, json.JSONDecodeError) else "unclassified")
                print(json.dumps({"phase": phase, "outcome": "failed", "reason": reason}), flush=True)
                raise StageQualificationError("The installed managed-update acceptance failed after staging.") from None
            finally:
                preserving_failure = sys.exc_info()[0] is not None
                if supervisor is not None and supervisor.poll() is None:
                    # Only the Popen-owned supervisor of this fresh fixture is eligible for failure cleanup.
                    executable = Path(os.environ["SystemRoot"]) / "System32/taskkill.exe"
                    cleanup = "terminated"
                    try:
                        subprocess.run([str(executable), "/PID", str(supervisor.pid), "/T", "/F"], cwd=scratch,
                                       env=child_env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20)
                        supervisor.wait(timeout=20)
                    except subprocess.TimeoutExpired:
                        cleanup = "timeout"
                    except OSError:
                        cleanup = "process-error"
                    print(json.dumps({"phase": "owned-supervisor-cleanup", "outcome": cleanup}), flush=True)
                    if cleanup != "terminated" and not preserving_failure:
                        raise StageQualificationError("The owned Gateway supervisor cleanup failed.") from None


def main():
    assert os.name == "nt" and os.environ.get("GITHUB_ACTIONS") == "true"
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("source", "assets", "cache", "playwright", "chromium"):
        parser.add_argument("--" + name, type=lambda value: Path(value).resolve(strict=True), required=True)
    args = parser.parse_args()
    temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    assert shutil.disk_usage(temp).free >= 4 * 1024**3, "The fixture needs four GiB of disposable scratch space."
    owned = tempfile.TemporaryDirectory(prefix="cc-l135-", dir=temp)
    try:
        run_case(args, Path(owned.name))
    finally:
        preserving_failure = sys.exc_info()[0] is not None
        try:
            owned.cleanup()
        except OSError:
            print(json.dumps({"phase": "owned-scratch-cleanup", "outcome": "filesystem-error"}), flush=True)
            if not preserving_failure:
                raise StageQualificationError("The owned managed-update scratch cleanup failed.") from None


if __name__ == "__main__":
    try:
        main()
    except StageQualificationError as error:
        raise SystemExit(str(error)) from None
