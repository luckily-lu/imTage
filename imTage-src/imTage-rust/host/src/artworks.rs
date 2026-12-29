//! A photo stays the unit of storage and inference. Only the representative of
//! each (work, trash) partition contributes weights to the wall and tag index.
use crate::{import, stats, store::*};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::Write,
    path::{Path, PathBuf},
};

pub fn enabled(db: &Connection) -> Result<bool> {
    Ok(db
        .prepare_cached("select exists(select 1 from art_pages)")?
        .query_row([], |r| r.get(0))?)
}
pub fn membership(db: &Connection, id: i64) -> Result<Option<i64>> {
    Ok(db
        .prepare_cached("select work from art_pages where photo=?")?
        .query_row([id], |r| r.get(0))
        .optional()?)
}
fn pages(db: &Connection, work: i64) -> Result<Vec<Value>> {
    Ok(db.prepare_cached("select a.photo,a.page,p.version,p.recycled,a.fav,p.width,p.height,p.thumb_version,p.name,p.bytes,p.format,p.missing,a.sha,p.archived,p.animated
      from art_pages a cross join photos p on p.id=a.photo where a.work=? order by a.page")?
      .query_map([work],|r|Ok(json!({"id":r.get::<_,i64>(0)?.to_string(),"page":r.get::<_,i64>(1)?,
        "version":r.get::<_,i64>(2)?,"recycled":r.get::<_,i64>(3)?,"favorite":r.get::<_,bool>(4)?,
        "width":r.get::<_,i64>(5)?,"height":r.get::<_,i64>(6)?,"thumbnailVersion":r.get::<_,i64>(7)?,
        "name":r.get::<_,String>(8)?,"bytes":r.get::<_,i64>(9)?,"format":r.get::<_,String>(10)?,
        "missing":r.get::<_,bool>(11)?||r.get::<_,bool>(13)?,"sha":r.get::<_,String>(12)?,
        "animated":r.get::<_,bool>(14)?})))?.collect::<rusqlite::Result<_>>()?)
}
fn pid(p: &Value) -> i64 {
    p["id"].as_str().unwrap().parse().unwrap()
}

pub fn project(host: &Host, db: &Connection, work: i64) -> Result<()> {
    // Drive the joins from this work. Starting at the active photo index scans
    // the whole library on each import, edit or inference batch.
    let all = db.prepare_cached(
        "select m.photo,p.recycled<>0,m.fav from art_pages m cross join photos p on p.id=m.photo
         where m.work=? and p.archived=0 and p.missing=0 order by m.page",
    )?.query_map([work], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, bool>(1)?, r.get::<_, bool>(2)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut batch = stats::StatsBatch::default();
    // Keep per-page manual overrides and inference scores intact. A synthetic
    // assignment on the representative only carries weight, never a score.
    let mut old = vec![];
    for &(id, _, _) in all.iter().filter(|p| !p.1) {
        let tags = stats::load_effective_photo_tags(db, id)?;
        // Only the first live page can gain weight. All others can only lose it.
        if old.is_empty() || !tags.is_empty() {
            old.push((id, tags));
        }
    }
    db.prepare_cached("update assignments set weight_q=null where photo in(select photo from art_pages where work=?) and weight_q is not null")?
        .execute([work])?;
    db.execute("update art_pages set hidden=1 where work=?", [work])?;
    db.execute(
        "update photos set favorite=0 where id in(select photo from art_pages where work=?)",
        [work],
    )?;
    for trash in [false, true] {
        let mut scope = all.iter().filter(|p| p.1 == trash);
        let Some(&(rep, _, _)) = scope.clone().next() else {
            continue;
        };
        db.execute("update art_pages set hidden=0 where photo=?", [rep])?;
        db.execute(
            "update photos set favorite=? where id=?",
            params![scope.any(|p| p.2), rep],
        )?;
        db.prepare_cached("insert into assignments(photo,tid,weight_q)
          select ?1,a.tid,
            coalesce(
              max(case when a.manual>=0 then a.score_q end),
              max(case when a.manual=1 then 10001 end)
            )
          from art_pages m cross join photos p on p.id=m.photo cross join assignments a on a.photo=m.photo
          where m.work=?2 and (p.recycled>0)=?3 and p.archived=0 and p.missing=0
          group by a.tid
          having coalesce(
            max(case when a.manual>=0 then a.score_q end),
            max(case when a.manual=1 then 10001 end)
          ) is not null
          on conflict(photo,tid) do update set weight_q=excluded.weight_q")?
            .execute(params![rep, work, trash])?;
    }
    for (id, before) in old {
        let after = stats::load_effective_photo_tags(db, id)?;
        if before != after {
            let state = stats::load_photo_state(db, id)?.context("照片已移除")?;
            batch.edit_photo(host, db, &state, &before, &after)?;
        }
    }
    batch.flush(db)?;
    Ok(())
}
pub fn hidden_count(db: &Connection, folders: Option<&[i64]>, trash: bool) -> Result<i64> {
    let folders = folders.map(|ids| ids.iter().copied().collect::<HashSet<_>>());
    let mut n = 0;
    let mut stmt=db.prepare_cached("select p.folder,count(*) from art_pages a indexed by art_hidden cross join photos p on p.id=a.photo where a.hidden=1 and p.archived=0 and p.missing=0 and (p.recycled>0)=? group by p.folder")?;
    let mut rows = stmt.query([trash])?;
    while let Some(r) = rows.next()? {
        let folder: i64 = r.get(0)?;
        if folders.as_ref().is_none_or(|ids| ids.contains(&folder)) {
            n += r.get::<_, i64>(1)?;
        }
    }
    Ok(n)
}
fn info(db: &Connection, work: i64) -> Result<Value> {
    Ok(db.prepare_cached("select site,remote,total,title,author,last,heart,tags,rating,gore,ai from artworks where id=?")?.query_row([work],|r|Ok(json!({
      "workId":work,"site":r.get::<_,String>(0)?,"remote":r.get::<_,String>(1)?,"total":r.get::<_,i64>(2)?,
      "title":r.get::<_,String>(3)?,"author":r.get::<_,String>(4)?,"last":r.get::<_,i64>(5)?,
      "heart":r.get::<_,bool>(6)?,"siteTags":serde_json::from_str::<Value>(&r.get::<_,String>(7)?).unwrap_or_default(),
      "rating":r.get::<_,String>(8)?,"gore":r.get::<_,bool>(9)?,"ai":r.get::<_,bool>(10)?
    })))?)
}
pub fn decorate(db: &Connection, result: &mut Value) -> Result<()> {
    let Some(items) = result["items"].as_array_mut() else {
        return Ok(());
    };
    if items.is_empty() {
        return Ok(());
    }
    // Keep the wall order, and return only the nearest cover in each partition.
    // The local API must not expose site tags, ratings or other online fields.
    let keys: Vec<_> = items.iter().map(|i| (pid(i), i["trashed"] == true)).collect();
    let mut stmt = db.prepare_cached(
        "with covers as (
           select i.key as pos, m.work, a.photo, a.page,
                  row_number() over pages as rank, count(*) over pages as total,
                  sum(a.fav) over pages as favorites
           from json_each(?1) i
           cross join art_pages m on m.photo=i.value->>0
           join artworks w on w.id=m.work
           cross join art_pages a on a.work=m.work
           cross join photos p on p.id=a.photo
           where p.archived=0 and p.missing=0 and (p.recycled<>0)=(i.value->>1)
           window pages as (partition by i.key order by abs(a.page-w.last), a.page
                            rows between unbounded preceding and unbounded following)
         )
         select c.pos,c.total,c.favorites,c.page,c.photo,p.width,p.height,p.thumb_version,
                p.bytes,p.format,p.animated,w.id,w.site,w.remote,w.total,w.title,w.author
         from covers c join photos p on p.id=c.photo join artworks w on w.id=c.work
         where c.rank=1",
    )?;
    let mut hits = stmt.query([serde_json::to_string(&keys)?])?;
    while let Some(row) = hits.next()? {
        let item = &mut items[row.get::<_, usize>(0)?];
        let count: i64 = row.get(1)?;
        let favorites: i64 = row.get(2)?;
        item["partialFavorite"] = json!(favorites > 0 && favorites < count);
        item["savedCount"] = json!(count);
        item["page"] = json!(row.get::<_, i64>(3)?);
        item["coverId"] = json!(row.get::<_, i64>(4)?.to_string());
        item["width"] = json!(row.get::<_, i64>(5)?);
        item["height"] = json!(row.get::<_, i64>(6)?);
        item["thumbnailVersion"] = json!(row.get::<_, i64>(7)?);
        item["bytes"] = json!(row.get::<_, i64>(8)?);
        item["format"] = json!(row.get::<_, String>(9)?);
        item["animated"] = json!(row.get::<_, bool>(10)?);
        item["workId"] = json!(row.get::<_, i64>(11)?);
        item["site"] = json!(row.get::<_, String>(12)?);
        item["remote"] = json!(row.get::<_, String>(13)?);
        item["total"] = json!(row.get::<_, i64>(14)?);
        item["title"] = json!(row.get::<_, String>(15)?);
        item["author"] = json!(row.get::<_, String>(16)?);
    }
    Ok(())
}
fn apply_rule(db: &Connection, work: i64, photo: Option<i64>, tid: i64, value: i64) -> Result<()> {
    ensure!((-1..=1).contains(&value), "无效标签");
    if let Some(id) = photo {
        db.prepare_cached("insert into assignments(photo,tid,manual) values(?,?,?) on conflict(photo,tid) do update set manual=excluded.manual")?
            .execute(params![id, tid, value])?;
    } else {
        db.prepare_cached("insert into art_rules values(?,?,?) on conflict(work,tid) do update set manual=excluded.manual")?
            .execute(params![work, tid, value])?;
    }
    Ok(())
}
pub fn change(
    host: &Host,
    db: &Connection,
    work: i64,
    id: i64,
    body: &Value,
    tid: Option<i64>,
) -> Result<Value> {
    let op = body["action"].as_str().unwrap();
    let all = pages(db, work)?;
    let target = all
        .iter()
        .find(|p| pid(p) == id)
        .context("PHOTO_NOT_FOUND")?;
    let key = id.to_string();
    ensure!(
        target["version"] == body["versions"][&key],
        "VERSION_CONFLICT"
    );
    let undo = &body["undoPages"][&key];
    let single = body["pageOnly"] == true;
    let mut before = json!({"pages":{}});
    let mut pixiv_sync: Option<Value> = None;
    if !single && op == "favorite" {
        let meta = info(db, work)?;
        let new_val = undo["heart"]
            .as_bool()
            .or(body["value"].as_bool())
            .context("缺少收藏状态")?;
        before["heart"] = meta["heart"].clone();
        db.execute(
            "update artworks set heart=? where id=?",
            params![new_val, work],
        )?;
        if meta["site"].as_str() == Some("pixiv") {
            let remote = meta["remote"].as_str().unwrap_or("");
            if !remote.is_empty() {
                pixiv_sync = Some(json!({"remote": remote, "value": new_val}));
            }
        }
    }
    let manual = match op {
        "tag_add" => 1,
        "tag_block" => -1,
        _ => 0,
    };
    if !single && let Some(tid) = tid {
        let prev: Option<i64> = db
            .query_row(
                "select manual from art_rules where work=? and tid=?",
                params![work, tid],
                |r| r.get(0),
            )
            .optional()?;
        before["rule"] = json!(prev);
        if !undo.is_null() && undo["rule"].is_null() {
            db.execute(
                "delete from art_rules where work=? and tid=?",
                params![work, tid],
            )?;
        } else {
            apply_rule(db, work, None, tid, undo["rule"].as_i64().unwrap_or(manual))?;
        }
    }
    let mut batch = stats::StatsBatch::default();
    for p in &all {
        let photo = pid(p);
        let k = photo.to_string();
        let pre = &undo["pages"][&k];
        if single && photo != id || p["missing"] == true {
            continue;
        }
        if !undo.is_null() {
            if pre.is_null() {
                continue;
            }
        } else if !single && tid.is_none() && (p["recycled"] != 0) != (target["recycled"] != 0) {
            continue;
        }
        if op == "favorite" {
            before["pages"][&k] = p["favorite"].clone();
            db.prepare_cached("update art_pages set fav=? where photo=?")?.execute(params![
                    pre.as_bool()
                        .or(body["value"].as_bool())
                        .context("缺少收藏状态")?,
                    photo
                ],
            )?;
        } else if let Some(t) = tid {
            let old: i64 = db
                .prepare_cached("select manual from assignments where photo=? and tid=?")?
                .query_row(params![photo, t], |r| r.get(0))
                .optional()?
                .unwrap_or(0);
            before["pages"][&k] = json!(old);
            apply_rule(db, work, Some(photo), t, pre.as_i64().unwrap_or(manual))?;
        } else {
            ensure!(matches!(op, "trash" | "restore"), "无效操作");
            let state = stats::load_photo_state(db, photo)?.context("照片不存在")?;
            before["pages"][&k] = p["recycled"].clone();
            let time = pre
                .as_i64()
                .unwrap_or_else(|| if op == "trash" { now() } else { 0 });
            ensure!(time >= 0, "无效时间");
            db.prepare_cached("update photos set recycled=? where id=?")?
                .execute(params![time, photo])?;
            let new = stats::load_photo_state(db, photo)?.unwrap();
            if state.is_visible() != new.is_visible() {
                let eff = stats::load_effective_photo_tags(db, photo)?;
                if state.is_visible() {
                    batch.edit_photo(host, db, &state, &eff, &[])?;
                } else {
                    batch.edit_photo(host, db, &new, &[], &eff)?;
                }
                batch.edit_folder(Some(&state), Some(&new));
            }
        }
    }
    batch.flush(db)?;
    db.execute(
        "update photos set version=version+1 where id in(select photo from art_pages where work=?)",
        [work],
    )?;
    project(host, db, work)?;
    dirty(db, work)?;
    let mut out = json!({"id":key,"ok":true,"version":target["version"].as_i64().unwrap()+1,"undoPages":before});
    if let Some(sync) = pixiv_sync {
        out["pixivSync"] = sync;
    }
    Ok(out)
}

fn dirty(db: &Connection, work: i64) -> Result<()> {
    db.execute("update artworks set dirty=1 where id=?", [work])?;
    Ok(())
}
pub fn is_root(root: &Path) -> bool {
    root.file_name()
        .is_some_and(|n| n.eq_ignore_ascii_case("imTageOL"))
        && root.join(".imtage").is_dir()
}
fn site_id(data: &Value) -> Result<(&str, &str)> {
    let site = data["site"].as_str().unwrap_or("");
    let id = data["remote"].as_str().unwrap_or("");
    ensure!(
        matches!(site, "pixiv" | "danbooru" | "yandere" | "safebooru")
            && id.len() <= 20
            && !id.is_empty()
            && id.bytes().all(|n| n.is_ascii_digit()),
        "无效图源或作品编号"
    );
    Ok((site, id))
}
fn checked(root: &Path, dir: &str) -> Result<PathBuf> {
    let path = root.join(dir);
    ensure!(path.canonicalize()? == path, "目录链接已变更");
    Ok(path)
}
pub fn export(db: &Connection, work: i64) -> Result<()> {
    let mut data = info(db, work)?;
    let (site, id) = site_id(&data)?;
    let root=PathBuf::from(db.query_row("select s.path from artworks a join sources s on s.id=a.source where a.id=? and s.removed=0",[work],|r|r.get::<_,String>(0))?);
    let path = checked(&root, ".imtage")?.join(format!("{site}_{id}.json"));
    // One ordered scan replaces a full page object and a tag query per file.
    let mut stmt = db.prepare_cached(
        "select m.page,p.name,m.sha,m.fav,p.recycled,t.id,a.manual
         from art_pages m cross join photos p on p.id=m.photo
         left join assignments a on a.photo=m.photo and a.manual<>0
         left join tags t on t.tid=a.tid
         where m.work=? order by m.page",
    )?;
    let mut rows = stmt.query([work])?;
    let mut list: Vec<Value> = Vec::new();
    while let Some(r) = rows.next()? {
        let page = r.get::<_, i64>(0)?;
        if list.last().is_none_or(|entry| entry["page"] != page) {
            list.push(json!({
                "page":page, "file":format!("{site}/{}", r.get::<_, String>(1)?),
                "sha":r.get::<_, String>(2)?, "favorite":r.get::<_, bool>(3)?,
                "recycled":r.get::<_, i64>(4)?, "manual":{}
            }));
        }
        if let Some(tag) = r.get::<_, Option<String>>(5)? {
            list.last_mut().unwrap()["manual"][tag] = json!(r.get::<_, i64>(6)?);
        }
    }
    data.as_object_mut().unwrap().remove("workId");
    data["schema"] = json!(1);
    data["rules"] = Value::Object(db.prepare_cached(
        "select t.id,a.manual from art_rules a join tags t using(tid) where a.work=?"
    )?.query_map([work], |r| Ok((r.get(0)?, json!(r.get::<_, i64>(1)?))))?
        .collect::<rusqlite::Result<_>>()?);
    data["pages"] = Value::Array(list);
    let tmp = path.with_extension(format!("{}.tmp", &secret()[..16]));
    let mut file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&tmp)?;
    file.write_all(&serde_json::to_vec(&data)?)?;
    file.sync_all()?;
    drop(file);
    fs::rename(tmp, path)?;
    db.execute("update artworks set dirty=0 where id=?", [work])?;
    Ok(())
}
pub fn flush_dirty(db: &Connection) {
    if let Ok(mut stmt) = db.prepare("select id from artworks where dirty=1 limit 100")
        && let Ok(rows) = stmt.query_map([], |r| r.get::<_, i64>(0))
    {
        for id in rows.flatten().collect::<Vec<_>>() {
            if let Err(e) = export(db, id) {
                eprintln!("作品资料等待重试 {id} {e}");
            }
        }
    }
}

fn text<'a>(data: &'a Value, k: &str) -> &'a str {
    data[k].as_str().unwrap_or("")
}
fn register(host: &Host, db: &Connection, source: i64, data: &Value) -> Result<i64> {
    let (site, id) = site_id(data)?;
    let total = data["total"].as_i64().context("缺少总页数")?;
    ensure!((1..=5000).contains(&total), "无效总页数");
    let tags = data["siteTags"].as_array().context("缺少标签")?;
    let rating = text(data, "rating");
    let gore = data["gore"].as_bool().unwrap_or(false);
    let ai = data["ai"].as_bool().unwrap_or(false);
    let inserted=db.execute("insert or ignore into artworks(source,site,remote,total,title,author,tags,last,heart,rating,gore,ai) values(?,?,?,?,?,?,?,?,?,?,?,?)",
      params![source,site,id,total,text(data,"title"),text(data,"author"),serde_json::to_string(tags)?,data["last"].as_i64().unwrap_or(0),data["heart"].as_bool().unwrap_or(false),rating,gore,ai])?;
    let work: i64 = db.query_row(
        "select id from artworks where source=? and site=? and remote=?",
        params![source, site, id],
        |r| r.get(0),
    )?;
    db.execute(
        "update artworks set total=max(total,?), rating=case when ?!='' then ? else rating end, gore=case when ?!='' then ? else max(gore,?) end, ai=case when ?!='' then ? else max(ai,?) end where id=?",
        params![total, rating, rating, rating, gore, gore, rating, ai, ai, work],
    )?;
    // A restored manifest already holds the entire set of effective rules.
    // Reapplying raw site strings here would resurrect cleared tags and aliases.
    if inserted > 0 && data["rules"].is_object() {
        load_rules(host, db, work, None, &data["rules"])?;
    } else if inserted > 0 {
        let mapped = data["siteTagIds"].as_array().unwrap_or(tags);
        for name in mapped.iter().filter_map(Value::as_str).take(1024) {
            let key = name.trim().to_lowercase().replace('_', " ");
            if key.is_empty() || key.len() > 512 {
                continue;
            }
            let (tid, _) = host.register_tag_tracked(db, &key, "")?;
            apply_rule(db, work, None, tid, 1)?;
        }
    }
    Ok(work)
}
fn load_rules(
    host: &Host,
    db: &Connection,
    work: i64,
    id: Option<i64>,
    data: &Value,
) -> Result<()> {
    if let Some(rules) = data.as_object() {
        for (key, n) in rules {
            ensure!(!key.is_empty() && key.len() <= 512, "标签格式错误");
            let (tid, _) = host.register_tag_tracked(db, key, "")?;
            apply_rule(db, work, id, tid, n.as_i64().context("标签状态错误")?)?;
        }
    }
    Ok(())
}
fn attach(db: &Connection, work: i64, id: i64, no: i64, sha: &str, fav: bool) -> Result<()> {
    db.execute(
        "insert into art_pages(photo,work,page,sha,fav) values(?,?,?,?,?)",
        params![id, work, no, sha, fav],
    )?;
    db.execute("insert into assignments(photo,tid,manual) select ?,tid,manual from art_rules where work=? on conflict(photo,tid) do nothing",params![id,work])?;
    Ok(())
}
fn status(db: &Connection, key: &Value) -> Result<Value> {
    let (site, remote) = site_id(key)?;
    let wid=db.prepare_cached("select a.id from artworks a join sources s on s.id=a.source where site=? and remote=? and s.removed=0 order by a.id desc limit 1")?
      .query_row(params![site,remote],|r|r.get::<_,i64>(0)).optional()?;
    match wid {
        Some(work) => saved(db, work),
        None => Ok(Value::Null),
    }
}

