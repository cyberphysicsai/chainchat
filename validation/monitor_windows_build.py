"""Run one disposable Windows build step with owned process and memory limits."""

import argparse
import ctypes as ct
from ctypes import wintypes as wt
import json
import msvcrt
import os
from pathlib import Path
import subprocess
import time

import _winapi


MIB = 1024 * 1024
EXTENDED_LIMIT_INFORMATION = 9
BASIC_ACCOUNTING_INFORMATION = 1
KILL_ON_JOB_CLOSE = 0x2000
JOB_MEMORY_LIMIT = 0x0200
CREATE_SUSPENDED = 0x0004
CREATE_NO_WINDOW = 0x08000000


class BasicLimit(ct.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ct.c_longlong), ("PerJobUserTimeLimit", ct.c_longlong),
        ("LimitFlags", wt.DWORD), ("MinimumWorkingSetSize", ct.c_size_t),
        ("MaximumWorkingSetSize", ct.c_size_t), ("ActiveProcessLimit", wt.DWORD),
        ("Affinity", ct.c_size_t), ("PriorityClass", wt.DWORD), ("SchedulingClass", wt.DWORD),
    ]


class ExtendedLimit(ct.Structure):
    _fields_ = [
        ("BasicLimitInformation", BasicLimit), ("IoInfo", ct.c_ulonglong * 6),
        ("ProcessMemoryLimit", ct.c_size_t), ("JobMemoryLimit", ct.c_size_t),
        ("PeakProcessMemoryUsed", ct.c_size_t), ("PeakJobMemoryUsed", ct.c_size_t),
    ]


class Accounting(ct.Structure):
    _fields_ = [
        ("TotalUserTime", ct.c_longlong), ("TotalKernelTime", ct.c_longlong),
        ("ThisPeriodTotalUserTime", ct.c_longlong), ("ThisPeriodTotalKernelTime", ct.c_longlong),
        ("TotalPageFaultCount", wt.DWORD), ("TotalProcesses", wt.DWORD),
        ("ActiveProcesses", wt.DWORD), ("TotalTerminatedProcesses", wt.DWORD),
    ]


class MemoryStatus(ct.Structure):
    _fields_ = [
        ("dwLength", wt.DWORD), ("dwMemoryLoad", wt.DWORD), ("ullTotalPhys", ct.c_ulonglong),
        ("ullAvailPhys", ct.c_ulonglong), ("ullTotalPageFile", ct.c_ulonglong),
        ("ullAvailPageFile", ct.c_ulonglong), ("ullTotalVirtual", ct.c_ulonglong),
        ("ullAvailVirtual", ct.c_ulonglong), ("ullAvailExtendedVirtual", ct.c_ulonglong),
    ]


def bind(name, result, *parameters):
    function = getattr(ct.WinDLL("kernel32", use_last_error=True), name)
    function.argtypes = parameters
    function.restype = result
    return function


create_job = bind("CreateJobObjectW", wt.HANDLE, wt.LPVOID, wt.LPCWSTR)
set_job = bind("SetInformationJobObject", wt.BOOL, wt.HANDLE, ct.c_int, wt.LPVOID, wt.DWORD)
get_job = bind("QueryInformationJobObject", wt.BOOL, wt.HANDLE, ct.c_int, wt.LPVOID, wt.DWORD,
               ct.POINTER(wt.DWORD))
assign_job = bind("AssignProcessToJobObject", wt.BOOL, wt.HANDLE, wt.HANDLE)
terminate_job = bind("TerminateJobObject", wt.BOOL, wt.HANDLE, wt.UINT)
resume_thread = bind("ResumeThread", wt.DWORD, wt.HANDLE)
memory_status = bind("GlobalMemoryStatusEx", wt.BOOL, ct.POINTER(MemoryStatus))


def checked(result):
    if not result:
        raise ct.WinError(ct.get_last_error())
    return result


def memory_sample():
    memory = MemoryStatus(dwLength=ct.sizeof(MemoryStatus))
    checked(memory_status(ct.byref(memory)))
    return memory.ullAvailPhys // MIB, memory.ullAvailPageFile // MIB


def query(job, info_class, structure):
    value = structure()
    checked(get_job(job, info_class, ct.byref(value), ct.sizeof(value), None))
    return value


def observe_initial(seconds):
    deadline = time.monotonic() + seconds
    samples = [memory_sample()]
    while time.monotonic() < deadline:
        time.sleep(min(0.25, max(0, deadline - time.monotonic())))
        samples.append(memory_sample())
    return min(sample[0] for sample in samples), min(sample[1] for sample in samples)


def start_suspended(options):
    with options.log.open("xb") as log, open(os.devnull, "rb") as stdin:
        input_handle = msvcrt.get_osfhandle(stdin.fileno())
        output_handle = msvcrt.get_osfhandle(log.fileno())
        handles = [input_handle, output_handle]
        for handle in handles:
            os.set_handle_inheritable(handle, True)
        startup = subprocess.STARTUPINFO(
            dwFlags=subprocess.STARTF_USESTDHANDLES, hStdInput=input_handle,
            hStdOutput=output_handle, hStdError=output_handle,
            lpAttributeList={"handle_list": handles},
        )
        return _winapi.CreateProcess(
            options.command[0], subprocess.list2cmdline(options.command), None, None, True,
            CREATE_SUSPENDED | CREATE_NO_WINDOW, options.environment, str(options.cwd), startup,
        )


