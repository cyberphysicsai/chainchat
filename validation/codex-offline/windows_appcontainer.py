"""Windows-only process custody for the verified Codex catalog probe."""

import ctypes as c
from ctypes import wintypes as w
from contextlib import contextmanager
import os
import subprocess

import msvcrt


P = c.c_void_p
SIZE = c.c_size_t
kernel = c.WinDLL("kernel32", use_last_error=True)
userenv = c.WinDLL("userenv", use_last_error=True)
advapi = c.WinDLL("advapi32", use_last_error=True)
firewall = c.WinDLL("firewallapi", use_last_error=True)
ole32 = c.WinDLL("ole32", use_last_error=True)


def bind(lib, name, result, *args):
    call = getattr(lib, name)
    call.restype = result
    call.argtypes = args
    return call


class SidAttributes(c.Structure):
    _fields_ = [("sid", P), ("attributes", w.DWORD)]


class Capabilities(c.Structure):
    _fields_ = [("sid", P), ("capabilities", P), ("count", w.DWORD), ("reserved", w.DWORD)]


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


create_profile = bind(userenv, "CreateAppContainerProfile", c.c_long, w.LPCWSTR, w.LPCWSTR, w.LPCWSTR, P, w.DWORD, c.POINTER(P))
delete_profile = bind(userenv, "DeleteAppContainerProfile", c.c_long, w.LPCWSTR)
get_profile_folder = bind(userenv, "GetAppContainerFolderPath", c.c_long, w.LPCWSTR, c.POINTER(P))
free_profile_folder = bind(ole32, "CoTaskMemFree", None, P)
get_loopback = bind(firewall, "NetworkIsolationGetAppContainerConfig", w.DWORD, c.POINTER(w.DWORD), c.POINTER(c.POINTER(SidAttributes)))
equal_sid = bind(advapi, "EqualSid", w.BOOL, P, P)
free_sid = bind(advapi, "FreeSid", P, P)
sid_string = bind(advapi, "ConvertSidToStringSidW", w.BOOL, P, c.POINTER(w.LPWSTR))
open_token = bind(advapi, "OpenProcessToken", w.BOOL, w.HANDLE, w.DWORD, c.POINTER(w.HANDLE))
token_info = bind(advapi, "GetTokenInformation", w.BOOL, w.HANDLE, c.c_int, P, w.DWORD, c.POINTER(w.DWORD))
local_free = bind(kernel, "LocalFree", P, P)
close_handle = bind(kernel, "CloseHandle", w.BOOL, w.HANDLE)
make_job = bind(kernel, "CreateJobObjectW", w.HANDLE, P, w.LPCWSTR)
set_job = bind(kernel, "SetInformationJobObject", w.BOOL, w.HANDLE, c.c_int, P, w.DWORD)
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


def require(condition, stage):
    if not condition:
        raise OSError(c.get_last_error(), stage)


def preserve_cleanup_failure(primary, failure):
    if primary is None:
        raise failure
    primary.cleanup_failures = (*getattr(primary, "cleanup_failures", ()), failure)


def assert_no_loopback(sid):
    count = w.DWORD()
    values = c.POINTER(SidAttributes)()
    # This hosted one-shot reads the OS list once. The OS reclaims its returned buffer at exit.
    require(get_loopback(c.byref(count), c.byref(values)) == 0, "loopback-query")
    require(count.value < 16384 and (count.value == 0 or bool(values)), "loopback-shape")
    require(not any(equal_sid(sid, values[index].sid) for index in range(count.value)), "loopback-exemption")


def profile_folder(sid_text):
    folder = P()
    status = get_profile_folder(sid_text, c.byref(folder))
    if status != 0:
        raise OSError(status & 0xFFFFFFFF, "appcontainer-folder-query")
    require(bool(folder), "appcontainer-folder-empty")
    try:
        return c.wstring_at(folder)
    finally:
        free_profile_folder(folder)


@contextmanager
def empty_profile(name):
    sid = P()
    require(create_profile(name, name, "Disposable offline Codex catalog", None, 0, c.byref(sid)) == 0, "create-profile")
    primary = None
    try:
        assert_no_loopback(sid)
        text = w.LPWSTR()
        require(sid_string(sid, c.byref(text)), "sid-text")
        try:
            yield sid, text.value
        finally:
            local_free(c.cast(text, P))
    except BaseException as failure:
        primary = failure
        raise
    finally:
        free_sid(sid)
        status = delete_profile(name)
        if status != 0:
            preserve_cleanup_failure(primary, OSError(status & 0xFFFFFFFF, "delete-profile"))


def read_token(token, information):
    size = w.DWORD()
    token_info(token, information, None, 0, c.byref(size))
    require(0 < size.value <= 65536, "token-size")
    result = c.create_string_buffer(size.value)
    require(token_info(token, information, result, size, c.byref(size)), "token-read")
    return result


