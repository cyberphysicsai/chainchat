#!/usr/bin/env python3
"""Keep the hosted probe output in memory until its owned cgroup retires."""

import json
import os
from pathlib import Path
import re
import selectors
import subprocess
import sys
import time

MAX_LINE = 4096
MAX_COUNT = 65535
MAX_OUTPUT = 5

STAGES = set("""package-and-environment normal-confinement stock-loader-registration stock-supervision-options-import
stock-spawn-invocation-import stock-client-import stock-catalog-projection-import stock-configured-launch
stock-native-start verify-native-membership stock-initialize first-native-page second-native-page
stock-preview-and-projection stock-graceful-close""".split())
SCOPES = set("""FileSystem FileSystemRead FileSystemWrite ChildProcess WorkerThreads
Net Inspector WASI Addon FFI OpenSSLStore other""".split())
NAMESPACE = {
    "privateNetwork": True, "externalInterfaces": 0, "loopbackUp": False, "privatePidNamespace": True,
    "privateRuntimeEmpty": True, "installedAndProbeBytesReadOnly": True, "memoryLimitMiB": 1024, "processLimit": 64,
}
INET = {"ipv4SocketDenied": True, "ipv6SocketDenied": True, "unixDomainSocketAvailable": True,
        "inheritedNonStdioDescriptorsClosed": True}
CONFINEMENT = {
    "normalNodeLaunch": True, "privatePidAndRoot": True, "syntheticIdentity": True,
    "emptyHomesAndRuntime": True, "onlyFixtureStateWritable": True,
}
NAMESPACE_FAILURE = set("""namespace-arguments namespace-identities cgroup-limits network-disconnected
mount-root proc-isolation owned-mounts pseudo-devices normal-exec""".split())
GUARD_FAILURE = set("""guard-entry guard-owned-path guard-descriptors guard-process-group guard-ip-family-filter
guard-local-broker-family guard-working-directory guard-stdio-receipt guard-exec""".split())
DIAGNOSTIC_VALUES = {
    "name": set("Error TypeError ReferenceError AssertionError ProcessInspectionError PluginStateStoreError other".split()),
    "code": {None} | set("""ERR_ACCESS_DENIED ERR_MODULE_NOT_FOUND ERR_WORKER_INIT_FAILED ERR_WORKER_PATH
ERR_SQLITE_ERROR EACCES EPERM ENOENT EAFNOSUPPORT ECONNREFUSED ENETUNREACH PLUGIN_STATE_SQLITE_UNAVAILABLE
PLUGIN_STATE_OPEN_FAILED PLUGIN_STATE_WRITE_FAILED PLUGIN_STATE_READ_FAILED PLUGIN_STATE_CORRUPT
PLUGIN_STATE_LIMIT_EXCEEDED PLUGIN_STATE_INVALID_INPUT""".split()),
    "permission": {None} | (SCOPES - {"FileSystem", "other"}),
    "operation": {None, "load-sqlite", "open", "ensure-schema", "register", "entries", "delete", "probe"},
    "inspection": {None, "deadline", "permission", "unavailable"},
    "kind": set("process-inspection process-registration state-store worker permission unclassified".split()),
    "resourceScope": set("native-resource-socket private-proc fixture-opt system-usr private-device private-temp unclassified".split()),
}


def increment(previous):
    return min(previous + 1, MAX_COUNT)


def literal_fields(record, expected):
    return all(key in record and type(record[key]) is type(value) and record[key] == value
               for key, value in expected.items())


def one_of(value, options):
    return (value is None or type(value) is str) and value in options


def bounded_int(value, minimum, maximum):
    return type(value) is int and minimum <= value <= maximum


def valid_diagnostic(record):
    booleans = {"nativeBrokerFrame", "requestsNodeNetFlag"}
    return (type(record) is dict and set(record) == DIAGNOSTIC_VALUES.keys() | booleans
            and all(type(record[key]) is bool for key in booleans)
            and all(one_of(record[key], values) for key, values in DIAGNOSTIC_VALUES.items()))


