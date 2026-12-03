"""Build a metadata-only 2M-photo benchmark from a stratified sample of a library."""
import argparse
import sqlite3
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="source SQLite database, opened read-only")
    parser.add_argument("directory", type=Path, help="new fixture directory")
    args = parser.parse_args()
    args.directory.mkdir(parents=True, exist_ok=False)
    db = sqlite3.connect(args.directory / "rust-library.sqlite3", uri=True)
    schema = (Path(__file__).resolve().parents[1] / "host/src/schema.sql").read_text(encoding="utf-8")
    try:
        db.executescript("pragma journal_mode=off; pragma synchronous=off; pragma cache_size=-131072;")
        db.execute("attach database ? as src", (args.source.resolve().as_uri() + "?mode=ro",))
        db.executescript(schema)
        # Build secondary indexes once after bulk insertion. The primary keys stay in place.
        for kind, name in db.execute("""select type,name from main.sqlite_schema where
            type='trigger' or (type='index' and sql is not null and tbl_name in ('photos','assignments'))""").fetchall():
            db.execute(f'drop {kind} "{name}"')
        db.executescript("""
            insert or replace into settings select * from src.settings where key in ('revision','category_rules_version');
            insert into sources(id,path,label,auto_tag,auto_vector)
              select id,'fixture/source/'||id,'Source '||id,0,0 from src.sources;
            insert into folders select * from src.folders;
            insert into tags select * from src.tags;
            insert into categories select * from src.categories;
            create temp table active(slot integer primary key, photo integer);
            insert into active(photo) select id from src.photos where archived=0 and missing=0 and recycled=0 order by id;
            create temp table sample(slot integer primary key,photo integer);
            with recursive slots(n) as (values(0) union all select n+1 from slots where n<19999)
            insert into sample select n+1,photo from slots join active on slot=1+n*(select count(*) from active)/20000;
            create temp table sample_links(photo integer, tid integer, score_q integer,manual integer,weight_q integer,
                primary key(photo,tid)) without rowid;
            insert into sample_links select s.slot,a.tid,a.score_q,a.manual,a.weight_q from sample s
                cross join src.assignments a on a.photo=s.photo order by s.slot,a.tid;
        """)
        if db.execute("select count(*) from sample").fetchone()[0] != 20000:
            raise ValueError("source has no active photos")
        for copy in range(100):
            offset = copy * 20000
            db.execute("""insert into photos(id,folder,path,name,width,height,bytes,format,mtime,imported,favorite,thumb_version,cl_done)
                select ?1+s.slot,p.folder,'fixture/'||(?1+s.slot),p.name,p.width,p.height,p.bytes,p.format,
                    p.mtime,p.imported,(?1+s.slot)%68000=0,p.thumb_version,p.cl_done
                from sample s cross join src.photos p on p.id=s.photo order by s.slot""", (offset,))
            db.execute("insert into assignments select photo+?,tid,score_q,manual,weight_q from sample_links order by photo,tid", (offset,))
            if copy % 10 == 9:
                db.commit()
                print(f"{(copy + 1) * 20000:,} photos", flush=True)
        db.executescript(schema)
        db.executescript("""
            insert into photos_name_fts(photos_name_fts) values('rebuild');
            insert into folder_stats(folder,active_count,tagged_count,pending_count,failed_count)
              select folder,count(*),sum(cl_done=1),sum(cl_done=0),sum(cl_done=-1) from photos group by folder;
            update folder_stats set (cover_photo,cover_imported,cover_thumb)=(
              select id,imported,thumb_version from photos p where p.folder=folder_stats.folder and archived=0
                and missing=0 and recycled=0 and thumb_version>0 order by imported desc,id desc limit 1)
              where exists(select 1 from photos p where p.folder=folder_stats.folder and thumb_version>0);
            insert into tag_stats(tid,photo_count) select tid,count(*)*100 from sample_links
              where weight_q is not null group by tid;
            create temp table covers as select a.tid,a.photo+1980000 photo,a.weight_q,p.imported,
              row_number() over(partition by a.tid order by a.weight_q desc,p.imported desc,a.photo desc) rank
              from sample_links a join photos p on p.id=a.photo where a.weight_q is not null and p.thumb_version>0;
            create index covers_tid on covers(tid,rank);
            update tag_stats set (cover_photo,cover_weight_q,cover_imported)=(
              select photo,weight_q,imported from covers where tid=tag_stats.tid and rank=1)
              where exists(select 1 from covers where tid=tag_stats.tid and rank=1);
            create temp table branches as select distinct cat,'' sub,tid from categories union select cat,sub,tid from categories;
            insert into category_stats(cat,sub,photo_count)
              select b.cat,b.sub,count(distinct a.photo)*100 from sample_links a join tags t on t.tid=a.tid
                join branches b on b.tid=a.tid where t.hidden=0 and a.weight_q is not null group by b.cat,b.sub;
            create temp table category_covers as select b.cat,b.sub,c.photo,c.weight_q,c.imported,
                row_number() over(partition by b.cat,b.sub order by c.weight_q desc,c.imported desc,c.photo desc) rank
              from branches b join covers c on c.tid=b.tid and c.rank=1 join tags t on t.tid=b.tid where t.hidden=0;
            create index category_cover_keys on category_covers(cat,sub,rank);
            update category_stats as s set (cover_photo,cover_weight_q,cover_imported)=(
                select photo,weight_q,imported from category_covers where cat=s.cat and sub=s.sub and rank=1)
              where exists(select 1 from category_covers where cat=s.cat and sub=s.sub and rank=1);
            pragma user_version=3;
        """)
        print("ready", db.execute("select count(*) from photos").fetchone()[0],
              "photos,", db.execute("select count(*) from assignments").fetchone()[0], "assignments", flush=True)
    finally:
        db.close()


if __name__ == "__main__":
    main()