fn saved(db: &Connection, work: i64) -> Result<Value> {
    let mut stmt = db.prepare_cached(
        "select a.page,a.photo,p.version,a.fav,p.recycled
         from art_pages a cross join photos p on p.id=a.photo
         where a.work=? and p.missing=0 and p.archived=0 order by a.page",
    )?;
    let mut rows = stmt.query([work])?;
    let mut pages = Vec::new();
    let mut trash = Vec::new();
    let mut first = None;
    let mut favorites = 0;
    while let Some(r) = rows.next()? {
        let page: i64 = r.get(0)?;
        if r.get::<_, bool>(4)? {
            trash.push(json!({"id":r.get::<_,i64>(1)?.to_string(),"page":page,"version":r.get::<_,i64>(2)?}));
        } else {
            if first.is_none() {
                first = Some((r.get::<_, i64>(1)?.to_string(), r.get::<_, i64>(2)?));
            }
            favorites += usize::from(r.get::<_, bool>(3)?);
            pages.push(page);
        }
    }
    let mut out = json!({
        "id":first.as_ref().map(|p| &p.0), "version":first.map(|p| p.1),
        "workId":work, "favorite":favorites>0, "partialFavorite":favorites>0 && favorites<pages.len(),
        "saved":pages
    });
    out["trash"] = Value::Array(trash);
    Ok(out)
}

