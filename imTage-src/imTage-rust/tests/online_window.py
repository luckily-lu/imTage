"""Run the packaged WebView on a private desktop and a disposable gallery."""
import ctypes
import json
import os
import sqlite3
import hashlib
import socket
import subprocess
import sys
import uuid
from ctypes import wintypes as w
from pathlib import Path
from windows_startup import launch, close_window, stop_fixture_host

import time
from http.client import HTTPConnection


def verify_background(exe, data):
    port = int((exe.parent/"local-port.txt").read_text(encoding="utf-8-sig"))
    headers={"Content-Type":"application/json","Authorization":"Bearer "+(data/"local-token").read_text().strip()}
    def request(path, body=None):
        conn=HTTPConnection("127.0.0.1",port,timeout=5)
        try:
            conn.request("GET" if body is None else "POST","/v1/admin/"+path,None if body is None else json.dumps(body).encode(),headers)
            response=conn.getresponse()
            assert response.status==200
            return json.loads(response.read())
        finally:
            conn.close()
    status=request("status")
    assert Path(status["dataDir"]).resolve()==data.resolve() and status["keepRunning"]
    print("fixture host remains running with keepRunning enabled")
    request("settings",{"keepRunning":False})


exe=Path(sys.argv[1]).resolve()
base=Path(sys.argv[2]).resolve()
data=base/"original"
if sys.argv[3]=="scroll":
    assert base.name=="scale" and (base/"rust-library.sqlite3").is_file()
    data=base
else:
    assert (base/"imTageOL"/".imtage"/"pixiv_111.json").exists() and (data/"rust-library.sqlite3").exists()
    config=data/"online.json"
    if not config.exists():
        config.write_text(json.dumps({"root":str(base/"imTageOL"),"disabled":["yandere","safebooru"] if sys.argv[3]=="tray" else ["pixiv","yandere","safebooru"],"rating":"general"}))
    assert Path(json.loads(config.read_text())["root"])==base/"imTageOL"
os.environ["IMTAGE_DATA_DIR"]=str(data)
user=ctypes.WinDLL("user32",use_last_error=True)
kernel=ctypes.WinDLL("kernel32",use_last_error=True)
user.CreateDesktopW.argtypes=[w.LPCWSTR,w.LPCWSTR,ctypes.c_void_p,w.DWORD,w.DWORD,ctypes.c_void_p]
user.CreateDesktopW.restype=w.HANDLE
user.CloseDesktop.argtypes=[w.HANDLE]
kernel.CloseHandle.argtypes=[w.HANDLE]
kernel.WaitForSingleObject.argtypes=[w.HANDLE,w.DWORD]
kernel.TerminateProcess.argtypes=[w.HANDLE,w.UINT]
with socket.socket() as sock:
    sock.bind(("127.0.0.1",0))
    port=sock.getsockname()[1]
name="imtage-online-"+uuid.uuid4().hex
os.environ["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"]=f"--remote-debugging-port={port} --remote-debugging-address=127.0.0.1 --disable-backgrounding-occluded-windows"
desk=user.CreateDesktopW(name,None,None,0,0x1ff,None)
assert desk
proc=launch(exe,name)
completed=False
try:
    subprocess.run(["node",Path(__file__).with_suffix(".mjs"),str(port),*sys.argv[3:]],timeout=165,check=True)
    completed=True
finally:
    close_window(user,desk,proc.pid)
    if sys.argv[3]=="tray" and completed:
        time.sleep(1.5)
        verify_background(exe,data)
        close_window(user,desk,proc.pid)
    if kernel.WaitForSingleObject(proc.process,12000)!=0:
        kernel.TerminateProcess(proc.process,1)
    kernel.CloseHandle(proc.thread)
    kernel.CloseHandle(proc.process)
    user.CloseDesktop(desk)


if sys.argv[3]=="tray":
    stop_fixture_host(exe.parent)
if sys.argv[3] in ("full","resume","interrupt","tray","organize"):
    root=base/"imTageOL"
    tasks=json.loads((root/".imtage"/"queue.json").read_text())["tasks"]
    assert tasks
    for job in tasks.values():
        if sys.argv[3] in ("interrupt","tray"):
            assert job["state"]=="paused",job["state"]
            print("verified persisted pause after window close")
            continue
        assert job["state"]=="done",job["state"]
        with sqlite3.connect((data/"rust-library.sqlite3").as_uri()+"?mode=ro",uri=True) as db:
            path,sha=db.execute("select p.path,a.sha from art_pages a join photos p on p.id=a.photo where p.id=?",[job["existing"]]).fetchone()
            assert Path(path).is_file() and hashlib.sha256(Path(path).read_bytes()).hexdigest()==sha==job["meta"]["sha"]
            print("verified file, work page and SHA-256",Path(path).name)
