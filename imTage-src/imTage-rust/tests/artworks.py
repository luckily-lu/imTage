"""End-to-end offline checks against disposable libraries; requires Pillow."""
import hashlib
import io
import json
import socket
import sqlite3
import subprocess
import sys
import os
import time
import uuid
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import urlencode
from PIL import Image

exe, base = [Path(p).resolve() for p in sys.argv[1:]]
base.mkdir(exist_ok=False)
root = base / "imTageOL"
for name in ("pixiv", "danbooru", "yandere", "safebooru", ".imtage"):
    (root / name).mkdir(parents=True)
with socket.socket() as probe:
    probe.bind(("127.0.0.1", 0))
    port = probe.getsockname()[1]
host = None
token = ""
def api(path, data=None, expected=200, **query):
    c=HTTPConnection("127.0.0.1",port,timeout=30)
    c.request("GET" if data is None else "POST","/v1/"+path+"?"+urlencode(query),
              None if data is None else json.dumps(data).encode(),
              {"Authorization":"Bearer "+token,"Content-Type":"application/json","Idempotency-Key":uuid.uuid4().hex})
    r=c.getresponse()
    v=json.loads(r.read())
    c.close()
    if r.status==503 and v.get("error")=="HOST_INITIALIZING":raise ConnectionError()
    if expected == "error":
        assert r.status!=200, v
    elif r.status!=expected:
        raise AssertionError((path,r.status,v))
    return v