pub fn api(host: &Host, data: &Value) -> Result<Value> {
    if data["op"] == "status" {
        let reader = host.read_db()?;
        let db = reader.unchecked_transaction()?;
        let keys = data["keys"].as_array().context("缺少作品")?;
        ensure!(keys.len() <= 500, "批量过大");
        return Ok(Value::Array(
            keys.iter().map(|k| status(&db, k)).collect::<Result<_>>()?,
        ));
    }
    if data["op"] == "favorites" {
        // A concurrent recycle must not remove a cover halfway through a page.
        let reader = host.read_db()?;
        let db = reader.unchecked_transaction()?;
        let site_filter = data["site"].as_str().unwrap_or("");
        let query = data["q"].as_str().unwrap_or("").trim().to_lowercase();
        let mut stmt = db.prepare_cached(
            "select a.id, max(p.imported) as ts
             from artworks a
             join sources s on s.id=a.source
             join art_pages ap on ap.work=a.id
             cross join photos p on p.id=ap.photo
             where s.removed=0 and p.archived=0 and p.missing=0 and p.recycled=0 and ap.fav=1
             group by a.id
             order by ts desc, a.id desc
             limit 500",
        )?;
        let work_ids: Vec<(i64, i64)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let mut items = Vec::with_capacity(work_ids.len());
        for (w, ts) in work_ids {
            let meta = info(&db, w)?;
            let site = meta["site"].as_str().unwrap_or("");
            if !site_filter.is_empty() && site != site_filter {
                continue;
            }
            if !query.is_empty() {
                let title = meta["title"].as_str().unwrap_or("").to_lowercase();
                let author = meta["author"].as_str().unwrap_or("").to_lowercase();
                let remote = meta["remote"].as_str().unwrap_or("");
                let site_tags_norm: Vec<String> = meta["siteTags"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v.as_str())
                    .map(|s| s.trim().to_lowercase().replace('_', " "))
                    .collect();
                let local_tags: Vec<(String, String, String)> = db
                    .prepare_cached(
                        "select distinct lower(t.id), lower(t.name), lower(t.aliases)
                         from art_pages ap
                         join assignments a on a.photo=ap.photo and a.weight_q is not null
                         join tags t on t.tid=a.tid and t.hidden=0
                         where ap.work=?",
                    )?
                    .query_map([w], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;

                let matched = query.split_whitespace().all(|raw_tok| {
                    let neg = raw_tok.starts_with('-') && raw_tok.len() > 1;
                    let needle = if neg {
                        raw_tok.trim_start_matches('-')
                    } else {
                        raw_tok
                    };
                    let needle_space = needle.replace('_', " ");
                    let hit = title.contains(needle)
                        || title.contains(&needle_space)
                        || author.contains(needle)
                        || remote.contains(needle)
                        || site_tags_norm
                            .iter()
                            .any(|t| t.contains(&needle_space))
                        || local_tags.iter().any(|(tid, tname, tali)| {
                            tid.contains(&needle_space)
                                || tname.contains(needle)
                                || tali.contains(needle)
                        });
                    hit != neg
                });
                if !matched {
                    continue;
                }
            }
            let saved = saved(&db, w)?;
            if saved["favorite"] != true {
                continue;
            }
            let mut item = meta;
            item.as_object_mut().unwrap().remove("heart");
            item["time"] = json!(ts);
            item["savedCount"] = json!(saved["saved"].as_array().unwrap().len());
            item["saved"] = saved;
            db.prepare_cached(
                "select a.photo,p.thumb_version,p.width,p.height,a.page
                 from art_pages a cross join photos p on p.id=a.photo
                 where a.work=? and p.archived=0 and p.missing=0 and p.recycled=0
                 order by abs(a.page-?),a.page limit 1",
            )?.query_row(params![w, item["last"].as_i64()], |r| {
                item["coverId"] = json!(r.get::<_, i64>(0)?.to_string());
                item["thumbnailVersion"] = json!(r.get::<_, i64>(1)?);
                item["width"] = json!(r.get::<_, i64>(2)?);
                item["height"] = json!(r.get::<_, i64>(3)?);
                item["page"] = json!(r.get::<_, i64>(4)?);
                Ok(())
            })?;
            items.push(item);
        }
        return Ok(json!({"items": items}));
    }
    if data["op"] == "pixiv_sync_state" {
        let db = host.read_db()?;
        let mut stmt = db.prepare_cached(
            "with latest as (
               select max(a.id) as work from artworks a join sources s on s.id=a.source
               where a.site='pixiv' and s.removed=0 group by a.remote
             )
             select w.remote,w.id,w.total,coalesce(max(a.fav) filter(where p.recycled=0),0),
                    count(p.id)>0 and count(*) filter(where p.recycled=0)=0,
                    json_group_array(a.page order by a.page) filter(where p.recycled=0)
             from latest l join artworks w on w.id=l.work
             left join art_pages a on a.work=w.id
             left join photos p on p.id=a.photo and p.archived=0 and p.missing=0
             group by w.id order by w.id desc",
        )?;
        let mut rows = stmt.query([])?;
        let mut items = Vec::new();
        while let Some(r) = rows.next()? {
            let pages: Value = serde_json::from_str(&r.get::<_, String>(5)?)?;
            items.push(json!({
                "remote":r.get::<_, String>(0)?, "workId":r.get::<_, i64>(1)?,
                "total":r.get::<_, i64>(2)?.max(1), "favorite":r.get::<_, bool>(3)?,
                "allTrashed":r.get::<_, bool>(4)?, "savedPages":pages
            }));
        }
        return Ok(json!({"items": items}));
    }
    if data["op"] == "sync_favorite" {
        let (site, remote) = site_id(data)?;
        let value = data["value"].as_bool().context("缺少收藏状态")?;
        let mut db = host.db()?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let updated: Vec<i64> = tx.prepare_cached(
            "select a.id from artworks a join sources s on s.id=a.source
             cross join art_pages m on m.work=a.id cross join photos p on p.id=m.photo
             where a.site=?1 and a.remote=?2 and s.removed=0
               and p.missing=0 and p.archived=0 and p.recycled=0
               and (a.heart<>?3 or m.fav<>?3)
             group by a.id order by a.id desc",
        )?.query_map(params![site, remote, value], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        for &work in &updated {
            tx.execute("update artworks set heart=?,dirty=1 where id=?", params![value, work])?;
            tx.execute(
                "update art_pages set fav=? where work=? and exists
                 (select 1 from photos p where p.id=art_pages.photo and p.archived=0 and p.missing=0 and p.recycled=0)",
                params![value, work],
            )?;
            tx.execute(
                "update photos set version=version+1 where id in(select photo from art_pages where work=?)",
                [work],
            )?;
            project(host, &tx, work)?;
        }
        let changed = !updated.is_empty();
        let rev = if changed {
            bump(&tx)?
        } else {
            revision(&tx)?
        };
        tx.commit()?;
        if changed {
            host.note_change(rev, false, false);
            for work in updated {
                if let Err(e) = export(&db, work) {
                    eprintln!("作品索引写入待重试 {e}");
                }
            }
        }
        return Ok(json!({"ok": true, "changed": changed, "revision": rev}));
    }
    let work = data["workId"].as_i64().context("无效作品")?;
    let db = host.db()?;
    if data["op"] == "read" {
        let n = data["page"].as_i64().context("无效页码")?;
        let (last, present): (i64, bool) = db.prepare_cached(
            "select last, exists(
                 select 1 from art_pages a cross join photos p on p.id=a.photo
                 where a.work=?1 and a.page=?2 and p.missing=0 and p.archived=0 and p.recycled=0
             ) from artworks where id=?1",
        )?.query_row(params![work, n], |r| Ok((r.get(0)?, r.get(1)?)))?;
        ensure!(present, "页面已移除");
        if last != n {
            let tx = db.unchecked_transaction()?;
            tx.execute(
                "update artworks set last=?,dirty=1 where id=?",
                params![n, work],
            )?;
            let rev = bump(&tx)?;
            tx.commit()?;
            host.note_change(rev, false, true);
            export(&db, work)?;
        }
        return Ok(json!({"ok":true}));
    }
    let mut meta = info(&db, work)?;
    meta["pages"] = Value::Array(pages(&db, work)?);
    Ok(meta)
}

