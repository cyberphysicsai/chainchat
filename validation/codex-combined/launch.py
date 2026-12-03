"""Qualify the admitted ChainChat installer and stock local Codex stdio catalog."""

from datetime import datetime, timezone
import hashlib
from importlib import util
import json
import os
from pathlib import Path, PurePosixPath
import platform
from queue import Empty, Queue
import re
import runpy
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
from threading import Thread


HERE = Path(__file__).resolve().parent
SOURCE = "823e60fcb418a5edbb139d0f3b54ae087a865ac4"
REF = "refs/heads/codex-validation-native-l43-codex-stdio-823e60fc"
INSTALLER_SHA = "38dc68b29b743054e179c3c631cd4ef82a16664403e117365807b5927f534a60"
NODE_SHA = "f5109dc868ec38703ad8f305e0aceece717cb60d4889873f434017af4e96cccb"
CODEX_SHA = "3f42b12274b353ecb3ec555e6c8d0a43f6c6cb29c3a546179bc12dee4855deb6"
CODEX_FORWARDER = b'@echo off\r\n"%~dp0\\codex.exe" %*\r\n'
PACKAGE_PINS = {
    "codex-2026.11.13.tgz": (
        "2b328d9a638bb6bbef6646fde355a8be5903801d04c4d38f9e2c863f2ac3eb3a395aa7b751375703757b71cb63f77f7fac8a679a7cd10e920d5a606b56a43207",
        202, 4409969,
    ),
    "smol-toml-1.9.1.tgz": (
        "8fb5b23dd7f4089a2eb4cccca0f2c5fdb5571ed299213f516f87867846d6c3c5f6b79a22ae33e0a4bf8ea5a10d66b20b61a5ea6309d51feaa053055b97ea5425",
        19, 140039,
    ),
}
DRIVER_STAGES = {
    "package-and-environment", "stock-configured-launch", "verify-native-membership", "stock-initialize",
    "first-native-page", "second-native-page", "stock-preview-and-projection", "stock-graceful-close",
}


class FixtureFailure(Exception):
    pass


def need(condition, label):
    if not condition:
        raise FixtureFailure(label)


def digest(path, algorithm="sha256"):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, algorithm).hexdigest()


def plain_file(path):
    need(path.is_file() and path.resolve(strict=True) == path and
         not path.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT, "canonical-fixture-file")
    return path


def load(path, name):
    spec = util.spec_from_file_location(name, plain_file(path))
    need(spec and spec.loader, "fixture-module")
    module = util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def hosted_arguments():
    need(os.name == "nt" and platform.machine().upper() in {"AMD64", "X86_64"} and
         os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted" and
         os.environ.get("RUNNER_OS") == "Windows" and os.environ.get("GITHUB_REPOSITORY") == "cyberphysicsai/chainchat" and
         os.environ.get("GITHUB_REF") == REF and re.fullmatch(r"[0-9]+", os.environ.get("GITHUB_RUN_ID", "")),
         "github-hosted-windows-required")
    need(len(sys.argv) == 4, "fixture-input-arguments")
    source, assets, npm = (Path(x).resolve(strict=True) for x in sys.argv[1:])
    runner_temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    need(assets == runner_temp / "cc-claude-823e60fc-assets" and npm == runner_temp / "cc-l43-codex-npm" and
         all(path.is_dir() and not path.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT
             for path in (runner_temp, assets, npm)), "hosted-input-custody")
    return source, assets, npm, runner_temp