def status_kind(record):
    if type(record) is not dict:
        return None
    for name, expected in (("namespace", NAMESPACE), ("network", INET)):
        if set(record) == expected.keys() and literal_fields(record, expected):
            return name
    if (set(record) == CONFINEMENT.keys() | {"mountCount", "osLibraryCount"} and literal_fields(record, CONFINEMENT)
            and bounded_int(record["mountCount"], 16, 32) and bounded_int(record["osLibraryCount"], 1, 14)):
        return "confinement"
    if record.get("type") == "failed":
        expected = {"type", "stage", "assertion", "diagnostics"}
        if (set(record) == expected and one_of(record["stage"], STAGES)
                and type(record["assertion"]) is bool and type(record["diagnostics"]) is list
                and len(record["diagnostics"]) <= 3 and all(map(valid_diagnostic, record["diagnostics"]))):
            return "terminal"
    if record.get("type") == "catalog-complete":
        expected = {"type": "catalog-complete", "pages": 2, "version": "0.172.0", "promptInput": False,
                    "stockGracefulClose": True, "nativeNamespaceIdentityVerified": True}
        keys = expected.keys() | {"identityHomeReported"}
        if (set(record) == keys and literal_fields(record, expected)
                and type(record["identityHomeReported"]) is bool):
            return "terminal"
    return None


def unique_keys(pairs):
    record = dict(pairs)
    if len(record) != len(pairs):
        raise ValueError("duplicate-key")
    return record


def parse_line(line):
    try:
        return json.loads(line.decode("utf-8"), object_pairs_hook=unique_keys)
    except (ValueError, RecursionError):
        return None


class LineReader:
    def __init__(self, accept, overflow):
        self.accept = accept
        self.overflow = overflow
        self.pending = bytearray()
        self.discarding = False

    def feed(self, chunk):
        # The caller reads at most MAX_LINE bytes per chunk. A line that goes
        # over the cap is dropped through the next newline, including its tail.
        for index, part in enumerate(chunk.split(b"\n")):
            if index:
                if not self.discarding:
                    self.accept(bytes(self.pending))
                self.pending.clear()
                self.discarding = False
            if not self.discarding:
                if len(self.pending) + len(part) <= MAX_LINE:
                    self.pending.extend(part)
                else:
                    self.pending.clear()
                    self.discarding = True
                    self.overflow()


class Collector:
    def __init__(self):
        self.status = {}
        self.dropped_stdout = 0
        self.dropped_stderr = 0
        self.overlong = 0
        self.stdout = LineReader(self.accept_stdout, self.overflow)
        self.stderr = LineReader(self.accept_stderr, self.overflow)

    def overflow(self):
        self.overlong = increment(self.overlong)

    def accept_stdout(self, line):
        record = parse_line(line)
        category = status_kind(record)
        if category is None or category in self.status or len(self.status) >= MAX_OUTPUT:
            self.dropped_stdout = increment(self.dropped_stdout)
            return
        self.status[category] = record

    def accept_stderr(self, line):
        if "prelaunch-failure" not in self.status and len(self.status) < MAX_OUTPUT:
            record = parse_line(line)
            if type(record) is dict and ((set(record) == {"normalNamespaceFailed"}
                    and one_of(record["normalNamespaceFailed"], NAMESPACE_FAILURE)) or
                    (set(record) == {"normalNodeLaunch", "stage"} and record["normalNodeLaunch"] is False
                     and one_of(record["stage"], GUARD_FAILURE))):
                self.status["prelaunch-failure"] = record
                return
        self.dropped_stderr = increment(self.dropped_stderr)

    def report(self, outcome, retired):
        return {
            "type": "normal-node-probe-custody", "ownedCgroupRetired": retired,
            "discardedStdoutLines": self.dropped_stdout, "discardedStderrLines": self.dropped_stderr,
            "overlongLines": self.overlong, "collectorOutcome": outcome,
        }