pub fn ingest(host: &Shared, data: &Value) -> Result<Value> {
    let (site, remote) = site_id(data)?;
    let no = data["page"].as_i64().context("缺少页码")?;
    ensure!(
        (0..data["total"].as_i64().unwrap_or(0)).contains(&no),
        "无效页码"
    );
    let root = PathBuf::from(text(data, "root")).canonicalize()?;
    ensure!(is_root(&root), "无效的 imTageOL 目录");
    let dir = checked(&root, site)?;
    let staged = checked(&root, ".imtage")?.join(format!("{site}_{remote}_p{no}.ready"));
    ensure!(import::verified_source(&staged), "未找到已验证的原图");
    let bytes = import::read_image_bytes(&staged)?;
    let sha = hex::encode(Sha256::digest(&bytes));
    ensure!(sha == data["sha"], "暂存文件校验失败");
    let (w, h, format, thumb) = import::decode_and_thumb_from_bytes(&bytes)?;
    let ext = if format == "jpeg" { "jpg" } else { format };
    let name = format!("{remote}_p{no}.{ext}");
    let dest = dir.join(&name);
    let mut db = host.db()?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    for path in tx
        .prepare("select path from sources where removed=0")?
        .query_map([], |r| r.get::<_, String>(0))?
    {
        let other = PathBuf::from(path?);
        ensure!(
            other == root || (!root.starts_with(&other) && !other.starts_with(&root)),
            "下载目录与现有来源重叠"
        );
    }
    let path = root.to_str().context("无效路径")?;
    tx.execute(
        "insert or ignore into sources(path,label,auto_tag,auto_vector) values(?,'imTageOL',0,0)",
        [path],
    )?;
    let (source, tag): (i64, bool) = tx
        .query_row(
            "select id,auto_tag from sources where path=? and removed=0",
            [path],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .context("请先重新导入已移除的 imTageOL")?;
    import::ensure_source_idle(&tx, source, "正在扫描，请稍后重试入库")?;
    let work = register(host, &tx, source, data)?;
    let existing = tx
        .query_row(
            "select photo from art_pages where work=? and page=?",
            params![work, no],
            |r| r.get::<_, i64>(0),
        )
        .optional()?;
    if let Some(id) = existing {
        let old = stats::load_photo_state(&tx, id)?.unwrap();
        if old.recycled != 0 && data["redownload"] != true {
            return Ok(json!({"state":"trash","id":id.to_string()}));
        }
        if old.missing == 0 && old.recycled == 0 && dest.is_file() {
            ensure!(
                import::verified_source(&dest) && import::file_sha256(&dest)? == sha,
                "现有文件内容不同，未覆盖"
            );
            if data["heart"] == true {
                tx.execute("update art_pages set fav=1 where work=?", [work])?;
                tx.execute("update artworks set heart=1 where id=?", [work])?;
                project(host, &tx, work)?;
                dirty(&tx, work)?;
            }
            let rev = bump(&tx)?;
            tx.commit()?;
            host.note_change(rev, true, true);
            export(&db, work)?;
            let _ = fs::remove_file(staged);
            return Ok(json!({"state":"done","id":id.to_string()}));
        }
    }
    if data["force"]!=true && let Some(hit)=tx.query_row(
      "select a.photo from art_pages a join artworks w on w.id=a.work join photos p on p.id=a.photo where w.source=? and a.sha=? and p.missing=0 and p.archived=0 and a.photo!=? limit 1",
      params![source,sha,existing.unwrap_or(-1)],|r|r.get::<_,i64>(0)).optional()?{
        return Ok(json!({"state":"duplicate","id":hit.to_string()}))
    }
    // hard_link is create-if-absent. The journal and .ready survive failed commits.
    if dest.try_exists()? {
        ensure!(
            import::verified_source(&dest) && import::file_sha256(&dest)? == sha,
            "目标文件已存在，未覆盖"
        );
    } else {
        fs::hard_link(&staged, &dest).context("无法原子提交原图，检查磁盘空间和文件系统")?;
    }
    let folder = import::ensure_folder(&tx, &mut Default::default(), source, site)?;
    let (pack, off, len) =
        host.pack_writer
            .lock()
            .unwrap()
            .append_batch(&tx, &host.data, &[&thumb])?[0];
    let old_id = tx
        .query_row("select id from photos where path=?", [dest.to_str()], |r| {
            r.get::<_, i64>(0)
        })
        .optional()?;
    ensure!(
        existing.is_none() || old_id == existing,
        "已入库页面路径不一致"
    );
    let old = if let Some(id) = old_id {
        stats::load_photo_state(&tx, id)?
    } else {
        None
    };
    tx.execute("insert into photos(folder,path,name,width,height,bytes,format,mtime,imported,sha256,pack,off,len,thumb_spec,thumb_version)
      values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,1) on conflict(path) do update set missing=0,archived=0,recycled=0,sha256=excluded.sha256,
      width=excluded.width,height=excluded.height,bytes=excluded.bytes,mtime=excluded.mtime,pack=excluded.pack,off=excluded.off,len=excluded.len,
      thumb_spec=excluded.thumb_spec,thumb_version=thumb_version+1,version=version+1",
      params![folder,dest.to_str(),name,w,h,bytes.len() as i64,format,import::meta_mtime_ns(&dest.metadata()?),now(),sha,pack,off,len,import::CURRENT_THUMB_SPEC])?;
    let id = old_id.unwrap_or_else(|| tx.last_insert_rowid());
    let mut batch = stats::StatsBatch::default();
    let new = stats::load_photo_state(&tx, id)?.unwrap();
    batch.edit_folder(old.as_ref(), Some(&new));
    if old.as_ref().is_some_and(|s| !s.is_visible()) {
        batch.edit_photo(
            host,
            &tx,
            &new,
            &[],
            &stats::load_effective_photo_tags(&tx, id)?,
        )?;
    }
    batch.flush(&tx)?;
    if existing.is_none() {
        attach(&tx, work, id, no, &sha, info(&tx, work)?["heart"] == true)?;
    } else {
        tx.execute("update art_pages set sha=? where photo=?", params![sha, id])?;
    }
    if data["heart"] == true {
        tx.execute("update artworks set heart=1 where id=?", [work])?;
        tx.execute("update art_pages set fav=1 where work=?", [work])?;
    }
    project(host, &tx, work)?;
    dirty(&tx, work)?;
    let rev = bump(&tx)?;
    tx.commit()?;
    host.note_change(rev, true, true);
    export(&db, work)?;
    drop(db);
    let _ = fs::remove_file(staged);
    if tag {
        host.tagger.notify_new_work(host.clone());
    }
    Ok(json!({"state":"done","id":id.to_string(),"workId":work}))
}