def start(name):
    global host,token,db
    data=base/name
    host=subprocess.Popen([exe,"--data",data,"--port",str(port),"--lan-port","0","--discovery-port","0"],
                          creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
    for _ in range(150):
        assert host.poll() is None
        try:
            token=(data/"local-token").read_text().strip()
            assert Path(api("admin/status")["dataDir"]).resolve()==data
            db=sqlite3.connect((data/"rust-library.sqlite3").as_uri()+"?mode=ro",uri=True)
            return
        except OSError: time.sleep(.1)
    raise TimeoutError(name)
def stop():
    global host
    db.close()
    api("admin/shutdown",{})
    host.wait(15)
    host=None

def save(n,site="pixiv",image=None,expected=200,**kw):
    out=io.BytesIO()
    Image.new("RGB",(200+n,115+n),(20+n*3,30,165)).save(out,["PNG","WEBP","JPEG"][n%3])
    b=out.getvalue() if image is None else image
    staged=root/".imtage"/f"{site}_111_p{n}.ready"
    if not staged.exists(): staged.write_bytes(b)
    body=dict(site=site,remote="111",page=n,total=12,title="Fixture",author="test",siteTags=["长发","test_art"],siteTagIds=["long hair","test art"],
              sha=hashlib.sha256(b).hexdigest(),root=str(root),**kw)
    return api("admin/artwork/ingest",body,expected)
def info():return api("admin/artwork",dict(op="info",workId=1))
def wall(**kw):return api("photos",**kw)["items"]
def count(**kw):return api("photos/count",**kw)["count"]
def change(n,action,single=False,**kw):
    p=next(p for p in info()["pages"] if p["page"]==n)
    v=api("actions",dict(ids=[p["id"]],versions={p["id"]:p["version"]},action=action,pageOnly=single,**kw))["items"][0]
    assert v["ok"],v
    return {p["id"]:v["undoPages"]}

try:
    start("original")
    assert db.execute("pragma user_version").fetchone()[0]==9
    assert save(6)["state"]=="done"
    assert wall()[0]["page"]==6
    save(1)
    assert count()==1 and wall()[0]["savedCount"]==2
    for n in range(11):save(n)
    assert len(info()["pages"])==11 and wall()[0]["savedCount"]==11
    save(11,image=b"bad",expected="error")
    (root/".imtage"/"pixiv_111_p11.ready").unlink()
    change(0,"tag_block",tag="test art")
    change(0,"tag_add",tag="custom")
    change(1,"tag_add",True,tag="aaa")
    change(6,"tag_add",True,tag="bbb")
    unusual = 'quote"\0tail'
    change(6,"tag_add",True,tag=unusual)
    assert count(include="aaa,bbb")==1 and count(include="aaa",exclude="bbb")==0
    assert count(include="test art")==0
    save(11)
    save(11)
    assert wall()[0]["savedCount"]==12
    assert len(wall(sort="random",seed="work"))==1
    assert count(include="test art")==0 and count(include="custom")==1
    assert count(include="long hair")==1
    manifest=json.loads((root/".imtage"/"pixiv_111.json").read_text(encoding="utf-8"))
    assert manifest["siteTags"][0]=="长发" and manifest["pages"][6]["manual"][unusual]==1
    assert db.execute("select count(*) from photos").fetchone()[0]==12
    assert db.execute("select count(*) from sources where auto_tag=0").fetchone()[0]==1
    print("12 pages, partial save, retry, SHA, cross-page filters, WebP OK",flush=True)
    def favorite_tags(**query):
        return api("tags",favorites="true",**query)["items"]
    assert not favorite_tags()
    change(6,"favorite",True,value=True)
    assert wall()[0]["partialFavorite"] and count(favorites="true")==1
    tags=favorite_tags()
    assert any(t["id"]=="bbb" for t in tags)
    assert favorite_tags(offset=1,limit=1)[0]["id"]==tags[1]["id"]
    favorites=api("admin/artwork",dict(op="favorites"))["items"]
    assert len(favorites)==1 and favorites[0]["saved"]["partialFavorite"]
    undo=change(0,"favorite",value=True)
    assert not wall()[0]["partialFavorite"]
    change(0,"favorite",value=False,undoPages=undo)
    assert [p["page"] for p in info()["pages"] if p["favorite"]]==[6]
    api("admin/artwork",dict(op="read",workId=1,page=6))
    assert wall()[0]["page"]==6
    change(6,"trash",True)
    assert count(trash="true")==1 and wall()[0]["page"]==5 and count(include="bbb")==0
    assert save(6)["state"]=="trash"
    undo=change(0,"trash")
    assert count()==0 and count(trash="true")==1
    change(0,"restore",undoPages=undo)
    assert wall()[0]["savedCount"]==11 and count(trash="true")==1
    change(6,"restore",True)
    assert count(include="bbb")==1 and wall()[0]["page"]==6
    change(9,"trash",True)
    assert save(0,"danbooru")["state"]=="duplicate"
    assert save(0,"danbooru",force=True)["state"]=="done" and count()==2
    (root/"yandere"/"111_p1.webp").write_bytes(b"occupied")
    save(1,"yandere",force=True,expected="error")
    assert (root/"yandere"/"111_p1.webp").read_bytes()==b"occupied"
    (root/"yandere"/"111_p1.webp").unlink()
    print("hearts, trash, exact undo, collision, cross-site duplicate OK",flush=True)
    with sqlite3.connect(base/"original"/"rust-library.sqlite3") as writer:
        writer.execute("create trigger fail_ingest before insert on art_pages when new.page=2 begin select raise(abort,'fixture abort');end")
        writer.commit()
        save(2,"safebooru",force=True,expected="error")
        assert (root/"safebooru"/"111_p2.jpg").is_file()
        writer.execute("drop trigger fail_ingest")
        writer.commit()
    assert save(2,"safebooru",force=True)["state"]=="done"
    stop()
    start("original")
    assert next(p for p in wall() if p["site"]=="pixiv")["page"]==6
    assert count(include="aaa,bbb")==1
    stop()
    print("transaction rollback and restart OK",flush=True)
    start("rebuilt")
    api("admin/import",dict(path=str(root),autoTag=True))
    for _ in range(150):
        time.sleep(.1)
        state=db.execute("select state,error from tasks order by id desc limit 1").fetchone()
        if state and state[0] not in ("queued","running","counting"):break
    print("reimport task",state,flush=True)
    assert count()==3 and count(trash="true")==1,wall()
    p=next(p for p in wall() if p["site"]=="pixiv")
    assert p["page"]==6 and p["partialFavorite"] and p["savedCount"]==11
    assert count(include="aaa,bbb")==1
    assert db.execute("select auto_tag from sources").fetchone()[0]==0
    assert count(include="test art,custom")==0
    # The reimport contains the Pixiv work plus the two single-page copies.
    assert count(include="long hair")==3
    assert not db.execute("select 1 from tags where id='长发'").fetchone()
    print("offline manifest recovery including translated tags OK",flush=True)
    if os.getenv("IMTAGE_TEST_AI"):
        wid=p["workId"]
        data=api("admin/artwork",dict(op="info",workId=wid))
        first=data["pages"][0]
        v=api("actions",dict(ids=[first["id"]],versions={first["id"]:first["version"]},action="tag_block",tag="no humans"))
        assert v["items"][0]["ok"]
        api("admin/sources/update",dict(sourceId="1",autoTag=True))
        for attempt in range(2):
            if attempt:
                api("admin/tagging/retag",dict(sourceId="1",confirmed=True))
            for _ in range(600):
                time.sleep(.25)
                if db.execute("select count(*) from photos where recycled=0 and cl_done=1").fetchone()[0]==13:break
            else: raise AssertionError(str(api("admin/tagging"))[:500])
            assert not any(t["id"]=="no humans" for t in api("photos/"+first["id"])["tags"])
            assert count(include="aaa,bbb")==1
            assert count(include="custom")==1
            print("AI pass",attempt+1,"kept manual corrections and cross-page filters",flush=True)
    if os.getenv("IMTAGE_TEST_LIMITS"):
        out=io.BytesIO()
        Image.new("RGB",(10000,10000),(120,132,164)).save(out,"JPEG")
        assert save(0,"yandere",image=out.getvalue())["state"]=="done"
        out=io.BytesIO()
        Image.new("RGB",(3600,3600),(80,119,102)).save(out,"PNG",compress_level=0)
        assert len(out.getvalue())>32*1024*1024
        assert save(5,"yandere",image=out.getvalue())["state"]=="done"
        out=io.BytesIO()
        Image.new("L",(10001,10000),5).save(out,"PNG")
        # This exercises host ingestion directly, bypassing the network download limit.
        assert save(2,"yandere",image=out.getvalue())["state"]=="done"
        out=io.BytesIO()
        Image.new("1",(20001,15000)).save(out,"PNG")
        result=save(3,"yandere",image=out.getvalue(),expected="error")
        assert "3 亿" in str(result),result
        (root/".imtage"/"yandere_111_p3.ready").unlink()
        blob=root/".imtage"/"yandere_111_p3.ready"
        with blob.open("xb") as f:f.truncate(256*1024*1024+1)
        result=save(3,"yandere",image=b"",expected="error")
        assert "256 MiB" in str(result),result
        blob.unlink()
        for ext in ["WEBP","PNG"]:
            out=io.BytesIO()
            Image.new("RGB",(128,128),"red").save(out,ext,save_all=True,append_images=[Image.new("RGB",(128,128),"blue")])
            resp=save(4,"yandere",image=out.getvalue(),expected="error")
            assert "仅支持静态图片" in str(resp),resp
            (root/".imtage"/"yandere_111_p4.ready").unlink()
        print("100MP+, 37MiB PNG accepted, >300MP, 256MiB+1 and animations rejected")
    stop()
finally:
    if host and host.poll() is None:host.terminate();host.wait()
