"""Read a stock Windows Codex catalog inside an offline hosted AppContainer."""

import base64
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
from queue import Empty, Full, Queue
import re
import shutil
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


def access(system, scratch, runtime, writable, sid):
    need(re.fullmatch(r"S-1-15-2(?:-\d+){7}", sid), "appcontainer-sid-shape")
    tool = str(system / "System32" / "icacls.exe")
    for target, flags in ((scratch, ["/grant:r", f"*{sid}:(RX)"]),
                          (runtime, ["/grant:r", f"*{sid}:(OI)(CI)(RX)", "/T"]),
                          (writable, ["/grant:r", f"*{sid}:(OI)(CI)(M)", "/T"]),
                          (writable, ["/setintegritylevel", "(OI)(CI)L", "/T"])):
        need(target.resolve(strict=True) == target and target.is_relative_to(scratch), "acl-custody")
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


def drain_stdout(pipe, messages):
    frames = 0
    try:
        while frame := pipe.readline(FRAME_LIMIT + 1):
            frames += 1
            if len(frame) > FRAME_LIMIT or frames > 64:
                messages.put_nowait(("limit", None))
                while pipe.read(8192):
                    pass
                return
            messages.put_nowait(("frame", frame))
    except (Full, OSError):
        return
    finally:
        try:
            messages.put_nowait(("closed", None))
        except Full:
            pass


def drain_stderr(pipe):
    try:
        while pipe.read(8192):
            pass
    except OSError:
        pass


def write_message(pipe, method, request_id=None, params=None):
    need(method in {"initialize", "initialized", "thread/list"}, "unexpected-request")
    envelope = {"method": method}
    if request_id is not None:
        envelope["id"] = request_id
    if params is not None:
        envelope["params"] = params
    data = (json.dumps(envelope) + "\n").encode("utf-8")
    need(len(data) < 4096 and pipe.write(data) == len(data), "stdio-write")


def read_result(messages, expected_id):
    deadline = monotonic() + 25
    while deadline > monotonic():
        try:
            kind, raw = messages.get(timeout=max(0.01, deadline - monotonic()))
        except Empty as error:
            raise CheckFailed("rpc-deadline") from error
        need(kind == "frame", "stdio-frame")
        value = json.loads(raw)
        need(isinstance(value, dict), "rpc-envelope")
        if "id" not in value:
            continue  # Notifications do not expand the fixture's method inventory.
        need(value["id"] == expected_id and "method" not in value and isinstance(value.get("result"), dict),
             "rpc-reply")
        return value["result"]
    raise CheckFailed("rpc-deadline")


def protocol(stdin, stdout, stderr, codex_home, workspace, expected):
    messages = Queue(maxsize=65)
    readers = [Thread(target=drain_stdout, args=(stdout, messages), daemon=True),
               Thread(target=drain_stderr, args=(stderr,), daemon=True)]
    for thread in readers:
        thread.start()
    write_message(stdin, "initialize", 1, {"clientInfo": {
        "name": "chainchat-offline-catalog-fixture", "title": "ChainChat offline catalog fixture", "version": "1.0.0",
    }, "capabilities": {"experimentalApi": True}})
    initialized = read_result(messages, 1)
    need(VERSION in initialized.get("userAgent", ""), "app-server-version")
    if "codexHome" in initialized:
        need(Path(initialized["codexHome"]).resolve(strict=True) == codex_home, "app-server-home")
    write_message(stdin, "initialized")

    query = {"archived": False, "limit": 1, "modelProviders": ["openai"], "sourceKinds": ["cli"],
             "sortKey": "created_at", "sortDirection": "desc", "useStateDbOnly": False}
    write_message(stdin, "thread/list", 2, query)
    first = read_result(messages, 2)
    cursor = first.get("nextCursor")
    need(isinstance(cursor, str) and 0 < len(cursor) <= 2048, "thread-cursor")
    write_message(stdin, "thread/list", 3, {**query, "cursor": cursor})
    second = read_result(messages, 3)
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
    return readers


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
    inspect_network_policy(system)

    with tempfile.TemporaryDirectory(prefix="cc-l43-codex-offline-", dir=runner_temp) as name:
        scratch = Path(name).resolve(strict=True)
        need(scratch.parent == runner_temp and scratch.name.startswith("cc-l43-codex-offline-"), "scratch-custody")
        runtime, writable = scratch / "runtime", scratch / "writable"
        runtime.mkdir()
        writable.mkdir()
        binary = runtime / "codex.exe"
        binary_sha = archive_binary(archive, binary)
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

        with custody.empty_profile("ChainChat.CodexOffline." + uuid4().hex) as (sid, text):
            access(system, scratch, runtime, writable, text)
            with custody.codex_process(binary, workspace, env, sid) as (process, stdin, stdout, stderr):
                readers = protocol(stdin, stdout, stderr, codex_home, workspace, expected)
                custody.wait_for_success(process)
                for thread in readers:
                    thread.join(timeout=3)
                    need(not thread.is_alive(), "stdio-drain")
        for _, path, original in expected:
            need(path.read_bytes() == original, "synthetic-rollout-mutation")
        need(not (codex_home / "auth.json").exists(), "unexpected-credential-file")
    need(not scratch.exists(), "scratch-cleanup")
    print(json.dumps({"packagedCodexOfflineStdioThreadCatalog": True, "version": VERSION,
                      "archiveIntegrity": INTEGRITY, "nativeExecutableSha256": binary_sha,
                      "zeroCapabilitiesVerifiedBeforeResume": True, "loopbackExemptionAbsent": True,
                      "onlyOneProcessAllowed": True, "stdioInitialization": True, "catalogPages": 2,
                      "syntheticRolloutsUnchanged": True, "processExited": True,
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
                          "cleanupFailures": [failure_receipt(item) for item in
                                              getattr(error, "cleanup_failures", ())[:4]]}), file=sys.stderr)
        raise SystemExit(1)
