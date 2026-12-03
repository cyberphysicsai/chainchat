"""Windows Job custody for the catalog driver, Codex and OS console hosts."""

import ctypes as c
from ctypes import wintypes as w
from contextlib import ExitStack, contextmanager
from hashlib import file_digest
import os
from pathlib import Path
import stat
import subprocess
from threading import Event, Thread
from time import monotonic, sleep

import msvcrt


P = c.c_void_p
SIZE = c.c_size_t
kernel = c.WinDLL("kernel32", use_last_error=True)
advapi = c.WinDLL("advapi32", use_last_error=True)


def bind(lib, name, result, *args):
    call = getattr(lib, name)
    call.restype = result
    call.argtypes = args
    return call


class StartupInfo(c.Structure):
    _fields_ = [("size", w.DWORD), ("reserved", w.LPWSTR), ("desktop", w.LPWSTR), ("title", w.LPWSTR)] + [
        (name, w.DWORD) for name in ("x", "y", "width", "height", "chars_x", "chars_y", "fill", "flags")
    ] + [("show", w.WORD), ("reserved_size", w.WORD), ("reserved_bytes", P),
         ("stdin", w.HANDLE), ("stdout", w.HANDLE), ("stderr", w.HANDLE)]


class StartupInfoEx(c.Structure):
    _fields_ = [("startup", StartupInfo), ("attributes", P)]


class ProcessInfo(c.Structure):
    _fields_ = [("process", w.HANDLE), ("thread", w.HANDLE), ("pid", w.DWORD), ("tid", w.DWORD)]


class JobBasics(c.Structure):
    _fields_ = [("process_time", c.c_int64), ("job_time", c.c_int64), ("flags", w.DWORD),
                ("working_min", SIZE), ("working_max", SIZE), ("process_count", w.DWORD),
                ("affinity", SIZE), ("priority", w.DWORD), ("scheduler", w.DWORD)]


class JobLimits(c.Structure):
    _fields_ = [("basic", JobBasics), ("io", c.c_uint64 * 6), ("process_memory", SIZE),
                ("job_memory", SIZE), ("peak_process", SIZE), ("peak_job", SIZE)]


class JobAccounting(c.Structure):
    _fields_ = [(name, c.c_int64) for name in ("user", "kernel", "interval_user", "interval_kernel")] + [
        ("faults", w.DWORD), ("total", w.DWORD), ("active", w.DWORD), ("terminated", w.DWORD),
    ]


class JobProcessIds(c.Structure):
    # Room for diagnostic reporting beyond the allowed four members.
    _fields_ = [("assigned", w.DWORD), ("count", w.DWORD), ("pids", SIZE * 16)]


class JobCompletionPort(c.Structure):
    _fields_ = [("key", P), ("port", w.HANDLE)]


