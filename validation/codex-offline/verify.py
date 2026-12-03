"""Read a stock Windows Codex catalog inside an offline hosted AppContainer."""

import base64
from contextlib import contextmanager, ExitStack
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path, PureWindowsPath
import platform
from queue import Empty, Full, Queue
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
from threading import Thread
from time import monotonic
from uuid import uuid4


ARCHIVE = "codex-0.172.0-win32-x64.tgz"
INTEGRITY = "sha512-48pULjlTwpBZ/TfbOnpnmloHaTQAYELbaiKHEX7qmrtLFIcnPigaNN3omyetPdAuvrRXrmNFRlKfvQme19ZmRA=="
MEMBER = "package/vendor/x86_64-pc-windows-msvc/bin/codex.exe"
VERSION = "0.172.0"
PREVIEW = "Synthetic offline catalog checkpoint."
FRAME_LIMIT = 131072
STDERR_LIMIT = 65536
DENIAL_LIMIT = 8
STATE_PREFIX = "cc-l43-state-"
DENIAL_WORDS = re.compile(r"\b(?:access is denied|access denied|permission denied|permissiondenied|os error 5)\b")
STARTUP_CONTEXTS = {
    "codex-home-metadata": ("failed to read codex_home",),
    "codex-home-canonicalize": ("failed to canonicalize codex_home",),
    "arg0-alias-preparation": ("could not create path aliases", "could not update path"),
    "arg0-stale-cleanup": ("failed to clean up stale arg0 temp dirs",),
    "config-load": ("error loading default config", "configuration is unavailable", "managed configuration",
                    "error loading config", "error reading config"),
    "sqlite-state-runtime": ("failed to initialize sqlite state runtime",),
    "installation-id": ("installation_id", "installation id"),
    "app-server-stdio": ("failed to initialize in-process app-server", "failed to start stdio", "stdio connection"),
}
STDERR_CATEGORIES = {
    "filesystem-access": (b"access is denied", b"permission denied", b"access denied", b"os error 5"),
    "file-not-found": (b"file not found", b"cannot find the path", b"os error 2", b"os error 3"),
    "configuration": (b"config.toml", b"configuration error", b"invalid config", b"managed config"),
    "sqlite": (b"sqlite", b"database is locked", b"unable to open database"),
    "stdio": (b"stdio", b"stdin", b"stdout", b"broken pipe", b"invalid handle"),
    "spawn-or-sandbox": (b"spawn", b"createprocess", b"exec server", b"appcontainer", b"sandbox"),
    "network": (b"socket", b"network", b"connect failure", b"dns"),
    "native-panic": (b"panicked at", b"fatal runtime error"),
}
NTSTATUS_CATEGORIES = {
    0xC0000005: "access-violation", 0xC0000017: "out-of-memory", 0xC0000022: "access-denied",
    0xC000007B: "invalid-image-form", 0xC000012D: "memory-commit-limit", 0xC0000135: "dll-not-found",
    0xC000013A: "control-interrupt", 0xC0000142: "dll-initialization-failed",
}


class CheckFailed(Exception):
    pass


def need(condition, reason):
    if not condition:
        raise CheckFailed(reason)


def archive_binary(archive, target):
    with archive.open("rb") as stream:
        sri = "sha512-" + base64.b64encode(hashlib.file_digest(stream, "sha512").digest()).decode("ascii")
    need(archive.stat().st_size == 196154811 and sri == INTEGRITY, "artifact-integrity")
    found = False
    with tarfile.open(archive, mode="r|gz") as bundle:
        for member in bundle:
            if member.name != MEMBER:
                continue
            need(not found and member.isfile() and 0 < member.size < 512 * 1024 * 1024, "native-member")
            source = bundle.extractfile(member)
            need(source is not None, "native-member-read")
            with source, target.open("xb") as output:
                shutil.copyfileobj(source, output, 1024 * 1024)
            need(target.stat().st_size == member.size, "native-member-size")
            found = True
    need(found and target.resolve(strict=True) == target, "native-member-missing")
    with target.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def seed_rollout(codex_home, workspace, instant):
    thread = str(uuid4())
    timestamp = instant.isoformat(timespec="seconds").replace("+00:00", "Z")
    day = codex_home / "sessions" / instant.strftime("%Y") / instant.strftime("%m") / instant.strftime("%d")
    day.mkdir(parents=True, exist_ok=True)
    path = day / f"rollout-{instant.strftime('%Y-%m-%dT%H-%M-%S')}-{thread}.jsonl"
    # Shape from Codex 0.172.0's distributed thread-list test helpers.
    items = [
        ("session_meta", {"id": thread, "session_id": thread, "timestamp": timestamp,
                          "cwd": str(workspace), "originator": "codex", "cli_version": VERSION,
                          "account_scoped": False, "attached_thread": False, "source": "cli",
                          "selected_capability_roots": [], "model_provider": "openai"}),
        ("response_item", {"type": "message", "role": "user", "content": [{"type": "input_text", "text": PREVIEW}]}),
        ("event_msg", {"type": "user_message", "message": PREVIEW, "kind": "plain"}),
    ]
    with path.open("x", encoding="utf-8", newline="\n") as output:
        for kind, payload in items:
            output.write(json.dumps({"timestamp": timestamp, "type": kind, "payload": payload}) + "\n")
    os.utime(path, (instant.timestamp(), instant.timestamp()))
    return thread, path, path.read_bytes()


