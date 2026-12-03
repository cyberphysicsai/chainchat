"""Relay only the managed-update browser driver's bounded diagnostic vocabulary."""
import json
import subprocess
import tempfile

from stage_diagnostics import MAX_DIAGNOSTIC_BYTES, StageQualificationError


STAGES = frozenset({
    "driver-input", "installed-manifests", "predecessor-owner", "predecessor-asset", "dashboard-handoff",
    "browser-launch", "browser-guard", "dashboard-navigation", "dashboard-connection", "updates-navigation",
    "updates-connection", "predecessor-identity", "update-check", "activation-offer", "cancel-apply", "confirm-apply",
    "successor-owner", "operation-reconnect", "successor-identity", "ready-display", "durable-status",
    "successor-readiness", "transport-postconditions",
})
CATEGORIES = frozenset({"timeout", "assertion", "invalid-json", "missing-input", "child-exit", "unclassified"})
SIGNALS = (
    "sockets", "authenticated", "closed", "applies", "checks", "rejectedRpcs", "offers", "statusReads",
    "statusReplies", "readyReplies", "pageErrors", "blockedRequests", "malformedFrames",
)
DISPLAY = ("snapshotExposed", "connected", "routeReady", "updatesRoute")


def read_json(raw):
    try:
        return json.loads(raw)
    except (UnicodeError, ValueError, RecursionError):
        return None


def relay(stderr):
    relayed = set()
    last_stage = None
    stderr.seek(0)
    for line in stderr.read(MAX_DIAGNOSTIC_BYTES).splitlines():
        value = read_json(line)
        if not isinstance(value, dict):
            continue
        event = value.get("event")
        stage = value.get("stage")
        if event == "driver-stage" and isinstance(stage, str) and stage in STAGES:
            last_stage = stage
            continue
        reason = value.get("reason")
        if event not in ("driver-failed", "browser-cleanup-failed") or event in relayed:
            continue
        if not isinstance(reason, str) or reason not in CATEGORIES:
            continue
        record = {"phase": "native-update-browser", "event": event, "reason": reason}
        if event == "driver-failed":
            if not isinstance(stage, str) or stage not in STAGES:
                continue
            record["stage"] = stage
            signal = value.get("signal")
            if isinstance(signal, dict):
                record["signal"] = {name: signal[name] for name in SIGNALS
                                    if type(signal.get(name)) is int and 0 <= signal[name] <= 99}
            display = value.get("display")
            if isinstance(display, dict):
                record["display"] = {name: display[name] for name in DISPLAY if type(display.get(name)) is bool}
        print(json.dumps(record), flush=True)
        relayed.add(event)
    return last_stage


def browser_command(command, root, env, timeout):
    report = {"phase": "native-update-browser-process", "exitCode": None, "outcome": "failed"}
    with tempfile.TemporaryFile(dir=root) as stdout, tempfile.TemporaryFile(dir=root) as stderr:
        try:
            result = subprocess.run(list(map(str, command)), cwd=root, env=env, stdin=subprocess.DEVNULL,
                                    stdout=stdout, stderr=stderr, timeout=timeout)
            report["exitCode"] = result.returncode
        except subprocess.TimeoutExpired:
            report["outcome"] = "timeout"
        except OSError:
            report["outcome"] = "process-launch-failed"
        last_stage = relay(stderr)
        if last_stage is not None:
            report["lastStage"] = last_stage
        if report["exitCode"] == 0:
            stdout.seek(0)
            raw = stdout.read(MAX_DIAGNOSTIC_BYTES + 1)
            receipt = read_json(raw) if len(raw) <= MAX_DIAGNOSTIC_BYTES else None
            if isinstance(receipt, dict):
                return receipt
            report["outcome"] = "invalid-receipt"
    print(json.dumps(report), flush=True)
    raise StageQualificationError("The installed managed-update browser verification failed.")
