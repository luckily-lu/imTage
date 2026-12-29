"""Profile scrolling in the packaged Windows WebView. Requires psutil and websocket-client."""
import argparse
import ctypes
import json
import math
import os
import socket
import sqlite3
import statistics
import time
import uuid
from ctypes import wintypes as w
from pathlib import Path
from urllib.request import urlopen

import psutil
import websocket
from windows_startup import close_window, launch


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("installation", type=Path)
    parser.add_argument("--minutes", type=float, default=30)
    parser.add_argument("--rows", type=int, default=50000)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--reader", action="store_true", help="profile 30 large originals in the actual reader")
    args = parser.parse_args()
    exe = (args.installation / "imtage.exe").resolve()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    os.environ["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = (
        f"--remote-debugging-port={port} --remote-debugging-address=127.0.0.1 --disable-backgrounding-occluded-windows")
    user = ctypes.WinDLL("user32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CloseHandle.argtypes = [w.HANDLE]
    kernel.WaitForSingleObject.argtypes = [w.HANDLE, w.DWORD]
    user.CreateDesktopW.argtypes = [w.LPCWSTR, w.LPCWSTR, ctypes.c_void_p, w.DWORD, w.DWORD, ctypes.c_void_p]
    user.CreateDesktopW.restype = w.HANDLE
    user.CloseDesktop.argtypes = [w.HANDLE]
    name = "imtage-scroll-" + uuid.uuid4().hex
    desk = user.CreateDesktopW(name, None, None, 0, 0x1ff, None)
    if not desk:
        raise ctypes.WinError(ctypes.get_last_error())
    proc = launch(exe, name)
    ws = None
    try:
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            try:
                with urlopen(f"http://127.0.0.1:{port}/json/list", timeout=.5) as reply:
                    tabs = json.load(reply)
                target = next(t for t in tabs if t["type"] == "page" and "imtage.localhost" in t["url"])
                ws = websocket.create_connection(target["webSocketDebuggerUrl"], suppress_origin=True, timeout=120)
                break
            except (OSError, StopIteration):
                time.sleep(.05)
        if ws is None:
            raise RuntimeError("the isolated WebView did not expose its profiling endpoint")
        serial = 0

        def evaluate(expression):
            nonlocal serial
            serial += 1
            ws.send(json.dumps(dict(id=serial, method="Runtime.evaluate",
                                    params=dict(expression=expression, awaitPromise=True, returnByValue=True))))
            while True:
                msg = json.loads(ws.recv())
                if msg.get("id") == serial:
                    result = msg["result"]
                    if "exceptionDetails" in result:
                        raise RuntimeError(result["exceptionDetails"]["exception"]["description"])
                    return result["result"].get("value")

        if args.reader:
            data = Path(os.environ.get("IMTAGE_DATA_DIR", exe.parent / "imTage-rust-data")).resolve()
            db = sqlite3.connect((data / "rust-library.sqlite3").as_uri() + "?mode=ro", uri=True)
            ids = [str(row[0]) for row in db.execute("select id,path from photos where archived=0 and missing=0 "
                    "and recycled=0 and bytes>0 and width*height between 3000000 and 48000000 "
                    "order by bytes desc,id desc limit 300") if Path(row[1]).is_file()][:30]
            if len(ids) != 30:
                raise ValueError("need 30 accessible large originals in the fixture")
            result = evaluate(r"""(async ids => {
              while (!window.AlbumViewer || !document.querySelector('#wall .tile')) await new Promise(r=>setTimeout(r,20));
              const items=await Promise.all(ids.map(async id=>{
                const p=await HostLibrary.json('/v1/photos/'+id);
                return {...p,w:p.width,h:p.height,title:id,tags:[],src:HostLibrary.thumbnail(id,p.thumbnailVersion),
                  originalSrc:'/v1/photos/'+id+'/original?v='+p.thumbnailVersion};
              }));
              const samples=[];
              try {
                for(let i=0;i<items.length;i++){
                  const start=performance.now();
                  if(i===0) AlbumViewer.open({items,index:0});
                  else document.querySelector('#viewer .av-next').click();
                  while(!Array.from(document.querySelectorAll('#viewer .av-frame')).some(im=>
                    im.src.startsWith('blob:') && im.alt===ids[i] && im.complete && im.naturalWidth)){
                    if(performance.now()-start>12000) throw Error('original did not reach reader');
                    await new Promise(requestAnimationFrame);
                  }
                  await new Promise(requestAnimationFrame);
                  samples.push({bytes:items[i].bytes,pixels:items[i].w*items[i].h,ms:performance.now()-start});
                }
                return samples;
              } finally {AlbumViewer.close();}
            })(""" + json.dumps(ids) + ")")
            report = {"n":len(result), "p95_ms":round(sorted(s["ms"] for s in result)[28],2),
                      "max_ms":max(s["ms"] for s in result), "samples":result}
            args.output.write_text(json.dumps(report,indent=2),encoding="utf-8")
            print({k:v for k,v in report.items() if k!="samples"},flush=True)
            return
        evaluate(r"""(async () => {
          const deadline = performance.now() + 20000;
          while (!document.querySelector('#wall [data-photo-tile] img')?.naturalWidth) {
            if (performance.now() > deadline) throw Error('first thumbnail timed out');
            await new Promise(r => setTimeout(r, 50));
          }
          window.benchIDs = new Set();
          window.benchFetch = window.fetch;
          window.fetch = async (...args) => {
            const response = await benchFetch(...args);
            if (/\/v1\/photos\?/.test(String(args[0]))) {
              const json = await response.clone().json();
              for (const item of json.items || []) benchIDs.add(item.id);
            }
            return response;
          };
        })()""")
        seen, deadline = 0, time.monotonic() + 300
        while seen < args.rows and time.monotonic() < deadline:
            seen = evaluate("""(async () => {
              const scroller = document.getElementById('scroller');
              for (let i=0;i<10;i++) {
                scroller.scrollTop = scroller.scrollHeight;
                await new Promise(r=>setTimeout(r,25));
              }
              return benchIDs.size;
            })()""")
        evaluate("window.fetch=benchFetch;delete window.benchFetch;delete window.benchIDs;true")
        if seen < args.rows:
            raise RuntimeError(f"only loaded {seen} photos before the preload deadline")
        print(f"preloaded {seen} photos", flush=True)
        samples, intervals = [], []
        start = time.monotonic()
        desktop = psutil.Process(proc.pid)
        while time.monotonic() - start < args.minutes * 60:
            frames = evaluate("""(async () => {
              const scroller=document.getElementById('scroller'), mid=scroller.scrollHeight*.53;
              scroller.scrollTop=mid;
              let last=await new Promise(requestAnimationFrame); const frames=[];
              for(let i=0;i<120;i++){
                scroller.scrollTop=mid+(i<60?i:120-i)*60;
                const now=await new Promise(requestAnimationFrame);
                frames.push(now-last);last=now;
              }
              return frames;
            })()""")
            intervals.extend(frames)
            processes = [desktop, *desktop.children(recursive=True)]
            resources = {}
            for p in processes:
                try:
                    name = p.name()
                    vals = resources.setdefault(name, [0, 0])
                    vals[0] += p.memory_info().rss
                    vals[1] += p.num_handles()
                except psutil.NoSuchProcess:
                    pass
            samples.append(dict(seconds=round(time.monotonic()-start, 1), resources=resources))
            ordered = sorted(intervals)
            report = dict(photos=seen, frames=len(ordered), median_ms=statistics.median(ordered),
                          p95_ms=ordered[math.ceil(.95*len(ordered))-1], max_ms=ordered[-1], samples=samples)
            args.output.write_text(json.dumps(report), encoding="utf-8")
            time.sleep(max(0, min(8, args.minutes*60 - (time.monotonic()-start))))
        print("elapsed", round(time.monotonic()-start), "seconds; p95", report["p95_ms"], flush=True)
    finally:
        if ws:
            ws.close()
        close_window(user, desk, proc.pid)
        if kernel.WaitForSingleObject(proc.process, 10000) != 0:
            p = psutil.Process(proc.pid)
            for child in p.children(recursive=True):
                child.terminate()
            p.terminate()
        kernel.CloseHandle(proc.thread)
        kernel.CloseHandle(proc.process)
        user.CloseDesktop(desk)


if __name__ == "__main__":
    main()