def plain_local_directory(path):
    need(path.is_absolute() and re.fullmatch(r"[A-Za-z]:", path.drive) and ".." not in path.parts,
         "local-directory-path")
    for part in (*reversed(path.parents), path):
        info = part.lstat()
        need(stat.S_ISDIR(info.st_mode) and not info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT,
             "local-directory-reparse")
    need(path.resolve(strict=True) == path, "local-directory-canonical")
    return info


def profile_path_shape(path, local_appdata, profile_name, sid):
    packages = local_appdata / "Packages"
    if ".." in path.parts or not path.is_relative_to(packages):
        return False
    parts = path.relative_to(packages).parts
    return (len(parts) in (1, 2) and parts[0].casefold() in {profile_name.casefold(), sid.casefold()}
            and (len(parts) == 1 or parts[1].casefold() == "ac"))


def appcontainer_storage(folder, local_appdata, profile_name, sid):
    path = PureWindowsPath(folder)
    need(profile_path_shape(path, local_appdata, profile_name, sid), "appcontainer-folder-custody")
    result = Path(path)
    plain_local_directory(result)
    return result


@contextmanager
def appcontainer_state(storage, preserve_cleanup_failure):
    state = Path(tempfile.mkdtemp(prefix=STATE_PREFIX, dir=storage))
    primary = None
    identity = None
    try:
        need(state.parent == storage and state.name.startswith(STATE_PREFIX), "appcontainer-state-custody")
        info = plain_local_directory(state)
        need(info.st_ino != 0, "appcontainer-state-identity")
        identity = (info.st_dev, info.st_ino)
        yield state
    except BaseException as failure:
        primary = failure
        raise
    finally:
        # The contained process has exited before this context closes.
        try:
            need(identity is not None, "appcontainer-state-unverified-cleanup")
            info = plain_local_directory(state)
            need((info.st_dev, info.st_ino) == identity, "appcontainer-state-replaced")
            shutil.rmtree(state)
            need(not os.path.lexists(state), "appcontainer-state-cleanup")
        except BaseException as failure:
            preserve_cleanup_failure(primary, failure)


def access(system, scratch, runtime, writable, storage, sid):
    need(re.fullmatch(r"S-1-15-2(?:-\d+){7}", sid), "appcontainer-sid-shape")
    need(runtime == scratch / "runtime" and writable.parent == storage and
         writable.name.startswith(STATE_PREFIX), "acl-custody")
    tool = str(system / "System32" / "icacls.exe")
    for target, flags in ((scratch, ["/grant:r", f"*{sid}:(RX)"]),
                          (runtime, ["/grant:r", f"*{sid}:(OI)(CI)(RX)", "/T"]),
                          (writable, ["/grant:r", f"*{sid}:(OI)(CI)(M)", "/T"]),
                          (writable, ["/setintegritylevel", "(OI)(CI)L", "/T"])):
        plain_local_directory(target)
        result = subprocess.run([tool, str(target), *flags], cwd=scratch, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, timeout=15, check=False)
        need(result.returncode == 0, "scratch-acl")


def inspect_network_policy(system):
    # Read only. Fail before creating an AppContainer if the host has disabled its network policy.
    powershell = system / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe"
    query = "$ErrorActionPreference='Stop'; if ((Get-Service BFE).Status -ne 'Running' -or (Get-Service MpsSvc).Status -ne 'Running') { exit 1 }; $profiles=@(Get-NetFirewallProfile -PolicyStore ActiveStore); if ($profiles.Count -ne 3 -or @($profiles | Where-Object { [string]$_.Enabled -ne 'True' }).Count -ne 0) { exit 2 }"
    result = subprocess.run([str(powershell), "-NoProfile", "-NonInteractive", "-Command", query],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20, check=False)
    need(result.returncode == 0, "windows-network-policy")