open_process = bind(kernel, "OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
open_token = bind(advapi, "OpenProcessToken", w.BOOL, w.HANDLE, w.DWORD, c.POINTER(w.HANDLE))
token_info = bind(advapi, "GetTokenInformation", w.BOOL, w.HANDLE, c.c_int, P, w.DWORD, c.POINTER(w.DWORD))
close_handle = bind(kernel, "CloseHandle", w.BOOL, w.HANDLE)
make_job = bind(kernel, "CreateJobObjectW", w.HANDLE, P, w.LPCWSTR)
set_job = bind(kernel, "SetInformationJobObject", w.BOOL, w.HANDLE, c.c_int, P, w.DWORD)
query_job = bind(kernel, "QueryInformationJobObject", w.BOOL, w.HANDLE, c.c_int, P, w.DWORD, c.POINTER(w.DWORD))
join_job = bind(kernel, "AssignProcessToJobObject", w.BOOL, w.HANDLE, w.HANDLE)
in_job = bind(kernel, "IsProcessInJob", w.BOOL, w.HANDLE, w.HANDLE, c.POINTER(w.BOOL))
init_attributes = bind(kernel, "InitializeProcThreadAttributeList", w.BOOL, P, w.DWORD, w.DWORD, c.POINTER(SIZE))
set_attribute = bind(kernel, "UpdateProcThreadAttribute", w.BOOL, P, w.DWORD, SIZE, P, SIZE, P, P)
delete_attributes = bind(kernel, "DeleteProcThreadAttributeList", None, P)
create_process = bind(kernel, "CreateProcessW", w.BOOL, w.LPCWSTR, w.LPWSTR, P, P, w.BOOL,
                      w.DWORD, P, w.LPCWSTR, c.POINTER(StartupInfoEx), c.POINTER(ProcessInfo))
process_image = bind(kernel, "QueryFullProcessImageNameW", w.BOOL, w.HANDLE, w.DWORD, w.LPWSTR, c.POINTER(w.DWORD))
resume = bind(kernel, "ResumeThread", w.DWORD, w.HANDLE)
wait = bind(kernel, "WaitForSingleObject", w.DWORD, w.HANDLE, w.DWORD)
end_process = bind(kernel, "TerminateProcess", w.BOOL, w.HANDLE, w.UINT)
end_job = bind(kernel, "TerminateJobObject", w.BOOL, w.HANDLE, w.UINT)
exit_code = bind(kernel, "GetExitCodeProcess", w.BOOL, w.HANDLE, c.POINTER(w.DWORD))
system_directory = bind(kernel, "GetSystemDirectoryW", w.UINT, w.LPWSTR, w.UINT)
open_file = bind(kernel, "CreateFileW", w.HANDLE, w.LPCWSTR, w.DWORD, w.DWORD, P,
                 w.DWORD, w.DWORD, w.HANDLE)
create_completion_port = bind(kernel, "CreateIoCompletionPort", w.HANDLE, w.HANDLE, w.HANDLE, SIZE, w.DWORD)
read_completion_port = bind(kernel, "GetQueuedCompletionStatus", w.BOOL, w.HANDLE, c.POINTER(w.DWORD),
                            c.POINTER(SIZE), c.POINTER(P), w.DWORD)
post_completion_port = bind(kernel, "PostQueuedCompletionStatus", w.BOOL, w.HANDLE, w.DWORD, SIZE, P)


def require(condition, stage):
    if not condition:
        raise OSError(c.get_last_error(), stage)


def expect(condition, stage, snapshot=None):
    if not condition:
        failure = RuntimeError(stage)
        failure.job_contract_stage = stage
        if snapshot is not None:
            failure.membership = snapshot
        raise failure


def preserve_cleanup_failure(primary, failure):
    if primary is None:
        raise failure
    primary.cleanup_failures = (*getattr(primary, "cleanup_failures", ()), failure)


def read_token(token, information):
    size = w.DWORD()
    token_info(token, information, None, 0, c.byref(size))
    require(0 < size.value <= 65536, "token-size")
    result = c.create_string_buffer(size.value)
    require(token_info(token, information, result, size, c.byref(size)), "token-read")
    return result


JOB_FLAGS = 0x2000 | 0x0200 | 0x0008  # Kill on close, memory cap, active-process limit.
JOB_BREAKAWAY_FLAGS = 0x0800 | 0x1000
JOB_MEMORY = 768 * 1024 * 1024
MAX_CONSOLE_HOSTS = 2
MAX_PROCESSES = 2 + MAX_CONSOLE_HOSTS
QUERY_AND_SYNCHRONIZE = 0x100000 | 0x1000
INVALID_HANDLE = c.c_void_p(-1).value
REPARSE_POINT = 0x0400


@contextmanager
def pin_system_console_host(system):
    """Pin the hosted runner's OS-owned image across the disposable scope."""
    buffer = c.create_unicode_buffer(32768)
    length = system_directory(buffer, len(buffer))
    require(0 < length < len(buffer), "console-host-system-directory")
    system32 = Path(buffer.value)
    expect(system32 == system / "System32" and system32.resolve(strict=True) == system32,
           "console-host-system-directory-identity")
    path = system32 / "conhost.exe"
    metadata = path.lstat()
    expect(stat.S_ISREG(metadata.st_mode) and not metadata.st_file_attributes & REPARSE_POINT and
           path.resolve(strict=True) == path, "console-host-file-custody")
    # Keep the canonical image open for read, without sharing writes or deletion.
    handle = open_file(str(path), 0x80000000, 1, None, 3, 0x00200000, None)
    require(handle and handle != INVALID_HANDLE, "console-host-file-open")
    try:
        descriptor = msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
    except BaseException:
        close_handle(handle)
        raise
    with os.fdopen(descriptor, "rb") as image:
        def identity(st):
            return st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns

        pinned_identity = identity(metadata)
        expect(metadata.st_ino > 0 and metadata.st_size > 0 and identity(os.fstat(image.fileno())) == pinned_identity,
               "console-host-file-identity")
        pinned_hash = file_digest(image, "sha256").hexdigest()

        def verify():
            expect(identity(path.lstat()) == pinned_identity and identity(os.fstat(image.fileno())) == pinned_identity,
                   "console-host-file-changed")
            image.seek(0)
            expect(file_digest(image, "sha256").hexdigest() == pinned_hash, "console-host-bytes-changed")

        yield path, pinned_hash, verify


def verify_exact_image(process, binary, job):
    member = w.BOOL()
    require(in_job(process, job, c.byref(member)), "job-membership-query")
    expect(member.value, "job-membership")
    image_size = w.DWORD(32768)
    image = c.create_unicode_buffer(image_size.value)
    require(process_image(process, 0, image, c.byref(image_size)), "image-query")
    expect(os.path.normcase(image.value) == os.path.normcase(str(binary)), "image-pin")


def verify_process(process, binary, job):
    verify_exact_image(process, binary, job)
    token = w.HANDLE()
    require(open_token(process, 0x0008, c.byref(token)), "open-token")
    try:
        is_container = read_token(token, 29)
        require(w.DWORD.from_buffer(is_container).value == 0, "normal-windows-token")
    finally:
        close_handle(token)


def classify_owned_image(job, pid, node, codex, system, *, birth=False):
    # Only diagnostic and only called for IDs returned by the private Job query.
    handle = open_process(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return "unclassified"
    try:
        code = w.DWORD()
        member = w.BOOL()
        exited = exit_code(handle, c.byref(code)) and code.value != 259  # STILL_ACTIVE
        if exited and not birth:
            return "exited"
        if not in_job(handle, job, c.byref(member)) or not member.value:
            return "exited" if exited else "unclassified"
        size = w.DWORD(32768)
        image = c.create_unicode_buffer(size.value)
        if not process_image(handle, 0, image, c.byref(size)):
            return "unclassified"
        path = os.path.normcase(os.path.normpath(image.value))
        if path == node:
            return "catalog-node"
        if path == codex:
            return "catalog-codex"
        if path == os.path.join(system, "system32", "conhost.exe"):
            return "system32-conhost"
        if path == os.path.join(system, "system32", "openconsole.exe"):
            return "system32-openconsole"
        if birth:
            for relative, kind in (("cmd.exe", "system32-cmd"), ("where.exe", "system32-where"),
                                   ("whoami.exe", "system32-whoami"), ("reg.exe", "system32-reg"),
                                   (os.path.join("windowspowershell", "v1.0", "powershell.exe"), "system32-powershell")):
                if path == os.path.join(system, "system32", relative):
                    return kind
        if path.startswith(system + os.sep):
            return "system-other"
        return "unclassified"
    finally:
        close_handle(handle)


class JobProcessEvents:
    """Best-effort birth/exit evidence scoped to the fixture's private Job."""

    def __init__(self, job, observations):
        self.job, self.observations = job, observations
        self.birth_kinds, self.exit_kinds, self.active = {}, {}, {}
        self.seen = set()
        self.unclassified = set()
        self.errors = 0
        self.shutdown = Event()
        self.port = create_completion_port(INVALID_HANDLE, None, 0, 1)
        self.thread = None
        if self.port:
            association = JobCompletionPort(1, self.port)
            if set_job(job, 7, c.byref(association), c.sizeof(association)):
                self.thread = Thread(target=self.poll, daemon=True, name="owned-job-process-notices")
                self.thread.start()

    def poll(self):
        while not self.shutdown.is_set():
            message, key, payload = w.DWORD(), SIZE(), P()
            if not read_completion_port(self.port, c.byref(message), c.byref(key), c.byref(payload), 50):
                if c.get_last_error() != 258:
                    self.errors += 1
                    return
                continue
            if key.value == 2 and message.value == 0 and payload.value is None:
                return
            pid = payload.value
            if key.value != 1 or not pid or pid >= 2**32:
                continue
            if message.value == 6:  # JOB_OBJECT_MSG_NEW_PROCESS
                observed = self.observations
                kind = classify_owned_image(self.job, pid, observed.node, observed.codex, observed.system, birth=True)
                if len(self.seen) >= 16 or pid in self.seen:
                    self.errors += 1
                    continue
                self.seen.add(pid)
                if kind in ("unclassified", "exited"):
                    self.unclassified.add(pid)
                self.active[pid] = kind
                self.birth_kinds[kind] = self.birth_kinds.get(kind, 0) + 1
            elif message.value in (7, 8):  # EXIT_PROCESS or ABNORMAL_EXIT_PROCESS
                kind = self.active.pop(pid, "missing-birth")
                self.exit_kinds[kind] = self.exit_kinds.get(kind, 0) + 1

    def close(self):
        if self.thread is not None:
            post_completion_port(self.port, 0, 2, None)
            self.thread.join(timeout=0.5)
            self.shutdown.set()
            self.thread.join(timeout=0.3)
        if self.port:
            close_handle(self.port)
        self.observations.process_events = {
            "monitorStarted": self.thread is not None, "monitorExited": self.thread is not None and not self.thread.is_alive(),
            "birthKinds": dict(self.birth_kinds), "exitKinds": dict(self.exit_kinds), "noticeErrors": self.errors,
        }
        self.observations.process_event_pids = tuple(sorted(self.seen))
        self.observations.unclassified_start_pids = tuple(sorted(self.unclassified))


class JobObservations:
    def __init__(self, node, codex, system):
        self.node, self.codex, self.system = (os.path.normcase(os.path.normpath(str(value)))
                                              for value in (node, codex, system))
        self.checkpoints = []
        self.process_events = None
        self.process_event_pids = ()
        self.unclassified_start_pids = ()
        self.start_trace = None

    def __enter__(self):
        return self

    def __exit__(self, _kind, failure, _traceback):
        if failure is not None:
            failure.job_checkpoints = self.checkpoints
            failure.job_process_events = self.process_events
            failure.job_start_trace = self.start_trace

    def record(self, stage, job, members, returned, accounting):
        limits = JobLimits()
        have_limits = query_job(job, 9, c.byref(limits), c.sizeof(limits), None)
        limit_facts = {"readback": bool(have_limits)}
        if have_limits:
            flags = limits.basic.flags
            limit_facts.update({"activeProcessLimitEnabled": bool(flags & 0x0008),
                                "killOnClose": bool(flags & 0x2000), "memoryLimitEnabled": bool(flags & 0x0200),
                                "maxActive": limits.basic.process_count, "memoryBytes": limits.job_memory,
                                "breakawayAllowed": bool(flags & JOB_BREAKAWAY_FLAGS)})
        image_counts = {}
        if (members.count <= len(members.pids) and
                JobProcessIds.pids.offset + members.count * c.sizeof(SIZE) <= returned):
            for pid in set(members.pids[:members.count]):
                if 0 < pid < 2**32:
                    kind = classify_owned_image(job, pid, self.node, self.codex, self.system)
                    image_counts[kind] = image_counts.get(kind, 0) + 1
        snapshot = {"stage": stage, "assigned": members.assigned, "listed": members.count,
                    "active": accounting.active, "total": accounting.total,
                    "terminatedByLimit": accounting.terminated, "readbackBytes": returned,
                    "imageKinds": image_counts, "limits": limit_facts}
        self.checkpoints.append(snapshot)
        return snapshot


def job_process_ids(job, observations, stage, *, exact=True):
    members = JobProcessIds()
    returned = w.DWORD()
    try:
        require(query_job(job, 3, c.byref(members), c.sizeof(members), c.byref(returned)), "job-member-readback")
        accounting = job_accounting(job)
    except OSError:
        if exact:
            raise
        observations.checkpoints.append({"stage": stage, "observationsAvailable": False})
        return None
    snapshot = observations.record(stage, job, members, returned.value, accounting)
    if exact:
        expect(members.assigned == members.count == accounting.active and 0 < accounting.active <= MAX_PROCESSES and
               JobProcessIds.pids.offset + members.count * c.sizeof(SIZE) <= returned.value,
               "job-member-count", snapshot)
        return set(members.pids[:accounting.active])
    return None


def job_accounting(job):
    accounting = JobAccounting()
    require(query_job(job, 1, c.byref(accounting), c.sizeof(accounting), None), "job-accounting")
    return accounting


def require_expected_roster(ids, snapshot, driver_pid, child_pid):
    helpers = ids - {driver_pid, child_pid}
    expected = {"catalog-node": 1, "catalog-codex": 1}
    if helpers:
        expected["system32-conhost"] = len(helpers)
    limits = snapshot["limits"]
    expect(limits == {"readback": True, "activeProcessLimitEnabled": True, "killOnClose": True,
                      "memoryLimitEnabled": True, "maxActive": MAX_PROCESSES, "memoryBytes": JOB_MEMORY,
                      "breakawayAllowed": False}, "catalog-job-limits", snapshot)
    expect({driver_pid, child_pid} <= ids and len(helpers) <= MAX_CONSOLE_HOSTS and snapshot["imageKinds"] == expected and
           snapshot["assigned"] == snapshot["listed"] == snapshot["active"] == snapshot["total"] == len(ids) and
           snapshot["terminatedByLimit"] == 0, "catalog-job-member-roles", snapshot)
    return helpers


@contextmanager
def verify_native_child(job, driver_handle, driver_pid, child_pid, driver_binary, binary, console_host, observations):
    expect(type(child_pid) is int and 0 < child_pid < 2**32 and child_pid != driver_pid, "native-pid")
    initial = job_process_ids(job, observations, "native-started")
    require_expected_roster(initial, observations.checkpoints[-1], driver_pid, child_pid)
    handle = open_process(QUERY_AND_SYNCHRONIZE, False, child_pid)
    require(handle, "native-open-handle")
    with ExitStack() as stack:
        stack.callback(close_handle, handle)
        verify_process(driver_handle, driver_binary, job)
        verify_process(handle, binary, job)
        # Require a coherent second sample. Allow only known console peers while the OS
        # finishes startup, then retain each approved member handle across the exchange.
        deadline = monotonic() + 1
        previous = initial
        while True:
            sleep(0.05)
            verified = job_process_ids(job, observations, "native-observe")
            helpers = require_expected_roster(verified, observations.checkpoints[-1], driver_pid, child_pid)
            if verified == previous:
                break
            expect(monotonic() < deadline, "catalog-job-membership-not-stable", observations.checkpoints[-1])
            previous = verified
        console_handles = []
        for pid in helpers:
            helper = open_process(QUERY_AND_SYNCHRONIZE, False, pid)
            require(helper, "console-host-open-handle")
            stack.callback(close_handle, helper)
            verify_exact_image(helper, console_host, job)
            console_handles.append(helper)
        expect(all(wait(member, 0) == 258 for member in (driver_handle, handle, *console_handles)),
               "catalog-job-member-not-live")
        final = job_process_ids(job, observations, "native-verified")
        require_expected_roster(final, observations.checkpoints[-1], driver_pid, child_pid)
        expect(final == verified, "catalog-job-members-changed-before-initialize", observations.checkpoints[-1])
        yield handle, tuple(console_handles)


def verify_retired_job(job, console_handles, observations):
    total = 2 + len(console_handles)
    deadline = monotonic() + 3
    while True:
        accounting = job_accounting(job)
        expect(accounting.total == total and accounting.terminated == 0,
               "catalog-job-unexpected-lifetime-membership")
        if accounting.active == 0:
            expect(all(wait(handle, 0) == 0 for handle in console_handles), "catalog-console-hosts-not-retired")
            job_process_ids(job, observations, "retired", exact=False)
            return
        expect(monotonic() < deadline, "catalog-job-members-not-retired")
        sleep(0.05)


def stop_suspended_driver(process):
    if wait(process, 0) == 0:
        return
    stopped = end_process(process, 1)
    failure_code = c.get_last_error() if not stopped else 258
    if wait(process, 5000) == 0:
        return
    raise OSError(failure_code, "reap-suspended-driver")


def reap_job(job, process):
    if job_accounting(job).active:
        stopped = end_job(job, 1)
        error = c.get_last_error() if not stopped else 258
        deadline = monotonic() + 5
        while job_accounting(job).active:
            if monotonic() >= deadline:
                raise OSError(error, "reap-owned-job")
            sleep(0.05)
    require(wait(process, 5000) == 0, "reap-driver")


@contextmanager
def node_driver(binary, arguments, cwd, environment, check_firewall, observations):
    """Resume only the pinned Node image, after its Job and firewall have been verified."""
    process = ProcessInfo()
    job = make_job(None, None)
    require(job, "create-job")
    attributes = None
    attributes_ready = False
    lifecycle = None
    assigned = False
    primary = None
    fds = set()
    streams = []

    def pipe():
        ends = os.pipe()
        fds.update(ends)
        return ends

    def close_fd(fd):
        os.close(fd)
        fds.remove(fd)

    def own_stream(fd, mode, buffering):
        stream = os.fdopen(fd, mode, buffering=buffering)
        fds.remove(fd)
        streams.append(stream)
        return stream

    try:
        lifecycle = JobProcessEvents(job, observations)
        limits = JobLimits()
        limits.basic.flags = JOB_FLAGS
        limits.basic.process_count = MAX_PROCESSES
        limits.job_memory = JOB_MEMORY
        require(set_job(job, 9, c.byref(limits), c.sizeof(limits)), "job-limits")
        job_process_ids(job, observations, "before-driver-create", exact=False)

        child_in, client_out = pipe()
        client_in, child_out = pipe()
        client_err, child_err = pipe()
        child_fds = (child_in, child_out, child_err)
        for fd in child_fds:
            os.set_inheritable(fd, True)
        handles = (w.HANDLE * 3)(*(msvcrt.get_osfhandle(fd) for fd in child_fds))

        size = SIZE()
        init_attributes(None, 1, 0, c.byref(size))
        require(c.get_last_error() == 122 and 0 < size.value <= 65536, "attribute-size")
        attributes = c.create_string_buffer(size.value)
        require(init_attributes(attributes, 1, 0, c.byref(size)), "attribute-init")
        attributes_ready = True
        require(set_attribute(attributes, 0, 0x00020002, c.byref(handles), c.sizeof(handles), None, None), "stdio-attribute")

        startup = StartupInfoEx()
        startup.startup.size = c.sizeof(startup)
        startup.startup.flags = 0x100  # STARTF_USESTDHANDLES
        startup.startup.stdin, startup.startup.stdout, startup.startup.stderr = handles
        startup.attributes = c.cast(attributes, P)
        command = c.create_unicode_buffer(subprocess.list2cmdline([str(binary), *arguments]))
        env = c.create_unicode_buffer("\0".join(f"{key}={environment[key]}" for key in sorted(environment, key=str.upper)) + "\0\0")
        flags = 0x00000004 | 0x00000400 | 0x00080000 | 0x08000000
        require(create_process(str(binary), command, None, None, True, flags, env, str(cwd),
                               c.byref(startup), c.byref(process)), "suspended-node-create")
        require(join_job(job, process.process), "assign-child-job")
        assigned = True
        verify_process(process.process, binary, job)
        limits = JobLimits()
        require(query_job(job, 9, c.byref(limits), c.sizeof(limits), None), "job-readback")
        expect(limits.basic.flags & (JOB_FLAGS | JOB_BREAKAWAY_FLAGS) == JOB_FLAGS and
               limits.basic.process_count == MAX_PROCESSES and limits.job_memory == JOB_MEMORY, "job-readback-limits")
        require(job_process_ids(job, observations, "driver-suspended") == {process.pid},
                "suspended-node-only-job-member")
        for fd in child_fds:
            close_fd(fd)
        stdin = own_stream(client_out, "wb", 0)
        stdout = own_stream(client_in, "rb", 4096)
        stderr = own_stream(client_err, "rb", 0)
        check_firewall()
        require(resume(process.thread) == 1, "resume-node")
        job_process_ids(job, observations, "after-driver-resume", exact=False)
        yield job, process.process, process.pid, stdin, stdout, stderr
    except BaseException as failure:
        primary = failure
        raise
    finally:
        try:
            if process.process:
                try:
                    if assigned:
                        reap_job(job, process.process)
                    else:
                        stop_suspended_driver(process.process)
                except OSError as failure:
                    # Job close still requests termination. Keep the firewall if accounting cannot
                    # prove every member has left.
                    failure.codex_exit_unverified = True
                    preserve_cleanup_failure(primary, failure)
                finally:
                    close_handle(process.thread)
                    close_handle(process.process)
        finally:
            if lifecycle is not None:
                lifecycle.close()
            if job:
                close_handle(job)
            if attributes_ready:
                delete_attributes(attributes)
            for stream in streams:
                stream.close()
            for fd in fds:
                os.close(fd)


def wait_for_success(process):
    require(wait(process, 15000) == 0, "graceful-stdio-exit")
    code = w.DWORD()
    require(exit_code(process, c.byref(code)) and code.value == 0, "codex-exit-code")


def observe_native_exit(process):
    if wait(process, 1200) != 0:
        return None
    code = w.DWORD()
    return code.value if exit_code(process, c.byref(code)) else None