def unpack(archive, dest):
    expected_hash, count, size = PACKAGE_PINS[archive.name]
    need(digest(plain_file(archive), "sha512") == expected_hash, "npm-package-integrity")
    with tarfile.open(archive, mode="r:gz") as bundle:
        members = bundle.getmembers()
        need(len(members) == count and sum(member.size for member in members) == size, "npm-package-dimensions")
        seen = set()
        for member in members:
            parts = PurePosixPath(member.name).parts
            need(member.isfile() and len(parts) >= 2 and parts[0] == "package" and "/".join(parts) == member.name
                 and all(re.fullmatch(r"[a-zA-Z0-9@._-]+", part) and part not in (".", "..") for part in parts)
                 and member.name.casefold() not in seen, "npm-package-member")
            seen.add(member.name.casefold())
            target = dest.joinpath(*parts[1:])
            need(target.resolve().is_relative_to(dest), "npm-package-member-path")
            target.parent.mkdir(parents=True, exist_ok=True)
            with bundle.extractfile(member) as stream, target.open("xb") as output:
                shutil.copyfileobj(stream, output)


def install_candidate(source, assets, scratch, environment):
    verifier = plain_file(HERE.parent / "verify-windows-artifact.py")
    source_check = plain_file(HERE.parent / "verify-source.py")
    need(digest(verifier) == "f2dbbae75e26d77aced4af7ddfc89bdac4db2260a2fef4e7a70845b1bcbd1614" and
         digest(source_check) == "00839f7edf27fcec2a6a82ff6e30b003cab84c6f69cb3e25d76e1218380c7459",
         "windows-artifact-verifier-pin")
    subprocess.run([sys.executable, "-I", "-B", str(source_check), str(source)],
                   check=True, timeout=60, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    artifact = runpy.run_path(str(verifier))
    installer, manifest, receipt = artifact["read_artifact"](assets)
    need(receipt["source"] == SOURCE and receipt["installerSha256"] == INSTALLER_SHA and
         json.loads(plain_file(assets / "windows-qualification-receipt.json").read_bytes()) == receipt,
         "windows-artifact-identity")
    install_root, cache = scratch / "native", scratch / "install-cache"
    need(len(str(install_root)) <= 100, "installer-root-length")
    cache.mkdir()
    flags = {"cwd": scratch, "env": environment, "check": True,
             "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
    subprocess.run([str(installer), "--self-test"], timeout=90, **flags)
    subprocess.run([str(installer), "--quiet", "--no-launch", "--install-root", str(install_root),
                    "--cache-dir", str(cache)], timeout=1080, **flags)
    need(plain_file(install_root / "current").read_text(encoding="ascii").strip() == "2.0.3",
         "installed-version")
    release = install_root / "releases" / "2.0.3"
    manifest_path = plain_file(release / "release-manifest.json")
    installed = json.loads(manifest_path.read_bytes())
    need(installed["source"] == SOURCE and installed["openclaw"] == "2026.11.13" and
         installed["forkRuntime"] == manifest["forkRuntime"] and
         not (release / "windows-openclaw-runtime-patch.json").exists(), "installed-source-identity")
    implementation = plain_file(release / "install.py")
    need(digest(implementation) == installed["files"]["install.py"], "installed-verifier-identity")
    load(implementation, "qualified_installer_verifier").verify_installed_openclaw(release, installed)
    need(digest(plain_file(release / "node" / "node.exe")) == NODE_SHA, "installed-node-identity")
    return release, digest(manifest_path)


def prepare_state(native, scratch, system):
    writable = scratch / "writable"
    workspace, data, home = writable / "workspace", writable / "app-data", writable / "home"
    temp, openclaw, codex_home = writable / "temp", writable / "openclaw", writable / "codex-home"
    writable.mkdir()
    for directory in (workspace, data, home, temp, openclaw, codex_home):
        directory.mkdir()
    (codex_home / "config.toml").write_text(
        'approval_policy = "never"\nsandbox_mode = "read-only"\ncheck_for_update_on_startup = false\n'
        'cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n'
        '\n[features]\ntool_suggest = false\nrecommended_plugins = false\n'
        '\n[analytics]\nenabled = false\n'
        '\n[otel]\nexporter = "none"\nmetrics_exporter = "none"\ntrace_exporter = "none"\n',
        encoding="ascii",
    )
    managed = codex_home / "managed_config.toml"
    managed.write_bytes(b"")
    rollouts = [native.seed_rollout(codex_home, workspace, datetime(2026, 11, day, 12, tzinfo=timezone.utc))
                for day in (22, 21)]
    native_env = {
        "SystemRoot": str(system), "WINDIR": str(system), "SystemDrive": system.drive,
        "PATH": str(system / "System32"), "COMSPEC": str(system / "System32" / "cmd.exe"),
        "HOME": str(home), "USERPROFILE": str(home), "APPDATA": str(data), "LOCALAPPDATA": str(data),
        "TEMP": str(temp), "TMP": str(temp), "TMPDIR": str(temp), "RUST_LOG": "warn", "CODEX_HOME": str(codex_home),
        "CODEX_APP_SERVER_MANAGED_CONFIG_PATH": str(managed),
        "OPENCLAW_HOME": str(openclaw), "OPENCLAW_STATE_DIR": str(openclaw),
    }
    node_env = {**native_env, "NO_COLOR": "1", "NODE_DISABLE_COMPILE_CACHE": "1", "OPENCLAW_NO_AUTO_UPDATE": "1",
                "OPENCLAW_CONFIG_PATH": str(openclaw / "absent-config.json")}
    return codex_home, rollouts, native_env, node_env


def driver_frame(messages, expected, timeout):
    try:
        event, data = messages.get(timeout=timeout)
    except Empty:
        raise FixtureFailure(f"driver-{expected}-timeout") from None
    need(event == "frame", f"driver-{expected}-no-frame")
    try:
        value = json.loads(data)
    except (ValueError, RecursionError):
        raise FixtureFailure(f"driver-{expected}-frame") from None
    need(type(value) is dict, f"driver-{expected}-frame")
    stage = value.get("stage")
    if value.get("type") == "failed" and type(stage) is str and stage in DRIVER_STAGES:
        failure = FixtureFailure("driver-stage-failed")
        failure.driver_facts = {"stage": value["stage"], "assertion": value.get("assertion") is True}
        raise failure
    need(value.get("type") == expected, f"driver-{expected}-frame")
    return value


def verify_catalog(native, scope, system, scratch, binary, release, node_env):
    node = release / "node" / "node.exe"
    driver = plain_file(HERE / "catalog.mjs")
    firewall = plain_file(HERE / "firewall.ps1")
    need(digest(firewall) == "00133eb2c764ddf96477770a6b7530c5e9929b1ef53fc9d52962d332316e372f",
         "hosted-firewall-source-pin")
    args = [
        "--max-old-space-size=256", "--permission", "--allow-worker", "--allow-child-process",
        f"--allow-fs-read={scratch}", f"--allow-fs-read={driver}", str(driver), str(release),
    ]
    facts = {"stderrScanCapped": False, "stderrReadError": False, "stderrCategories": [],
             "stderrAccessDenials": [], "stderrStartupContexts": []}
    messages = Queue(maxsize=65)
    with (
        scope.JobObservations(node, binary, system) as observations,
        native.program_firewall(system, firewall, binary, scope.preserve_cleanup_failure) as verify_firewall,
    ):
        with scope.node_driver(node, args, scratch, node_env, verify_firewall, observations) as (
            job, driver_handle, driver_pid, stdin, stdout, stderr,
        ):
            out = Thread(target=native.drain_stdout, args=(stdout, messages, facts), daemon=True)
            err = Thread(target=native.drain_stderr, args=(stderr, facts, {
                "owned-fixture-root": scratch, "owned-runtime": release, "windows-system-root": system,
            }), daemon=True)
            out.start()
            err.start()
            try:
                started = driver_frame(messages, "native-started", 30)
                need(set(started) == {"type", "nativePid"}, "driver-unexpected-start-fields")
                with scope.verify_native_child(job, driver_pid, started["nativePid"], binary, observations) as native_handle:
                    verify_firewall()
                    accounting = scope.job_accounting(job)
                    need((accounting.active, accounting.total, accounting.terminated) == (2, 2, 0),
                         "exact-two-job-processes-before-initialize")
                    stdin.write(b"catalog-go\n")
                    stdin.close()
                    complete = driver_frame(messages, "catalog-complete", 60)
                    need(set(complete) == {"type", "pages", "version", "identityHomeReported",
                                          "promptInput", "stockGracefulClose", "stockHeadlessForwarder"} and
                         complete["pages"] == 2 and complete["stockHeadlessForwarder"] is True and
                         complete["version"] == "0.172.0" and type(complete["identityHomeReported"]) is bool and
                         complete["promptInput"] is False and complete["stockGracefulClose"] is True,
                         "driver-completion-shape")
                    scope.wait_for_success(native_handle)
                    scope.wait_for_success(driver_handle)
                    accounting = scope.job_accounting(job)
                    need((accounting.active, accounting.total, accounting.terminated) == (0, 2, 0),
                         "exact-two-job-processes-retired")
                    scope.job_process_ids(job, observations, "retired", exact=False)
                for reader in (out, err):
                    reader.join(timeout=3)
                    need(not reader.is_alive(), "fixture-stdio-drain")
                need(facts.get("stdoutFrameCount") == 2 and facts.get("stdoutTerminal") == "eof",
                     "unexpected-driver-output")
            except Exception as failure:
                failure.stdio_facts = {"stdoutFrameCount": facts.get("stdoutFrameCount", 0),
                                       "stderrCategories": facts.get("stderrCategories", []),
                                       "stderrBytesScanned": facts.get("stderrBytesScanned", 0)}
                raise
    return complete, observations.checkpoints


def main():
    source, assets, npm, runner_temp = hosted_arguments()
    reference = plain_file(HERE.parent / "codex-offline" / "verify.py")
    need(digest(reference) == "76f3308e8daa2c545243b279dca48c216f1d673f6d1b4f2ca31098d6f458cd4c",
         "stock-binary-qualification-oracle-pin")
    native = load(reference, "qualified_stock_codex_probe")
    scope = load(HERE / "job.py", "owned_catalog_job")
    system = Path(os.environ["SystemRoot"]).resolve(strict=True)
    scratch = Path(tempfile.mkdtemp(prefix="cc-l43-codex-offline-", dir=runner_temp))
    primary = None
    try:
        need(scratch.resolve(strict=True) == scratch and scratch.parent == runner_temp and
             re.fullmatch(r"cc-l43-codex-offline-[a-z0-9_]+", scratch.name), "fixture-scratch-custody")
        binary = scratch / "runtime" / "codex.exe"
        binary.parent.mkdir()
        need(native.archive_binary(plain_file(npm / native.ARCHIVE), binary) == CODEX_SHA, "native-binary-pin")
        forwarder = binary.with_suffix(".cmd")
        with forwarder.open("xb") as stream:
            stream.write(CODEX_FORWARDER)
        need(plain_file(forwarder).read_bytes() == CODEX_FORWARDER, "native-forwarder-bytes")
        unpack(npm / "codex-2026.11.13.tgz", scratch / "node_modules" / "@openclaw" / "codex")
        unpack(npm / "smol-toml-1.9.1.tgz", scratch / "node_modules" / "smol-toml")
        local_pin = plain_file(HERE / "plugin-files.json")
        need(digest(local_pin) == "4c1f2417b340c2e54bad2be348884d2b101c4e01bdc95869feb8b1b53a56c028",
             "official-codex-plugin-pin-file-identity")
        pins = json.loads(local_pin.read_bytes())
        need(pins["archive"] == "codex-2026.11.13.tgz" and len(pins["sha256Members"]) == 6,
             "official-codex-plugin-file-pins")
        shutil.copyfile(local_pin, scratch / "plugin-files.json")
        codex_home, rollouts, native_env, node_env = prepare_state(native, scratch, system)
        setup_home = scratch / "setup-home"
        setup_home.mkdir()
        setup_env = {**{key: native_env[key] for key in ("SystemRoot", "WINDIR", "SystemDrive", "PATH", "COMSPEC")},
                     **{key: str(setup_home) for key in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
                                                           "TEMP", "TMP", "TMPDIR")},
                     "CI": "1", "NO_COLOR": "1", "NODE_DISABLE_COMPILE_CACHE": "1"}
        setup_env["PATH"] = os.pathsep.join((str(system / "System32"), str(system)))
        release, manifest_sha = install_candidate(source, assets, scratch, setup_env)
        (scratch / "plan.json").write_text(json.dumps({
            "nodeEnv": node_env, "nativeEnv": native_env, "releaseManifestSha256": manifest_sha,
            "expected": [{"id": identifier, "path": str(rollout)} for identifier, rollout, _ in rollouts],
            "preview": native.PREVIEW,
        }), encoding="utf-8")
        completed, job_checkpoints = verify_catalog(native, scope, system, scratch, binary, release, node_env)
        need(all(plain_file(path).read_bytes() == original for _, path, original in rollouts), "rollout-bytes-changed")
        need(not (codex_home / "auth.json").exists() and not (codex_home / ".credentials.json").exists(),
             "unexpected-credential-file")
        need(digest(plain_file(binary)) == CODEX_SHA, "native-binary-changed")
        need(plain_file(forwarder).read_bytes() == CODEX_FORWARDER, "native-forwarder-changed")
    except BaseException as failure:
        primary = failure
        raise
    finally:
        failures = (primary, *getattr(primary, "cleanup_failures", ()))
        if not any(getattr(failure, "codex_exit_unverified", False) for failure in failures):
            try:
                need(scratch.resolve(strict=True) == scratch and scratch.parent == runner_temp and
                     not scratch.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT, "cleanup-scratch-custody")
                shutil.rmtree(scratch)
                need(not scratch.exists(), "scratch-retirement")
            except Exception as failure:
                scope.preserve_cleanup_failure(primary, failure)
    print(json.dumps({"exactInstalledOpenClawCodexStdio": True, "installerSource": SOURCE,
                      "pluginVersion": "2026.11.13", "codexVersion": completed["version"], "nativeSha256": CODEX_SHA,
                      "exactNativeImageAndJobMembersBeforeInitialize": True, "jobProcesses": 2, "jobMemoryMiB": 768,
                      "stockHeadlessForwarder": completed["stockHeadlessForwarder"],
                      "remainingJobProcesses": 0, "syntheticRolloutsUnchanged": True, "nativeCatalogPages": 2,
                      "stockCatalogPreviewAndProjection": True, "nativeHomeReported": completed["identityHomeReported"],
                      "directProgramFirewallRulesRemoved": 2, "scratchRemoved": True,
                      "jobCheckpoints": job_checkpoints}), flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        membership = getattr(error, "membership", None)
        label = str(error) if isinstance(error, FixtureFailure) or membership else getattr(error, "strerror", None)
        if not isinstance(label, str) or not re.fullmatch(r"[a-z][a-z0-9-]{1,80}", label):
            label = "fixture-failure"
        print(json.dumps({"exactInstalledOpenClawCodexStdio": False, "failure": label,
                          "windowsError": getattr(error, "winerror", None) or getattr(error, "errno", None),
                          "jobMembership": membership,
                          "jobCheckpoints": getattr(error, "job_checkpoints", None),
                          "driver": getattr(error, "driver_facts", None),
                          "stdio": getattr(error, "stdio_facts", None),
                          "firewall": getattr(error, "firewall_diagnostics", None),
                          "cleanupFailures": [
                              {"exitUnverified": bool(getattr(item, "codex_exit_unverified", False)),
                               "firewall": getattr(item, "firewall_diagnostics", None)}
                              for item in getattr(error, "cleanup_failures", ())[:4]
                          ]}), file=sys.stderr)
        raise SystemExit(1)