def drain_stdout(pipe, messages, facts):
    frames = 0
    terminal = "eof"
    try:
        while frame := pipe.readline(FRAME_LIMIT + 1):
            frames += 1
            if len(frame) > FRAME_LIMIT:
                terminal = "frame-size-limit"
                return
            if frames > 64:
                terminal = "frame-count-limit"
                return
            messages.put_nowait(("frame", frame))
    except Full:
        terminal = "queue-limit"
    except OSError:
        terminal = "read-error"
    finally:
        facts["stdoutTerminal"] = terminal
        facts["stdoutFrameCount"] = frames
        try:
            messages.put_nowait((terminal, None))
        except Full:
            pass


def normalize_log_path(value):
    return re.sub(r"/+", "/", value.casefold().replace("\\", "/"))


def classify_denial_paths(line, known_paths):
    normalized = normalize_log_path(line)
    matches = {}
    for path_class, path in known_paths.items():
        literal = normalize_log_path(str(path))
        for result in re.finditer(r"(?<![\w:])" + re.escape(literal) + r"(?=$|[/\s\"'<>),}:;\]])", normalized):
            match = matches.get(result.start())
            if match is None or len(literal) > match[0]:
                matches[result.start()] = (len(literal), path_class)
    if not matches and re.search(r"(?<![\w:])[a-z]:/", normalized):
        return ["unclassified-windows-path"]
    return sorted({path_class for _, path_class in matches.values()})


def stderr_summary(captured, known_paths):
    folded = captured.lower()
    plain = re.sub(r"\x1b\[[0-9;]*m", "", captured.decode("utf-8", errors="replace")).casefold()
    reported = []
    total = 0
    for line in plain.splitlines():
        if not DENIAL_WORDS.search(line):
            continue
        total += 1
        if len(reported) >= DENIAL_LIMIT:
            continue
        header = line.lstrip()
        severity = "warning" if header.startswith("warning:") else "error" if header.startswith("error:") else "detail"
        contexts = [name for name, patterns in STARTUP_CONTEXTS.items() if any(pattern in line for pattern in patterns)]
        reported.append({"level": severity, "contexts": contexts, "pathClasses": classify_denial_paths(line, known_paths)})
    return {
        "stderrCategories": sorted(name for name, patterns in STDERR_CATEGORIES.items() if any(pattern in folded for pattern in patterns)),
        "stderrStartupContexts": [name for name, patterns in STARTUP_CONTEXTS.items() if any(pattern in plain for pattern in patterns)],
        "stderrAccessDenials": reported,
        "stderrAccessDenialsCapped": total > DENIAL_LIMIT,
    }


def drain_stderr(pipe, facts, known_paths):
    captured = bytearray()
    try:
        while chunk := pipe.read(8192):
            remaining = STDERR_LIMIT - len(captured)
            if remaining == 0:
                facts["stderrScanCapped"] = True
                continue
            captured.extend(chunk[:remaining])
            facts["stderrScanCapped"] = facts["stderrScanCapped"] or len(chunk) > remaining
    except OSError:
        facts["stderrReadError"] = True
    finally:
        facts["stderrBytesScanned"] = len(captured)
        facts.update(stderr_summary(captured, known_paths))


def write_message(pipe, method, request_id=None, params=None):
    need(method in {"initialize", "initialized", "thread/list"}, "unexpected-request")
    envelope = {"method": method}
    if request_id is not None:
        envelope["id"] = request_id
    if params is not None:
        envelope["params"] = params
    data = (json.dumps(envelope) + "\n").encode("utf-8")
    need(len(data) < 4096 and pipe.write(data) == len(data), "stdio-write")


def read_result(messages, expected_id, stage, facts):
    deadline = monotonic() + 25
    while deadline > monotonic():
        try:
            kind, raw = messages.get(timeout=max(0.01, deadline - monotonic()))
        except Empty as error:
            raise CheckFailed(f"{stage}-rpc-deadline") from error
        need(kind == "frame", f"{stage}-stdout-{kind}")
        try:
            value = json.loads(raw)
        except (ValueError, UnicodeError) as error:
            raise CheckFailed(f"{stage}-invalid-json") from error
        need(isinstance(value, dict), f"{stage}-rpc-envelope")
        if "id" not in value:
            continue  # Notifications do not expand the fixture's method inventory.
        need("method" not in value, f"{stage}-unexpected-server-request")
        need(type(value["id"]) is int and value["id"] == expected_id, f"{stage}-unexpected-reply-id")
        if isinstance(value.get("error"), dict):
            code = value["error"].get("code")
            if type(code) is int and -65536 < code < 65536:
                facts["nativeRpcErrorCode"] = code
            raise CheckFailed(f"{stage}-rpc-error")
        need(isinstance(value.get("result"), dict), f"{stage}-rpc-result")
        return value["result"]
    raise CheckFailed(f"{stage}-rpc-deadline")


