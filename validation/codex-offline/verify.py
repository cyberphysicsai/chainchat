"""Read a stock Codex catalog with exact hosted Windows per-image firewall blocks."""

import base64
from contextlib import contextmanager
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
STDERR_LIMIT = 65536
DENIAL_LIMIT = 8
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


FIREWALL_STAGES = {
    "firewall-hosted-guard", "firewall-scratch-path", "firewall-active-profiles", "firewall-allow-bypass",
    "firewall-active-rules", "firewall-install-persistent", "firewall-install-active",
    "firewall-install-admission", "firewall-install-inbound", "firewall-install-outbound",
    "firewall-cleanup-admission", "firewall-cleanup-persistent", "firewall-cleanup-ownership",
    "firewall-cleanup-remove", "firewall-cleanup-persistent-readback", "firewall-cleanup-active-readback",
}
FIREWALL_DETAILS = {
    "path-shape", "path-custody", "path-reparse", "services", "profiles", "profile-policy", "rule-custody",
    "active-count", "active-enforcement", "active-filters", "authenticated-bypass", "host", "admin",
    "cleanup-admission", "cleanup-ambiguous", "cleanup-missing-admission", "cleanup-readback",
    "install-collision", "unclassified",
}
CIM_ENFORCEMENT_CLASSES = (
    "Invalid", "Full", "FirewallOffInProfile", "CategoryOff", "DisabledObject", "InactiveProfile",
    "LocalAddressResolutionEmpty", "RemoteAddressResolutionEmpty", "LocalPortResolutionEmpty",
    "RemotePortResolutionEmpty", "InterfaceResolutionEmpty", "ApplicationResolutionEmpty",
    "RemoteMachineEmpty", "RemoteUserEmpty", "LocalGlobalOpenPortsDisallowed",
    "LocalAuthorizedApplicationsDisallowed", "LocalFirewallRulesDisallowed", "LocalConsecRulesDisallowed",
    "NotTargetPlatform", "OptimizedOut", "LocalUserEmpty", "TransportMachinesEmpty", "TunnelMachinesEmpty",
    "TupleResolutionEmpty",
)
RULE_CHECK_CLASSES = {
    "policySource": {"None", "Local", "GroupPolicy", "Dynamic", "Generated", "Hardcoded"},
    "enabled": {"True", "False"},
    "profile": {"Any", "Domain", "Private", "Public", "Domain, Private", "Domain, Public",
                "Private, Public", "Domain, Private, Public"},
    "primaryStatus": {"Unknown", "OK", "Inactive", "Degraded", "Error"},
    "edgeTraversal": {"Block", "Allow", "DeferToUser", "DeferToApp"},
    "enforcement": {*CIM_ENFORCEMENT_CLASSES, "Multiple"},
}
FILTER_GROUPS = {"address", "port", "interface", "interfaceType", "service", "security", "application"}
FILTER_FIELDS = {
    "localAddress", "remoteAddress", "protocol", "localPort", "remotePort", "interfaceAlias", "interfaceType",
    "service", "authentication", "localUser", "remoteUser", "remoteMachine", "package",
}
FILTER_CLASSES = {
    "Null", "EmptyArray", "Multiple", "Zero", "One", "ProtocolAny256", "OtherNumber", "Any", "All", "*", "None",
    "NotConfigured", "NotApplicable", "NotRequired", "Required", "NoEncap", "Wired", "Wireless", "RemoteAccess",
    "EmptyString", "Unrecognized", "AbsentProperty", "Unavailable",
}


