"""Profile an isolated Windows build with a real WebView on a separate desktop."""
import argparse
import ctypes
import json
import math
import os
import statistics
import socket
from http.client import HTTPConnection
import time
import uuid
from ctypes import wintypes as w
from pathlib import Path
from tempfile import TemporaryDirectory


class Startup(ctypes.Structure):
    _fields_ = [
        ("cb", w.DWORD), ("reserved", w.LPWSTR), ("desktop", w.LPWSTR), ("title", w.LPWSTR),
        *((n, w.DWORD) for n in ("x", "y", "cx", "cy", "cols", "rows", "fill", "flags")),
        ("show", w.WORD), ("size", w.WORD), ("buffer", ctypes.c_void_p),
        ("stdin", w.HANDLE), ("stdout", w.HANDLE), ("stderr", w.HANDLE),
    ]


class ProcessInfo(ctypes.Structure):
    _fields_ = [("process", w.HANDLE), ("thread", w.HANDLE), ("pid", w.DWORD), ("tid", w.DWORD)]


def launch(executable, desktop):
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateProcessW.argtypes = [w.LPCWSTR, w.LPWSTR, ctypes.c_void_p, ctypes.c_void_p, w.BOOL,
                                      w.DWORD, ctypes.c_void_p, w.LPCWSTR, ctypes.POINTER(Startup),
                                      ctypes.POINTER(ProcessInfo)]
    startup = Startup()
    startup.cb = ctypes.sizeof(startup)
    startup.desktop = desktop
    proc = ProcessInfo()
    if not kernel.CreateProcessW(str(executable), None, None, None, False, 0, None,
                                 str(executable.parent), ctypes.byref(startup), ctypes.byref(proc)):
        raise ctypes.WinError(ctypes.get_last_error())
    return proc


def close_window(user, desktop, pid):
    callback = ctypes.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
    user.GetWindowThreadProcessId.argtypes = [w.HWND, ctypes.POINTER(w.DWORD)]
    user.PostMessageW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM]
    user.GetWindowTextW.argtypes = [w.HWND, w.LPWSTR, ctypes.c_int]

    @callback
    def visit(hwnd, _):
        owner = w.DWORD()
        user.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == pid:
            title = ctypes.create_unicode_buffer(128)
            user.GetWindowTextW(hwnd, title, len(title))
            if title.value == "imTage":
                user.PostMessageW(hwnd, 0x0010, 0, 0)
        return True

    user.EnumDesktopWindows.argtypes = [w.HANDLE, callback, w.LPARAM]
    user.EnumDesktopWindows(desktop, visit, 0)