def protocol(stdin, messages, codex_home, workspace, expected, facts):
    facts["rpcStage"] = "initialize"
    write_message(stdin, "initialize", 1, {"clientInfo": {
        "name": "chainchat-offline-catalog-fixture", "title": "ChainChat offline catalog fixture", "version": "1.0.0",
    }, "capabilities": {"experimentalApi": True}})
    initialized = read_result(messages, 1, "initialize", facts)
    need(VERSION in initialized.get("userAgent", ""), "app-server-version")
    if "codexHome" in initialized:
        need(Path(initialized["codexHome"]).resolve(strict=True) == codex_home, "app-server-home")
    write_message(stdin, "initialized")

    query = {"archived": False, "limit": 1, "modelProviders": ["openai"], "sourceKinds": ["cli"],
             "sortKey": "created_at", "sortDirection": "desc", "useStateDbOnly": False}
    facts["rpcStage"] = "first-page"
    write_message(stdin, "thread/list", 2, query)
    first = read_result(messages, 2, "first-page", facts)
    cursor = first.get("nextCursor")
    need(isinstance(cursor, str) and 0 < len(cursor) <= 2048, "thread-cursor")
    facts["rpcStage"] = "second-page"
    write_message(stdin, "thread/list", 3, {**query, "cursor": cursor})
    second = read_result(messages, 3, "second-page", facts)
    need(not second.get("nextCursor"), "thread-cursor-end")
    for page, (identifier, rollout, _) in zip((first, second), expected, strict=True):
        rows = page.get("data")
        need(isinstance(rows, list) and len(rows) == 1 and isinstance(rows[0], dict), "thread-row-count")
        row = rows[0]
        need(row.get("id") == identifier and row.get("source") == "cli" and row.get("preview") == PREVIEW,
             "thread-row-identity")
        need(Path(row.get("cwd", "")).resolve(strict=True) == workspace and
             Path(row.get("path", "")).resolve(strict=True) == rollout, "thread-row-custody")
    stdin.close()
    facts["rpcStage"] = "shutdown"


