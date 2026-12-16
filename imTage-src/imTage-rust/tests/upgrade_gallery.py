"""Verify a real v6 -> current host upgrade without touching installed data."""
import json
import sqlite3
import subprocess
import sys
import time
import uuid
from pathlib import Path
from http.client import HTTPConnection
from PIL import Image

old,new,base=(Path(s).resolve() for s in sys.argv[1:])
base.mkdir(exist_ok=False)
files=base/"ordinary"
files.mkdir()
data=base/"imTage-rust-data"
for n in range(2):
    Image.new("RGB",(144,160+n),"green").save(files/f"1234_p{n}.png")
port=49875
def api(route,body=None):
    c=HTTPConnection("127.0.0.1",port,timeout=10)
    c.request("GET" if body is None else "POST","/v1/"+route,None if body is None else json.dumps(body).encode(),{
        "Authorization":"Bearer "+(data/"local-token").read_text().strip(),"Content-Type":"application/json","Idempotency-Key":uuid.uuid4().hex})
    r=c.getresponse()
    result=json.loads(r.read())
    c.close()
    if r.status==503 and result.get("error")=="HOST_INITIALIZING":raise ConnectionError()
    assert r.status==200,result
    return result
def check(exe,version):
    p=subprocess.Popen([exe,"--data",data,"--port",str(port),"--lan-port",str(port+1),"--discovery-port",str(port+2)],creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        for _ in range(150):
            assert p.poll() is None
            try:
                assert Path(api("admin/status")["dataDir"]).resolve()==data
                break
            except OSError: time.sleep(.1)
        if version==6:
            api("admin/import",{"path":str(files),"autoTag":False})
            for _ in range(100):
                if api("photos/count")["count"]==2:break
                time.sleep(.1)
            pic=api("photos")["items"][0]
            for op in ["favorite","tag_add"]:
                r=api("actions",{"action":op,"value":True,"tag":"keep this","ids":[pic["id"]],"versions":{pic["id"]:pic["version"]}})["items"][0]
                assert r["ok"]
                pic["version"]=r["version"]
        db=sqlite3.connect((data/"rust-library.sqlite3").as_uri()+"?mode=ro",uri=True)
        assert db.execute("pragma user_version").fetchone()[0]==version
        pages=api("photos")["items"]
        assert len(pages)==2 and not any("workId" in i for i in pages)
        assert sum(i["favorite"] for i in pages)==1
        snapshot=[db.execute("select * from "+table+" order by 1,2").fetchall() for table in ("photos","assignments","folders","sources")]
        db.close()
        api("admin/shutdown",{})
        assert p.wait(15)==0
        return snapshot
    finally:
        if p.poll() is None:p.terminate();p.wait()

assert check(old,6)==check(new,7)
print("v6 to v7 OK. Ordinary files with page-like names kept distinct. Photo rows, assignments, source and folders identical.")