def active_rule_diagnostics(raw):
    if len(raw) > 1800:
        return None
    try:
        values = json.loads(raw)
    except (ValueError, RecursionError):
        return None
    other_fields = {"direction", "cimEnforcementCodes", "cimEnforcementCapped"}
    if type(values) is not dict or set(values) != {*RULE_CHECK_CLASSES, *other_fields}:
        return None
    if values["direction"] not in ("Inbound", "Outbound") or type(values["cimEnforcementCapped"]) is not bool:
        return None
    codes = values.pop("cimEnforcementCodes")
    if type(codes) is not list or len(codes) > 24 or any(type(code) is not int or
                                                       not -1 <= code < len(CIM_ENFORCEMENT_CLASSES) for code in codes):
        return None
    for field, accepted in RULE_CHECK_CLASSES.items():
        check = values[field]
        if (type(check) is not dict or set(check) != {"matched", "enumClass"} or type(check["matched"]) is not bool
                or type(check["enumClass"]) is not str or check["enumClass"] not in {*accepted, "Missing", "Unrecognized"}):
            return None
    values["cimEnforcement"] = [CIM_ENFORCEMENT_CLASSES[code] if code >= 0 else "Unrecognized" for code in codes]
    return values


def active_filter_diagnostics(raw):
    if len(raw) > 2500:
        return None
    try:
        values = json.loads(raw)
    except (ValueError, RecursionError):
        return None
    if type(values) is not dict or set(values) != {"direction", "counts", "fields"}:
        return None
    if values["direction"] not in ("Inbound", "Outbound"):
        return None
    counts, fields = values["counts"], values["fields"]
    if (type(counts) is not dict or set(counts) != FILTER_GROUPS
            or any(type(count) is not int or not 0 <= count <= 9 for count in counts.values())):
        return None
    if type(fields) is not dict or set(fields) != FILTER_FIELDS:
        return None
    for field, check in fields.items():
        if (type(check) is not dict or set(check) != {"matched", "displayClass", "cimClass"}
                or type(check["matched"]) is not bool
                or any(type(check[key]) is not str or check[key] not in FILTER_CLASSES
                       for key in ("displayClass", "cimClass"))):
            return None
        check["expected"] = "NotRequired" if field == "authentication" else "Any"
    return values


def firewall_failure(raw, mode):
    fields = raw.split("|", 5)
    marker = re.fullmatch(
        r"([a-z-]{1,64})\|(parameter-binding|cim|unauthorized|io|script)\|(-?\d{1,10})\|(-?\d{1,3})\|([a-z-]{1,40})",
        "|".join(fields[:5]),
    )
    if marker:
        stage, kind, hresult, cim_status, detail = marker.groups()
        if stage in FIREWALL_STAGES and detail in FIREWALL_DETAILS:
            failure = CheckFailed(stage)
            failure.firewall_diagnostics = {
                "kind": kind, "hresult": int(hresult), "cimStatus": int(cim_status), "detail": detail,
            }
            if detail == "active-enforcement" and len(fields) == 6:
                if rule := active_rule_diagnostics(fields[5]):
                    failure.firewall_diagnostics["ruleChecks"] = rule
            if detail == "active-filters" and len(fields) == 6:
                if filters := active_filter_diagnostics(fields[5]):
                    failure.firewall_diagnostics["filterChecks"] = filters
            return failure
    return CheckFailed(f"firewall-{mode.lower()}-unconfirmed")


def firewall_command(system, script, binary, nonce, mode):
    powershell = system / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe"
    try:
        result = subprocess.run([str(powershell), "-NoProfile", "-NonInteractive", "-File", str(script),
                                 "-Mode", mode, "-Binary", str(binary), "-RunNonce", nonce],
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=45, check=False)
    except subprocess.TimeoutExpired:
        raise CheckFailed(f"firewall-{mode.lower()}-timeout") from None
    line = result.stdout.decode("ascii", errors="replace").strip()
    if result.returncode != 0 or line != "firewall-ok":
        raise firewall_failure(line, mode)