def verify_suspended_child(process, sid, binary, job):
    member = w.BOOL()
    require(in_job(process, job, c.byref(member)) and member.value, "job-membership")
    image_size = w.DWORD(32768)
    image = c.create_unicode_buffer(image_size.value)
    require(process_image(process, 0, image, c.byref(image_size)), "image-query")
    require(os.path.normcase(image.value) == os.path.normcase(str(binary)), "image-pin")
    token = w.HANDLE()
    require(open_token(process, 0x0008, c.byref(token)), "open-token")
    try:
        # TOKEN_INFORMATION_CLASS: AppContainer flag, TOKEN_GROUPS capabilities, package SID.
        is_container = read_token(token, 29)
        capabilities = read_token(token, 30)
        container_sid = read_token(token, 31)
        require(w.DWORD.from_buffer(is_container).value == 1, "appcontainer-token")
        require(w.DWORD.from_buffer(capabilities).value == 0, "capability-count")
        require(equal_sid(sid, P.from_buffer(container_sid)), "package-sid")
    finally:
        close_handle(token)


def stop_owned_child(process, job):
    if wait(process, 0) == 0:
        return
    stage = "stop-owned-codex-job" if job else "stop-owned-suspended-codex"
    stopped = end_job(job, 1) if job else end_process(process, 1)
    failure_code = c.get_last_error() if not stopped else None
    # A terminating process can race the initial poll. Only a signaled process handle proves exit.
    if wait(process, 5000) == 0:
        return
    if failure_code is not None:
        raise OSError(failure_code, stage)
    raise OSError(258, "reap-owned-codex")


@contextmanager
def codex_process(binary, cwd, environment, sid):
    """Start at most the exact Codex image, with an independently checked token and Job."""
    process = ProcessInfo()
    job = make_job(None, None)
    require(job, "create-job")
    attributes = None
    attributes_ready = False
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
        limits = JobLimits()
        limits.basic.flags = 0x2000 | 0x0200 | 0x0008  # Kill on Job close, memory cap, one process.
        limits.basic.process_count = 1
        limits.job_memory = 768 * 1024 * 1024
        require(set_job(job, 9, c.byref(limits), c.sizeof(limits)), "job-limits")

        child_in, client_out = pipe()
        client_in, child_out = pipe()
        client_err, child_err = pipe()
        child_fds = (child_in, child_out, child_err)
        for fd in child_fds:
            os.set_inheritable(fd, True)
        handles = (w.HANDLE * 3)(*(msvcrt.get_osfhandle(fd) for fd in child_fds))

        size = SIZE()
        init_attributes(None, 2, 0, c.byref(size))
        require(c.get_last_error() == 122 and 0 < size.value <= 65536, "attribute-size")
        attributes = c.create_string_buffer(size.value)
        require(init_attributes(attributes, 2, 0, c.byref(size)), "attribute-init")
        attributes_ready = True
        caps = Capabilities(sid, None, 0, 0)
        require(set_attribute(attributes, 0, 0x00020009, c.byref(caps), c.sizeof(caps), None, None), "security-attribute")
        require(set_attribute(attributes, 0, 0x00020002, c.byref(handles), c.sizeof(handles), None, None), "stdio-attribute")

        startup = StartupInfoEx()
        startup.startup.size = c.sizeof(startup)
        startup.startup.flags = 0x100  # STARTF_USESTDHANDLES
        startup.startup.stdin, startup.startup.stdout, startup.startup.stderr = handles
        startup.attributes = c.cast(attributes, P)
        command = c.create_unicode_buffer(subprocess.list2cmdline([str(binary), "app-server", "--listen", "stdio://"]))
        env = c.create_unicode_buffer("\0".join(f"{key}={environment[key]}" for key in sorted(environment, key=str.upper)) + "\0\0")
        flags = 0x00000004 | 0x00000400 | 0x00080000 | 0x08000000
        require(create_process(str(binary), command, None, None, True, flags, env, str(cwd),
                               c.byref(startup), c.byref(process)), "suspended-codex-create")
        require(join_job(job, process.process), "assign-child-job")
        assigned = True
        verify_suspended_child(process.process, sid, binary, job)
        for fd in child_fds:
            close_fd(fd)
        stdin = own_stream(client_out, "wb", 0)
        stdout = own_stream(client_in, "rb", 4096)
        stderr = own_stream(client_err, "rb", 0)
        require(resume(process.thread) == 1, "resume-codex")
        yield process.process, stdin, stdout, stderr
    except BaseException as failure:
        primary = failure
        raise
    finally:
        try:
            if process.process:
                try:
                    stop_owned_child(process.process, job if assigned else None)
                except OSError as failure:
                    # Closing the last Job handle is the fallback. Keep the exact process handle
                    # until after this and a second authoritative wait, even during failed startup.
                    if assigned and close_handle(job):
                        job = None
                        if wait(process.process, 5000) == 0:
                            failure = None
                    if failure is not None:
                        preserve_cleanup_failure(primary, failure)
                finally:
                    close_handle(process.thread)
                    close_handle(process.process)
        finally:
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