def stop_fixture_host(installation):
    data = Path(os.environ.get("IMTAGE_DATA_DIR", installation / "imTage-rust-data")).resolve()
    port = int((installation / "local-port.txt").read_text(encoding="utf-8-sig"))
    def listening():
        with socket.socket() as probe:
            probe.settimeout(.05)
            return probe.connect_ex(("127.0.0.1", port)) == 0
    if not listening():
        return
    headers = {"Authorization": "Bearer " + (data / "local-token").read_text().strip(),
               "Content-Type": "application/json"}
    conn = HTTPConnection("127.0.0.1", port, timeout=3)
    try:
        conn.request("GET", "/v1/admin/status", headers=headers)
        state = json.loads(conn.getresponse().read())
        if Path(state["dataDir"]).resolve() != data or state["keepRunning"]:
            raise ValueError("a dedicated fixture with keepRunning disabled is required for stopped-host measurements")
        conn.request("POST", "/v1/admin/shutdown", b"{}", headers)
        if not json.loads(conn.getresponse().read())["stopping"]:
            raise RuntimeError("fixture host is still running")
    finally:
        conn.close()
    deadline = time.monotonic() + 8
    while listening():
        if time.monotonic() > deadline:
            raise RuntimeError("fixture port still in use")
        time.sleep(.03)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("installation", type=Path)
    parser.add_argument("--runs", type=int, default=30)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--stopped-host", action="store_true", help="stop the specified fixture host before each launch")
    parser.add_argument("--two-windows", action="store_true", help="launch a pair and verify the remaining window keeps its host")
    args = parser.parse_args()
    if args.two_windows:
        # These test windows cover each other on the hidden desktop. Keep both
        # WebViews scheduling frames so their presentation traces can finish.
        os.environ["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = (
            os.environ.get("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS","")
            + " --disable-backgrounding-occluded-windows --disable-renderer-backgrounding"
            + " --disable-features=CalculateNativeWinOcclusion")
    exe = (args.installation / "imtage.exe").resolve()
    user = ctypes.WinDLL("user32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CloseHandle.argtypes = [w.HANDLE]
    kernel.WaitForSingleObject.argtypes = [w.HANDLE, w.DWORD]
    kernel.TerminateProcess.argtypes = [w.HANDLE, w.UINT]
    user.CreateDesktopW.argtypes = [w.LPCWSTR, w.LPCWSTR, ctypes.c_void_p, w.DWORD, w.DWORD, ctypes.c_void_p]
    user.CreateDesktopW.restype = w.HANDLE
    user.CloseDesktop.argtypes = [w.HANDLE]
    name = "imtage-performance-" + uuid.uuid4().hex
    desk = user.CreateDesktopW(name, None, None, 0, 0x1FF, None)
    if not desk:
        raise ctypes.WinError(ctypes.get_last_error())
    trials = []
    try:
        with TemporaryDirectory() as scratch:
            log = Path(scratch) / "startup.tsv"
            os.environ["IMTAGE_STARTUP_TRACE"] = str(log)
            for i in range(args.runs):
                if args.stopped_host:
                    stop_fixture_host(exe.parent)
                procs = [launch(exe, name)]
                try:
                    if args.two_windows:
                        procs.append(launch(exe,name))
                    stages = {str(p.pid):{} for p in procs}
                    deadline = time.monotonic() + 25
                    while time.monotonic() < deadline and not all("first-screen" in s for s in stages.values()):
                        if log.exists():
                            for line in log.read_text().splitlines():
                                fields = line.split("\t")
                                if len(fields) == 3 and fields[0] in stages:
                                    stages[fields[0]][fields[1]] = int(fields[2])
                        time.sleep(.02)
                    if not all("first-screen" in s for s in stages.values()):
                        raise RuntimeError(f"first screen timed out, observed {stages}")
                    trials.extend(stages.values())
                    print(i + 1, stages, flush=True)
                    if args.two_windows:
                        close_window(user,desk,procs[0].pid)
                        if kernel.WaitForSingleObject(procs[0].process,8000) != 0:
                            raise RuntimeError("first window did not close")
                        data=Path(os.environ.get("IMTAGE_DATA_DIR",exe.parent/"imTage-rust-data"))
                        port=int((exe.parent/"local-port.txt").read_text(encoding="utf-8-sig"))
                        conn=HTTPConnection("127.0.0.1",port,timeout=3)
                        try:
                            conn.request("GET","/v1/revision",headers={"Authorization":"Bearer "+(data/"local-token").read_text().strip()})
                            assert "revision" in json.loads(conn.getresponse().read())
                        finally:
                            conn.close()
                finally:
                    for proc in procs:
                        close_window(user, desk, proc.pid)
                        if kernel.WaitForSingleObject(proc.process, 8000) != 0:
                            kernel.TerminateProcess(proc.process, 1)
                        kernel.CloseHandle(proc.thread)
                        kernel.CloseHandle(proc.process)
    finally:
        user.CloseDesktop(desk)
    summary = {}
    # Cached thumbnails may finish before the load listener observes them.
    # The first-screen marker is mandatory above. Other stages report their own n.
    for stage in sorted(set().union(*trials)):
        values = sorted(row[stage] for row in trials if stage in row)
        summary[stage] = dict(n=len(values), median_ms=statistics.median(values),
                              p95_ms=values[math.ceil(len(values)*.95)-1], max_ms=values[-1])
    print(summary)
    if args.output:
        args.output.write_text(json.dumps({"summary":summary,"trials":trials}, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