pub fn restore(host: &Shared, root: &Path, source: i64) -> Result<()> {
    let dir = checked(root, ".imtage")?;
    flush_dirty(&*host.db()?);
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if path.extension().is_none_or(|x| x != "json")
            || !entry.file_type()?.is_file()
            || entry.metadata()?.len() > 16 * 1024 * 1024
        {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if !["pixiv_", "danbooru_", "yandere_", "safebooru_"]
            .iter()
            .any(|s| name.starts_with(s))
        {
            continue;
        }
        let data: Value = serde_json::from_slice(&fs::read(&path)?)?;
        let (site, id) = site_id(&data)?;
        ensure!(
            name == format!("{site}_{id}.json") && data["schema"] == 1,
            "作品索引版本或名称不匹配"
        );
        let mut checked_pages = vec![];
        let mut seen = HashSet::new();
        for page in data["pages"].as_array().context("索引缺少页面")? {
            let n = page["page"].as_i64().context("索引页码无效")?;
            let file = text(page, "file");
            ensure!(
                n >= 0
                    && seen.insert(n)
                    && ["jpg", "png", "webp"]
                        .iter()
                        .any(|ext| file == format!("{site}/{id}_p{n}.{ext}")),
                "索引文件名无效"
            );
            let full = root
                .join(site)
                .join(Path::new(file).file_name().context("无效路径")?);
            if !import::verified_source(&full) {
                continue;
            }
            let full = full.canonicalize()?;
            ensure!(full.starts_with(root), "索引越界");
            let sha = import::file_sha256(&full)?;
            ensure!(page["sha"] == sha, "索引校验失败 {file}");
            checked_pages.push((full, page, n, sha));
        }
        let mut db = host.db()?;
        let tx = db.transaction()?;
        let work = register(host, &tx, source, &data)?;
        let mut batch = stats::StatsBatch::default();
        for (path, p, n, sha) in checked_pages {
            let Some(photo) = tx
                .query_row(
                    "select id from photos where path=? and archived=0 and missing=0",
                    [path.to_str()],
                    |r| r.get::<_, i64>(0),
                )
                .optional()?
            else {
                continue;
            };
            if membership(&tx, photo)?.is_some() {
                continue;
            }
            attach(&tx, work, photo, n, &sha, p["favorite"] == true)?;
            let state = stats::load_photo_state(&tx, photo)?.unwrap();
            tx.execute(
                "update photos set sha256=?,recycled=? where id=?",
                params![sha, p["recycled"].as_i64().unwrap_or(0), photo],
            )?;
            let new = stats::load_photo_state(&tx, photo)?.unwrap();
            batch.edit_folder(Some(&state), Some(&new));
            if state.is_visible() && !new.is_visible() {
                batch.edit_photo(
                    host,
                    &tx,
                    &state,
                    &stats::load_effective_photo_tags(&tx, photo)?,
                    &[],
                )?;
            }
            tx.execute(
                "delete from assignments where photo=? and score_q is null",
                [photo],
            )?;
            load_rules(host, &tx, work, Some(photo), &p["manual"])?;
        }
        batch.flush(&tx)?;
        project(host, &tx, work)?;
        tx.execute("update artworks set dirty=0 where id=?", [work])?;
        let rev = bump(&tx)?;
        tx.commit()?;
        host.note_change(rev, true, true);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{CURRENT_SCHEMA_VERSION, configure_write_db, migrate_if_needed};

    #[test]
    fn v7_migration_and_local_decorate_isolation() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        configure_write_db(&db)?;
        // Simulate a v7 database lacking rating/gore/ai columns on artworks
        db.execute_batch(include_str!("schema.sql"))?;
        db.execute_batch(
            "drop table art_rules; drop table art_pages; drop table artworks;
             create table artworks(
               id integer primary key, source integer not null references sources(id),
               site text not null, remote text not null, total integer not null, title text not null,
               author text not null, tags text not null, last integer not null default 0,
               heart integer not null default 0, dirty integer not null default 1, unique(source,site,remote)
             );
             create table art_pages(
               photo integer primary key references photos(id) on delete cascade,
               work integer not null references artworks(id) on delete cascade,
               page integer not null, sha text not null, fav integer not null default 0,
               hidden integer not null default 0, unique(work,page)
             );
             create table art_rules(
               work integer not null references artworks(id) on delete cascade,
               tid integer not null references tags(tid), manual integer not null,
               primary key(work,tid)
             ) without rowid;
             pragma user_version=7;",
        )?;
        migrate_if_needed(&mut db)?;
        let ver: i64 = db.query_row("pragma user_version", [], |r| r.get(0))?;
        assert_eq!(ver, CURRENT_SCHEMA_VERSION);

        db.execute(
            "insert into sources(id,path,label,auto_tag,auto_vector) values(1,'d:/ol','imTageOL',0,0)",
            [],
        )?;
        db.execute("insert into folders(id,source,rel) values(1,1,'pixiv')", [])?;
        db.execute(
            "insert into photos(id,folder,path,name,width,height,bytes,format,mtime,imported,version,thumb_version)
             values(10,1,'d:/ol/pixiv/12345_p0.png','12345_p0.png',800,1200,1024,'png',1,100,1,1)",
            [],
        )?;
        db.execute(
            "insert into artworks(id,source,site,remote,total,title,author,tags,last,heart,rating,gore,ai)
             values(1,1,'pixiv','12345',6,'Test','Artist','[\"R-18G\",\"AI-generated\"]',0,1,'explicit',1,1)",
            [],
        )?;
        db.execute(
            "insert into art_pages(photo,work,page,sha,fav,hidden) values(10,1,0,'abc',1,0)",
            [],
        )?;

        let meta = info(&db, 1)?;
        assert_eq!(meta["rating"], "explicit");
        assert_eq!(meta["gore"], true);
        assert_eq!(meta["ai"], true);
        assert_eq!(meta["siteTags"], json!(["R-18G", "AI-generated"]));

        // Local wall decorate() MUST NOT leak rating/gore/ai/siteTags onto local photos
        let mut local_result = json!({
            "items": [{ "id": "10", "trashed": false }]
        });
        decorate(&db, &mut local_result)?;
        let item = &local_result["items"][0];
        assert_eq!(item["workId"], 1);
        assert_eq!(item["total"], 6);
        assert!(item.get("rating").is_none());
        assert!(item.get("gore").is_none());
        assert!(item.get("ai").is_none());
        assert!(item.get("siteTags").is_none());
        Ok(())
    }

    #[test]
    fn manual_tag_resolution_and_favorites_multi_tag_filter() -> Result<()> {
        let dir = std::env::temp_dir().join(format!(
            "imtage_art_fav_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)?
                .as_nanos()
        ));
        let ol_root = dir.join("imTageOL");
        std::fs::create_dir_all(ol_root.join(".imtage"))?;
        std::fs::create_dir_all(ol_root.join("danbooru"))?;
        let ol_canon = ol_root.canonicalize()?;

        let lock = Host::lock_data_dir(&dir)?;
        let host = Host::open_with_lock(
            lock,
            dir.clone(),
            dir.join("worker.exe"),
            dir.join("model"),
            dir.join("runtime"),
            crate::store::TagBackend::DirectMl,
            0,
            0,
        )?;
        {
            let db = host.db()?;
            db.execute(
                "insert into sources(id,path,label,auto_tag,auto_vector) values(1,?,'imTageOL',0,0)",
                [ol_canon.to_str().unwrap()],
            )?;
            db.execute("insert into folders(id,source,rel) values(1,1,'danbooru')", [])?;
            db.execute(
                "insert into tags(tid,id,name) values(1,'long hair','长发'),(2,'starry sky','星空'),(3,'monochrome','单色')",
                [],
            )?;
            // resolve_manual_tag_id maps Chinese display name and underscore key to canonical ID.
            assert_eq!(host.resolve_manual_tag_id(&db, "长发")?, "long hair");
            assert_eq!(host.resolve_manual_tag_id(&db, "long_hair")?, "long hair");
            assert_eq!(host.resolve_manual_tag_id(&db, "自定义标签")?, "自定义标签");

            db.execute(
                "insert into photos(id,folder,path,name,width,height,bytes,format,mtime,imported,favorite,version)
                 values(10,1,'/ol/10.jpg','10.jpg',100,100,1000,'jpeg',1,10,1,1),
                       (11,1,'/ol/11.jpg','11.jpg',100,100,1000,'jpeg',1,11,1,1)",
                [],
            )?;
            db.execute(
                "insert into artworks(id,source,site,remote,total,title,author,tags,last,heart,dirty)
                 values(1,1,'danbooru','1001',1,'Night Train','Alice','[\"starry_sky\",\"long_hair\"]',0,1,0),
                       (2,1,'danbooru','1002',1,'Sketch','Bob','[\"starry_sky\",\"monochrome\"]',0,1,0)",
                [],
            )?;
            db.execute(
                "insert into art_pages(photo,work,page,sha,fav,hidden) values(10,1,0,'a',1,0),(11,2,0,'b',1,0)",
                [],
            )?;
            db.execute(
                "insert into assignments(photo,tid,score_q,manual,weight_q)
                 values(10,1,null,1,10001),(10,2,null,1,10001),(11,2,null,1,10001),(11,3,null,1,10001)",
                [],
            )?;
        }

        // Multi-tag positive + negative filter on saved online favorites
        let res = api(
            &host,
            &json!({"op": "favorites", "site": "danbooru", "q": "星空 -monochrome"}),
        )?;
        let items = res["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["remote"], "1001");

        let res_both = api(
            &host,
            &json!({"op": "favorites", "site": "danbooru", "q": "starry_sky 长发"}),
        )?;
        assert_eq!(res_both["items"].as_array().unwrap().len(), 1);

        drop(host);
        let _ = std::fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn v10_migration_reclassifies_existing_overlapping_tags_and_updates_covers() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        configure_write_db(&db)?;
        db.execute_batch(include_str!("schema.sql"))?;
        db.execute_batch("drop index if exists assignments_manual_only; pragma user_version=9;")?;

        db.execute(
            "insert into sources(id,path,label,auto_tag,auto_vector) values(1,'d:/ol','imTageOL',1,0),(2,'d:/loc','Local',1,0)",
            [],
        )?;
        db.execute("insert into folders(id,source,rel) values(1,1,'danbooru'),(2,2,'')", [])?;
        db.execute(
            "insert into photos(id,folder,path,name,width,height,bytes,format,mtime,imported,version,thumb_version,cl_done)
             values(10,1,'d:/ol/danbooru/1_p0.png','1_p0.png',100,100,1000,'png',1,100,1,1,1),
                   (20,2,'d:/loc/2.png','2.png',100,100,1000,'png',1,101,1,1,1),
                   (30,2,'d:/loc/3.png','3.png',100,100,1000,'png',1,102,1,1,1)",
            [],
        )?;
        db.execute(
            "insert into tags(tid,id,name) values(1,'boots','靴子'),(2,'hololive','Hololive'),(3,'custom','自定义')",
            [],
        )?;
        db.execute(
            "insert into categories(tid,cat,sub) values(1,'服装服饰','鞋袜'),(2,'角色作品','')",
            [],
        )?;
        db.execute(
            "insert into artworks(id,source,site,remote,total,title,author,tags,last,heart,dirty)
             values(1,1,'danbooru','1',1,'Art','Author','[\"boots\",\"hololive\"]',0,0,0)",
            [],
        )?;
        db.execute("insert into art_pages(photo,work,page,sha,fav,hidden) values(10,1,0,'sha1',0,0)", [])?;
        // Pre-v10 state: overlapping rows erroneously held weight_q = 10001
        db.execute(
            "insert into assignments(photo,tid,score_q,manual,weight_q)
             values(10,1,8388,1,10001),
                   (10,2,null,1,10001),
                   (20,1,7900,1,10001),
                   (20,3,null,1,10001),
                   (30,1,9500,0,9500)",
            [],
        )?;
        stats::rebuild_all_stats(&db)?;

        // Before v10 migration, photo 20/10 held 10001 and overshadowed photo 30 (9500).
        let old_cover_w: i64 = db.query_row("select cover_weight_q from tag_stats where tid=1", [], |r| r.get(0))?;
        assert_eq!(old_cover_w, 10001);

        migrate_if_needed(&mut db)?;
        let ver: i64 = db.query_row("pragma user_version", [], |r| r.get(0))?;
        assert_eq!(ver, CURRENT_SCHEMA_VERSION);

        let wq = |photo: i64, tid: i64| -> i64 {
            db.query_row(
                "select weight_q from assignments where photo=? and tid=?",
                params![photo, tid],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert_eq!(wq(10, 1), 8388);
        assert_eq!(wq(10, 2), 10001);
        assert_eq!(wq(20, 1), 7900);
        assert_eq!(wq(20, 3), 10001);
        assert_eq!(wq(30, 1), 9500);

        let (cover_photo, cover_w): (Option<i64>, i64) = db.query_row(
            "select cover_photo, cover_weight_q from tag_stats where tid=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(cover_photo, Some(30));
        assert_eq!(cover_w, 9500);

        let has_idx: bool = db.query_row(
            "select exists(select 1 from sqlite_master where type='index' and name='assignments_manual_only')",
            [],
            |r| r.get(0),
        )?;
        assert!(has_idx);
        Ok(())
    }
}
