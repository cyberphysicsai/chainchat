#!/usr/bin/env python3
"""Keep the hosted probe's native diagnostics in memory and emit only typed facts."""

import json
import os
import re
import selectors
import subprocess
import sys
import time

MAX_LINE = 4096
MAX_COUNT = 65535
MAX_OUTPUT = 4

STAGES = set("""package-and-environment stock-loader-registration stock-supervision-options-import
stock-spawn-invocation-import stock-client-import stock-catalog-projection-import stock-configured-launch
stock-native-start verify-native-membership stock-initialize first-native-page second-native-page
stock-preview-and-projection stock-graceful-close""".split())
KINDS = set("fs child worker net inspector wasi addon ffi openssl-store".split())
SCOPES = set("""FileSystem FileSystemRead FileSystemWrite ChildProcess WorkerThreads
Net Inspector WASI Addon FFI OpenSSLStore other""".split())
CALLERS = set("machine-identity-probe codex-policy host-account-probe private-state-file state-open other".split())
EXACT_PATHS = {
    b"/etc/codex/requirements.toml": "codex-requirements",
    b"/etc/codex/managed_config.toml": "codex-legacy-managed",
    b"/etc/machine-id": "machine-id",
    b"/etc/passwd": "passwd",
    b"/etc/group": "group",
    b"/etc/shells": "shells",
    b"/etc/os-release": "os-release",
}
PATH_PREFIXES = {
    b"/proc/": "private-proc", b"/tmp/": "private-tmp", b"/run/": "private-runtime",
    b"/dev/": "private-device", b"/sys/": "system-kernel", b"/etc/": "system-config", b"/usr/": "system-usr",
}
OWNED_PREFIXES = {b"/state/": "fixture-state", b"/probe/": "fixture-probe", b"/install/": "installed-runtime"}
RESOURCES = set(EXACT_PATHS.values()) | set(PATH_PREFIXES.values()) | set(OWNED_PREFIXES.values()) | {"other", "none"}
NAMESPACE = {
    "privateNetwork": True, "externalInterfaces": 0, "loopbackUp": False, "privatePidNamespace": True,
    "privateRuntimeTmpfs": True, "installedAndProbeBytesReadOnly": True, "memoryLimitMiB": 1024, "processLimit": 64,
}
INET = {"ipv4SocketDenied": True, "ipv6SocketDenied": True, "unixDomainSocketAvailable": True}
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


def valid_boundary(record):
    if type(record) is not dict or set(record) != {"classifiedDenials", "dropped"}:
        return False
    denials = record["classifiedDenials"]
    if type(denials) is not dict or len(denials) > 16 or not bounded_int(record["dropped"], 0, 256):
        return False
    for key, count in denials.items():
        values = key.split("/")
        if len(values) != 5 or not bounded_int(count, 1, 256):
            return False
        if any(value not in options for value, options in zip(values, (STAGES, KINDS, SCOPES, RESOURCES, CALLERS))):
            return False
    return True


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
    if (set(record) == {"privateProcessGroupVisible", "createdPrivateSession"}
            and record["privateProcessGroupVisible"] is True and type(record["createdPrivateSession"]) is bool):
        return "process-group"
    optional = {"parentPermissionBoundary"}
    if optional <= record.keys() and not valid_boundary(record["parentPermissionBoundary"]):
        return None
    if record.get("type") == "failed":
        expected = {"type", "stage", "assertion", "diagnostics"}
        if (expected <= record.keys() <= expected | optional and one_of(record["stage"], STAGES)
                and type(record["assertion"]) is bool and type(record["diagnostics"]) is list
                and len(record["diagnostics"]) <= 3 and all(map(valid_diagnostic, record["diagnostics"]))):
            return "terminal"
    if record.get("type") == "catalog-complete":
        expected = {"type": "catalog-complete", "pages": 2, "version": "0.172.0", "promptInput": False,
                    "stockGracefulClose": True, "nativeNamespaceIdentityVerified": True}
        keys = expected.keys() | {"identityHomeReported"}
        if (keys <= record.keys() <= keys | optional and literal_fields(record, expected)
                and type(record["identityHomeReported"]) is bool):
            return "terminal"
    return None