def main():
    need(os.name == "nt" and platform.machine().upper() in {"AMD64", "X86_64"} and
         os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted" and
         os.environ.get("RUNNER_OS") == "Windows", "github-hosted-windows-required")
    need(len(sys.argv) == 2, "archive-input-argument")
    helper = Path(__file__).resolve().with_name("windows_appcontainer.py")
    spec = importlib.util.spec_from_file_location("windows_appcontainer", helper)
    need(spec is not None and spec.loader is not None and helper.resolve(strict=True) == helper, "containment-source")
    custody = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(custody)

    runner_temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    archive = Path(sys.argv[1])
    need(archive.is_absolute() and archive.name == ARCHIVE and archive.resolve(strict=True) == archive and
         archive.is_file() and archive.is_relative_to(runner_temp), "archive-custody")
    system = Path(os.environ["SystemRoot"]).resolve(strict=True)
    local_appdata = Path(os.environ["LOCALAPPDATA"])
    plain_local_directory(local_appdata)
    inspect_network_policy(system)

    with (tempfile.TemporaryDirectory(prefix="cc-l43-codex-offline-", dir=runner_temp) as name,
          ExitStack() as owned):
        scratch = Path(name).resolve(strict=True)
        need(scratch.parent == runner_temp and scratch.name.startswith("cc-l43-codex-offline-"), "scratch-custody")
        runtime = scratch / "runtime"
        runtime.mkdir()
        binary = runtime / "codex.exe"
        binary_sha = archive_binary(archive, binary)
        profile_name = "ChainChat.CodexOffline." + uuid4().hex
        sid, text = owned.enter_context(custody.empty_profile(profile_name))
        storage = appcontainer_storage(custody.profile_folder(text), local_appdata, profile_name, text)
        writable = owned.enter_context(appcontainer_state(storage, custody.preserve_cleanup_failure))
        data = writable / "app-data"
        workspace = writable / "workspace"
        local_home = writable / "home"
        temp = writable / "temp"
        openclaw = writable / "openclaw"
        codex_home = writable / "codex-home"
        for folder in (data, workspace, local_home, temp, openclaw, codex_home):
            folder.mkdir()
        (codex_home / "config.toml").write_text('approval_policy = "never"\nsandbox_mode = "read-only"\n'
                                                'check_for_update_on_startup = false\n\n[features]\n'
                                                'tool_suggest = false\nrecommended_plugins = false\n', encoding="ascii")
        (codex_home / "managed_config.toml").write_text("", encoding="ascii")
        expected = [seed_rollout(codex_home, workspace, datetime(2026, 11, day, 12, tzinfo=timezone.utc))
                    for day in (22, 21)]
        env = {"SystemRoot": str(system), "WINDIR": str(system), "SystemDrive": system.drive,
               "PATH": str(system / "System32"), "COMSPEC": str(system / "System32" / "cmd.exe"),
               "HOME": str(local_home), "USERPROFILE": str(local_home), "APPDATA": str(data), "LOCALAPPDATA": str(data),
               "TEMP": str(temp), "TMP": str(temp), "TMPDIR": str(temp), "RUST_LOG": "warn",
               "CODEX_HOME": str(codex_home), "CODEX_APP_SERVER_MANAGED_CONFIG_PATH": str(codex_home / "managed_config.toml"),
               "OPENCLAW_HOME": str(openclaw), "OPENCLAW_STATE_DIR": str(openclaw)}
        known_paths = {"owned-codex-home": codex_home, "owned-config": codex_home / "config.toml",
                       "owned-managed-config": codex_home / "managed_config.toml",
                       "owned-codex-arg0": codex_home / "tmp" / "arg0-windows",
                       "owned-workspace": workspace, "owned-runtime": runtime, "owned-home": local_home,
                       "owned-temp": temp, "owned-app-data": data, "owned-writable-root": writable,
                       "owned-appcontainer-profile": storage,
                       "owned-fixture-root": scratch, "runner-temp-ancestor": runner_temp,
                       "windows-system-root": system, "windows-common-app-data": system.parent / "ProgramData"}

        access(system, scratch, runtime, writable, storage, text)
        with custody.codex_process(binary, workspace, env, sid) as (process, stdin, stdout, stderr):
            facts = {"stdoutTerminal": None, "stdoutFrameCount": 0, "stderrCategories": [],
                     "stderrBytesScanned": 0, "stderrScanCapped": False, "stderrReadError": False,
                     "stderrStartupContexts": [], "stderrAccessDenials": [], "stderrAccessDenialsCapped": False}
            messages = Queue(maxsize=65)
            readers = [Thread(target=drain_stdout, args=(stdout, messages, facts), daemon=True),
                       Thread(target=drain_stderr, args=(stderr, facts, known_paths), daemon=True)]
            for thread in readers:
                thread.start()
            try:
                protocol(stdin, messages, codex_home, workspace, expected, facts)
                custody.wait_for_success(process)
                for thread in readers:
                    thread.join(timeout=3)
                    need(not thread.is_alive(), "stdio-drain")
            except Exception as failure:
                code = custody.observe_native_exit(process)
                if code is not None:
                    for thread in readers:
                        thread.join(timeout=0.25)
                failure.stdio_facts = {**facts, "nativeExitCode": code,
                                       "nativeExitKind": NTSTATUS_CATEGORIES.get(code)}
                raise
        for _, path, original in expected:
            need(path.read_bytes() == original, "synthetic-rollout-mutation")
        need(not (codex_home / "auth.json").exists(), "unexpected-credential-file")
    need(not scratch.exists(), "scratch-cleanup")
    print(json.dumps({"packagedCodexOfflineStdioThreadCatalog": True, "version": VERSION,
                      "archiveIntegrity": INTEGRITY, "nativeExecutableSha256": binary_sha,
                      "zeroCapabilitiesVerifiedBeforeResume": True, "loopbackExemptionAbsent": True,
                      "onlyOneProcessAllowed": True, "stdioInitialization": True, "catalogPages": 2,
                      "syntheticRolloutsUnchanged": True, "processExited": True,
                      "appContainerOwnedState": True, "appContainerStateRemoved": True,
                      "appContainerProfileRemoved": True, "scratchRemoved": True}))


def failure_receipt(error):
    reason = str(error) if isinstance(error, CheckFailed) else getattr(error, "strerror", None)
    if not isinstance(reason, str) or not re.fullmatch(r"[a-z][a-z0-9-]{1,80}", reason):
        reason = "unexpected-failure"
    return {"failure": reason, "win32": getattr(error, "winerror", None) or getattr(error, "errno", None)}


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"packagedCodexOfflineStdioThreadCatalog": False, **failure_receipt(error),
                          "stdio": getattr(error, "stdio_facts", None),
                          "cleanupFailures": [failure_receipt(item) for item in
                                              getattr(error, "cleanup_failures", ())[:4]]}), file=sys.stderr)
        raise SystemExit(1)