def run(options):
    initial_physical, initial_commit = observe_initial(options.baseline_seconds)
    receipt = {
        "stage": options.stage, "monitorPid": os.getpid(), "initialMinHostPhysicalMiB": initial_physical,
        "initialMinCommitAvailableMiB": initial_commit, "jobLimitMiB": options.job_cap_mib,
        "hostFloorMiB": options.floor_mib,
    }
    if initial_physical < options.start_mib or initial_commit < options.start_mib:
        print(json.dumps({**receipt, "state": "insufficient-headroom", "rootPid": None}), flush=True)
        return 75

    job = checked(create_job(None, None))
    process = thread = None
    in_job = False
    try:
        limits = ExtendedLimit()
        limits.BasicLimitInformation.LimitFlags = KILL_ON_JOB_CLOSE | JOB_MEMORY_LIMIT
        limits.JobMemoryLimit = options.job_cap_mib * MIB
        checked(set_job(job, EXTENDED_LIMIT_INFORMATION, ct.byref(limits), ct.sizeof(limits)))
        process, thread, pid, _ = start_suspended(options)
        checked(assign_job(job, process))
        in_job = True
        if resume_thread(thread) == 0xFFFFFFFF:
            raise ct.WinError(ct.get_last_error())

        receipt["rootPid"] = pid
        print(json.dumps({**receipt, "state": "running"}), flush=True)
        deadline = time.monotonic() + options.timeout_seconds
        root_exited_at = None
        lowest_physical = initial_physical
        lowest_commit = initial_commit
        peak_job_commit = 0
        low_samples = 0
        state = "completed"
        while True:
            accounting = query(job, BASIC_ACCOUNTING_INFORMATION, Accounting)
            peak = query(job, EXTENDED_LIMIT_INFORMATION, ExtendedLimit).PeakJobMemoryUsed
            peak_job_commit = max(peak_job_commit, peak)
            root_exited = _winapi.WaitForSingleObject(process, 0) == _winapi.WAIT_OBJECT_0
            if root_exited and not accounting.ActiveProcesses:
                break
            now = time.monotonic()
            if root_exited and root_exited_at is None:
                root_exited_at = now
            physical, commit = memory_sample()
            lowest_physical = min(lowest_physical, physical)
            lowest_commit = min(lowest_commit, commit)
            low_samples = low_samples + 1 if min(physical, commit) < options.floor_mib else 0
            if low_samples >= 3:
                state = "host-memory-floor"
                break
            if now >= deadline:
                state = "timeout"
                break
            if root_exited_at is not None and now - root_exited_at >= 5:
                state = "root-exited-before-children"
                break
            time.sleep(0.25)

        if state != "completed":
            checked(terminate_job(job, 137))
            _winapi.WaitForSingleObject(process, 5000)
        cleanup_deadline = time.monotonic() + 5
        accounting = query(job, BASIC_ACCOUNTING_INFORMATION, Accounting)
        while accounting.ActiveProcesses and time.monotonic() < cleanup_deadline:
            time.sleep(0.1)
            accounting = query(job, BASIC_ACCOUNTING_INFORMATION, Accounting)

        exit_code = _winapi.GetExitCodeProcess(process)
        if state == "completed" and exit_code:
            state = "child-failed"
        print(json.dumps({**receipt, "state": state, "exitCode": exit_code,
                          "lowestHostPhysicalMiB": lowest_physical,
                          "lowestCommitAvailableMiB": lowest_commit,
                          "peakJobCommitMiB": round(peak_job_commit / MIB, 2),
                          "totalJobProcesses": accounting.TotalProcesses,
                          "remainingJobProcesses": accounting.ActiveProcesses}), flush=True)
        return 125 if accounting.ActiveProcesses else exit_code
    finally:
        if process is not None and not in_job:
            _winapi.TerminateProcess(process, 126)
        _winapi.CloseHandle(job)
        for handle in (thread, process):
            if handle is not None:
                _winapi.CloseHandle(handle)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stage", required=True)
    parser.add_argument("--cwd", type=Path, required=True)
    parser.add_argument("--log", type=Path, required=True)
    parser.add_argument("--env-file", type=Path)
    parser.add_argument("--start-mib", type=int, default=7168)
    parser.add_argument("--floor-mib", type=int, default=1536)
    parser.add_argument("--job-cap-mib", type=int, default=5632)
    parser.add_argument("--baseline-seconds", type=float, default=15)
    parser.add_argument("--timeout-seconds", type=float, default=1200)
    parser.add_argument("command", nargs=argparse.REMAINDER)
    options = parser.parse_args()
    options.cwd = options.cwd.resolve(strict=True)
    options.log = options.log.resolve()
    options.environment = None
    if options.env_file:
        options.environment = json.loads(options.env_file.read_text(encoding="utf-8"))
        if not isinstance(options.environment, dict) or not all(
            isinstance(key, str) and isinstance(value, str) for key, value in options.environment.items()
        ):
            parser.error("The job environment must contain only string keys and values.")
    if options.command[:1] == ["--"]:
        options.command = options.command[1:]
    if (not options.command or not Path(options.command[0]).is_absolute() or not options.cwd.is_dir()
            or not 0 < options.floor_mib < options.start_mib
            or not 0 < options.job_cap_mib <= options.start_mib - options.floor_mib
            or not 0 <= options.baseline_seconds <= 30 or options.timeout_seconds <= 0):
        parser.error("Supply an absolute executable and valid headroom, limits, and stage timeout.")
    return run(options)


if __name__ == "__main__":
    raise SystemExit(main())