def unique_keys(pairs):
    record = dict(pairs)
    if len(record) != len(pairs):
        raise ValueError("duplicate-key")
    return record


def classify_path(location, root):
    if location in EXACT_PATHS:
        return EXACT_PATHS[location]
    if location == b"/opt":
        return "fixture-parent-directory"
    if location == root + b"/install/releases/2.0.3":
        return "fixture-release-directory"
    for prefix, category in OWNED_PREFIXES.items():
        if location.startswith(root + prefix):
            return category
    for prefix, category in PATH_PREFIXES.items():
        if location.startswith(prefix):
            return category
    return "other" if location else "none"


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
    def __init__(self, root):
        self.root = root
        self.status = {}
        self.denied = {}
        self.allowed = 0
        self.dropped_stdout = 0
        self.dropped_stderr = 0
        self.overlong = 0
        self.stdout = LineReader(self.accept_stdout, self.overflow)
        self.stderr = LineReader(self.accept_stderr, self.overflow)

    def overflow(self):
        self.overlong = increment(self.overlong)

    def accept_stdout(self, line):
        try:
            record = json.loads(line.decode("utf-8"), object_pairs_hook=unique_keys)
        except (ValueError, RecursionError):
            record = None
        category = status_kind(record)
        if category is None or category in self.status or len(self.status) >= MAX_OUTPUT:
            self.dropped_stdout = increment(self.dropped_stdout)
            return
        self.status[category] = record

    def accept_stderr(self, line):
        if line.startswith(b"Access 1 to /") and not re.search(rb"[\x00-\x1f\x7f]", line):
            self.allowed = increment(self.allowed)
        elif line.startswith(b"Access 0 to /") and not re.search(rb"[\x00-\x1f\x7f]", line):
            category = classify_path(line[len(b"Access 0 to "):], self.root)
            self.denied[category] = increment(self.denied.get(category, 0))
        else:
            self.dropped_stderr = increment(self.dropped_stderr)

    def report(self, outcome):
        return {
            "type": "native-fs-observation", "scope": "diagnostic-parent",
            "allowedChecks": self.allowed, "deniedChecks": self.denied,
            "discardedStdoutLines": self.dropped_stdout, "discardedStderrLines": self.dropped_stderr,
            "overlongLines": self.overlong, "collectorOutcome": outcome,
        }


def run(root, argv):
    collector = Collector(os.fsencode(root))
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
    for record in collector.status.values():
        print(json.dumps(record))
    print(json.dumps(collector.report(outcome)), flush=True)
    if outcome != "complete" or not 0 <= status <= 255:
        return 1
    complete = collector.status.get("terminal", {}).get("type") == "catalog-complete"
    return status or (0 if collector.allowed and complete else 1)


def main(args):
    if (len(args) < 9 or os.environ.get("GITHUB_ACTIONS") != "true"
            or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted"
            or os.environ.get("RUNNER_OS") != "Linux" or os.environ.get("RUNNER_ARCH") != "X64"
            or os.environ.get("GITHUB_REPOSITORY") != "cyberphysicsai/chainchat"
            or os.environ.get("GITHUB_REF") != "refs/heads/codex-validation-native-l43-codex-linux-823e60fc"):
        return 1
    root, *command = args
    match = re.fullmatch(r"/opt/cc-l43-codex\.([a-zA-Z0-9]{8})", root)
    if not match or command[:7] != ["/usr/bin/sudo", "-n", "systemd-run", f"--unit=cc-codex-{match[1]}-probe",
                                    "--wait", "--pipe", "--collect"]:
        return 1
    return run(root, command)


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception:
        # A collector bug must not expose stack arguments or captured output.
        print('{"type":"native-fs-observation","collectorOutcome":"internal-error"}', flush=True)
        sys.exit(1)