def retire(unit):
    target = f"{unit}.service"
    try:
        subprocess.run(["/usr/bin/sudo", "-n", "/usr/bin/systemctl", "stop", "--", target],
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        cgroup = Path("/sys/fs/cgroup/system.slice") / target
        if not cgroup.exists():
            return True
        with (cgroup / "cgroup.events").open("rb") as events:
            return b"populated 0" in events.read(1024).splitlines()
    except (OSError, subprocess.TimeoutExpired):
        return False


def run(unit, argv):
    collector = Collector()
    outcome = "complete"
    status = 1
    try:
        with subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
            try:
                with selectors.DefaultSelector() as selector:
                    selector.register(child.stdout, selectors.EVENT_READ, collector.stdout)
                    selector.register(child.stderr, selectors.EVENT_READ, collector.stderr)
                    deadline = time.monotonic() + 175
                    while selector.get_map():
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            raise subprocess.TimeoutExpired("", 175)
                        for key, _events in selector.select(remaining):
                            block = os.read(key.fd, MAX_LINE)
                            if block:
                                key.data.feed(block)
                            else:
                                selector.unregister(key.fileobj)
                    status = child.wait(timeout=max(0, deadline - time.monotonic()))
            except (OSError, subprocess.TimeoutExpired) as error:
                outcome = "timeout" if isinstance(error, subprocess.TimeoutExpired) else "pipe-failure"
                child.kill()  # The shell trap stops and verifies the exact owned service.
    except OSError:
        outcome = "launch-failure"
    retired = retire(unit)
    if retired:
        for record in collector.status.values():
            print(json.dumps(record))
    print(json.dumps(collector.report(outcome, retired)), flush=True)
    if not retired or outcome != "complete" or not 0 <= status <= 255:
        return 1
    complete = collector.status.get("terminal", {}).get("type") == "catalog-complete"
    return status or (0 if set(collector.status) == {"namespace", "network", "confinement", "terminal"} and complete else 1)


def main(args):
    if (len(args) != 9 or os.environ.get("GITHUB_ACTIONS") != "true"
            or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted"
            or os.environ.get("RUNNER_OS") != "Linux" or os.environ.get("RUNNER_ARCH") != "X64"
            or os.environ.get("GITHUB_REPOSITORY") != "cyberphysicsai/chainchat"
            or os.environ.get("GITHUB_REF") != "refs/heads/codex-validation-native-l43-codex-linux-normal-823e60fc"):
        return 1
    root, uid, gid, *identity = args
    namespaces, outer_pid = identity[:5], identity[5]
    match = re.fullmatch(r"/opt/cc-l43-codex\.([a-zA-Z0-9]{8})", root)
    if (not match or any(not re.fullmatch(r"[1-9][0-9]{3,4}", value) or int(value) >= 65535 for value in (uid, gid))
            or not re.fullmatch(r"[1-9][0-9]{1,9}", outer_pid) or int(outer_pid) <= 64
            or any(not re.fullmatch(fr"{kind}:\[[0-9]+\]", value)
                   for kind, value in zip(("net", "mnt", "pid", "ipc", "uts"), namespaces))):
        return 1
    unit = f"cc-codex-{match[1]}-probe"
    command = [
        "/usr/bin/sudo", "-n", "/usr/bin/systemd-run", f"--unit={unit}", "--wait", "--pipe", "--collect",
        "--service-type=exec", "-p", "PrivateNetwork=yes", "-p", "PrivateTmp=yes", "-p", "PrivateDevices=yes",
        "-p", "ProtectSystem=strict", "-p", "ProtectHome=yes", "-p", "NoNewPrivileges=yes",
        "-p", "TemporaryFileSystem=/run:ro,nosuid,nodev,noexec,size=8M", "-p", f"ReadWritePaths={root}/state",
        "-p", "RestrictAddressFamilies=AF_UNIX AF_NETLINK", "-p", "MemoryMax=1024M", "-p", "MemorySwapMax=0",
        "-p", "TasksMax=64", "-p", "RuntimeMaxSec=150s", "-p", "TimeoutStopSec=10s", "-p", "KillMode=control-group",
        "/usr/bin/env", "-i", "PATH=/usr/sbin:/usr/bin:/sbin:/bin", "LANG=C.UTF-8",
        "/usr/bin/unshare", "--mount", "--propagation", "private", "--ipc", "--uts",
        "/bin/bash", f"{root}/probe/hosted.sh", "--mount-root", root, unit, uid, gid, *namespaces, outer_pid,
    ]
    return run(unit, command)


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception:
        # A collector bug must not expose stack arguments or captured output.
        print('{"type":"normal-node-probe-custody","collectorOutcome":"internal-error"}', flush=True)
        sys.exit(1)