@contextmanager
def program_firewall(system, script, binary, preserve_cleanup_failure):
    nonce = uuid4().hex
    primary = None

    def verify():
        firewall_command(system, script, binary, nonce, "Verify")

    try:
        firewall_command(system, script, binary, nonce, "Install")
        yield verify
        verify()
    except BaseException as failure:
        primary = failure
        raise
    finally:
        try:
            failures = (primary, *getattr(primary, "cleanup_failures", ()))
            need(not any(getattr(error, "codex_exit_unverified", False) for error in failures),
                 "firewall-retained-unverified-codex-exit")
            firewall_command(system, script, binary, nonce, "Cleanup")
        except BaseException as failure:
            preserve_cleanup_failure(primary, failure)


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
         os.environ.get("RUNNER_OS") == "Windows" and os.environ.get("GITHUB_REPOSITORY") == "cyberphysicsai/chainchat"
         and os.environ.get("GITHUB_REF") == "refs/heads/codex-validation-native-l43-codex-offline-0172"
         and re.fullmatch(r"\d+", os.environ.get("GITHUB_RUN_ID", "")), "github-hosted-windows-required")
    need(len(sys.argv) == 2, "archive-input-argument")
    source = Path(__file__).resolve()
    helper = source.with_name("windows_owned_process.py")
    firewall = source.with_name("firewall.ps1")
    spec = importlib.util.spec_from_file_location("windows_owned_process", helper)
    need(spec is not None and spec.loader is not None and helper.resolve(strict=True) == helper, "containment-source")
    need(firewall.is_file() and firewall.resolve(strict=True) == firewall, "firewall-source")
    custody = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(custody)

    runner_temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    archive = Path(sys.argv[1])
    need(archive.is_absolute() and archive.name == ARCHIVE and archive.resolve(strict=True) == archive and
         archive.is_file() and archive.is_relative_to(runner_temp), "archive-custody")
    system = Path(os.environ["SystemRoot"]).resolve(strict=True)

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
        (codex_home / "config.toml").write_text(
            'approval_policy = "never"\nsandbox_mode = "read-only"\ncheck_for_update_on_startup = false\n'
            'cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n'
            '\n[features]\ntool_suggest = false\nrecommended_plugins = false\n'
            '\n[analytics]\nenabled = false\n'
            '\n[otel]\nexporter = "none"\nmetrics_exporter = "none"\ntrace_exporter = "none"\n',
            encoding="ascii",
        )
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
                       "owned-fixture-root": scratch, "runner-temp-ancestor": runner_temp,
                       "windows-system-root": system, "windows-common-app-data": system.parent / "ProgramData"}

        with program_firewall(system, firewall, binary, custody.preserve_cleanup_failure) as check_firewall:
            with custody.codex_process(binary, workspace, env, check_firewall) as (process, stdin, stdout, stderr):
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
    print(json.dumps({"packagedCodexStdioThreadCatalog": True, "version": VERSION,
                      "archiveIntegrity": INTEGRITY, "nativeExecutableSha256": binary_sha,
                      "normalWindowsTokenVerifiedBeforeResume": True, "activeExactProgramFirewallBlocks": 2,
                      "firewallScope": "direct-program-ip-traffic", "ownedFirewallRulesRemoved": True,
                      "onlyOneProcessAllowed": True, "jobMemoryMiB": 768, "stdioInitialization": True, "catalogPages": 2,
                      "syntheticRolloutsUnchanged": True, "processExited": True,
                      "scratchRemoved": True}))


def failure_receipt(error):
    reason = str(error) if isinstance(error, CheckFailed) else getattr(error, "strerror", None)
    if not isinstance(reason, str) or not re.fullmatch(r"[a-z][a-z0-9-]{1,80}", reason):
        reason = "unexpected-failure"
    receipt = {"failure": reason, "win32": getattr(error, "winerror", None) or getattr(error, "errno", None)}
    if diagnostics := getattr(error, "firewall_diagnostics", None):
        receipt["firewallDiagnostics"] = diagnostics
    return receipt


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"packagedCodexStdioThreadCatalog": False, **failure_receipt(error),
                          "stdio": getattr(error, "stdio_facts", None),
                          "cleanupFailures": [failure_receipt(item) for item in
                                              getattr(error, "cleanup_failures", ())[:4]]}), file=sys.stderr)
        raise SystemExit(1)
