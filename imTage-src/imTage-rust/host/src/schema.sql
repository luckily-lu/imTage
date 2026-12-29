create table if not exists settings(key text primary key,val text not null);
insert or ignore into settings values('revision','0'),('sharing','0'),('keepRunning','0');
create table if not exists identity(id integer primary key,cert blob not null,key blob not null);
create table if not exists devices(id text primary key,name text not null,token_digest text not null unique);
create table if not exists sources(
 id integer primary key,
 path text collate nocase unique not null,
 label text not null,
 auto_tag integer not null,
 auto_vector integer not null,
 removed integer not null default 0,
 removed_at integer not null default 0
);
create table if not exists folders(
 id integer primary key,
 source integer not null references sources(id),
 rel text not null,
 unique(source,rel)
);
create table if not exists photos(
 id integer primary key autoincrement,
 folder integer not null references folders(id),
 path text collate nocase not null unique,
 name text not null,
 width integer not null,
 height integer not null,
 bytes integer not null,
 format text not null,
 animated integer not null default 0,
 mtime integer not null,
 imported integer not null,
 version integer not null default 1,
 favorite integer not null default 0,
 recycled integer not null default 0,
 missing integer not null default 0,
 archived integer not null default 0,
 pack integer,
 off integer,
 len integer,
 thumb_spec integer not null default 1,
 thumb_version integer not null default 0,
 cl_done integer not null default 0,
 cl_error text not null default '',
 vector blob,
 sha256 text not null default '',
 scan_epoch integer not null default 0
);
create index if not exists by_active_import on photos(archived,recycled,missing,imported desc,id desc);
create index if not exists by_active_fav on photos(imported desc,id desc) where archived=0 and recycled=0 and missing=0 and favorite=1;
create index if not exists by_active_trash on photos(recycled desc,id desc) where archived=0 and missing=0 and recycled>0;
create index if not exists by_active_folder_import on photos(folder,imported desc,id desc) where archived=0 and recycled=0 and missing=0;
create index if not exists by_active_folder_cover on photos(folder,imported desc,id desc) where archived=0 and recycled=0 and missing=0 and thumb_version>0;
create index if not exists by_cl_queue on photos(id) where archived=0 and missing=0 and recycled=0 and cl_done=0;
create index if not exists by_cl_failed on photos(id desc) where archived=0 and missing=0 and recycled=0 and cl_done=-1;
create index if not exists by_cl_ignored on photos(id desc) where archived=0 and missing=0 and recycled=0 and cl_done=-2;
create index if not exists by_pack_off on photos(pack,off,len) where pack is not null;
create index if not exists by_missing_folder on photos(folder) where archived=0 and missing=1;
create index if not exists by_missing_cached on photos(folder,len) where archived=0 and missing=1 and (pack is not null or thumb_version<>0 or off is not null or len is not null);
create table if not exists thumbnail_pack_gc(pack integer primary key);
create index if not exists by_archived_sha256 on photos(sha256) where archived=1 and sha256!='';
create index if not exists by_folder_epoch on photos(folder,scan_epoch,id) where archived=0 and missing=0;

create table if not exists tags(
 tid integer primary key autoincrement,
 id text not null unique,
 name text not null,
 aliases text not null default '',
 hidden integer not null default 0,
 bookmark integer not null default 0,
 version integer not null default 1
);
create index if not exists by_tags_bm_ver on tags(tid) where hidden=0 and (bookmark>0 or version>1);
create virtual table if not exists tags_text_fts using fts5(
 id, name, aliases, content='tags', content_rowid='tid', tokenize='trigram'
);
create trigger if not exists tags_text_ai after insert on tags begin
 insert into tags_text_fts(rowid,id,name,aliases) values(new.tid,new.id,new.name,new.aliases);
end;
create trigger if not exists tags_text_ad after delete on tags begin
 insert into tags_text_fts(tags_text_fts,rowid,id,name,aliases) values('delete',old.tid,old.id,old.name,old.aliases);
end;
create trigger if not exists tags_text_au after update of tid,id,name,aliases on tags begin
 insert into tags_text_fts(tags_text_fts,rowid,id,name,aliases) values('delete',old.tid,old.id,old.name,old.aliases);
 insert into tags_text_fts(rowid,id,name,aliases) values(new.tid,new.id,new.name,new.aliases);
end;
create table if not exists categories(
 tid integer not null references tags(tid) on delete cascade,
 cat text not null,
 sub text not null,
 primary key(tid,cat,sub)
) without rowid;
create index if not exists categories_cat_sub on categories(cat,sub,tid);

create table if not exists assignments(
 photo integer not null references photos(id) on delete cascade,
 tid integer not null references tags(tid),
 score_q integer,
 manual integer not null default 0,
 weight_q integer,
 primary key(photo,tid)
) without rowid;
create index if not exists assignments_active_fit on assignments(tid,weight_q desc,photo desc) where weight_q is not null;
create index if not exists assignments_manual_only on assignments(photo,tid) where weight_q = 10001;

create table if not exists folder_stats(
 folder integer primary key references folders(id) on delete cascade,
 active_count integer not null default 0,
 trash_count integer not null default 0,
 missing_count integer not null default 0,
 archived_count integer not null default 0,
 archived_tagged integer not null default 0,
 archived_fav integer not null default 0,
 tagged_count integer not null default 0,
 pending_count integer not null default 0,
 failed_count integer not null default 0,
 ignored_count integer not null default 0,
 cover_photo integer,
 cover_imported integer not null default 0,
 cover_thumb integer not null default 0
);
create table if not exists tag_stats(
 tid integer primary key references tags(tid) on delete cascade,
 photo_count integer not null default 0,
 cover_photo integer,
 cover_weight_q integer not null default 0,
 cover_imported integer not null default 0
);
create index if not exists by_tag_stats_cover on tag_stats(cover_weight_q desc,cover_imported desc,cover_photo desc,tid) where cover_photo is not null;
create table if not exists category_stats(
 cat text not null,
 sub text not null,
 photo_count integer not null default 0,
 cover_photo integer,
 cover_weight_q integer not null default 0,
 cover_imported integer not null default 0,
 primary key(cat,sub)
) without rowid;
create table if not exists pack_meta(
 pack integer primary key,
 file_len integer not null,
 file_mtime integer not null,
 record_count integer not null default 0,
 audited_at integer not null default 0
);

create virtual table if not exists photos_name_fts using fts5(
 name,
 content='photos',
 content_rowid='id',
 tokenize='trigram'
);
create trigger if not exists photos_name_ai after insert on photos begin
 insert into photos_name_fts(rowid,name) values(new.id,new.name);
end;
create trigger if not exists photos_name_ad after delete on photos begin
 insert into photos_name_fts(photos_name_fts,rowid,name) values('delete',old.id,old.name);
end;
create trigger if not exists photos_name_au after update of name on photos begin
 insert into photos_name_fts(photos_name_fts,rowid,name) values('delete',old.id,old.name);
 insert into photos_name_fts(rowid,name) values(new.id,new.name);
end;

create table if not exists tasks(
 id integer primary key,
 source integer not null references sources(id),
 state text not null,
 scanned integer not null default 0,
 imported integer not null default 0,
 skipped integer not null default 0,
 thumbs integer not null default 0,
 tags integer not null default 0,
 vectors integer not null default 0,
 failed integer not null default 0,
 error text not null default '',
 total integer not null default 0,
 restored integer not null default 0,
 phase text not null default 'done',
 started_at integer not null default 0,
 finished_at integer not null default 0
);
create table if not exists requests(client text not null,key text not null,hash text not null,result text not null,primary key(client,key));
create table if not exists tombstones(photo integer primary key,revision integer not null);
create table if not exists task_errors(id integer primary key autoincrement,task integer not null references tasks(id) on delete cascade,path text not null,message text not null,created_at integer not null);
create index if not exists task_errors_by_task on task_errors(task,id);

create table if not exists folder_tag_summaries(
 folder integer primary key references folders(id) on delete cascade,
 token text not null, payload blob
);
create table if not exists folder_tag_parts(
 folder integer not null references folders(id) on delete cascade,block integer not null,payload blob not null,
 primary key(folder,block)
) without rowid;
create trigger if not exists tag_cache_photo_au after update of id,folder,archived,missing,recycled,imported,thumb_version on photos
when ((old.archived=0 and old.missing=0 and old.recycled=0) or (new.archived=0 and new.missing=0 and new.recycled=0))
  and (old.id,old.folder,old.archived,old.missing,old.recycled,old.imported,old.thumb_version)
    is not (new.id,new.folder,new.archived,new.missing,new.recycled,new.imported,new.thumb_version)
  and (exists(select 1 from folder_tag_parts) or exists(select 1 from folder_tag_summaries)) begin
 delete from folder_tag_parts where (folder,block) in ((old.folder,old.id >> 13),(new.folder,new.id >> 13));
 delete from folder_tag_summaries where folder in (old.folder,new.folder);
end;
create trigger if not exists tag_cache_photo_bd before delete on photos
when old.archived=0 and old.missing=0 and old.recycled=0
  and (exists(select 1 from folder_tag_parts) or exists(select 1 from folder_tag_summaries)) begin
 delete from folder_tag_parts where folder=old.folder and block=(old.id >> 13);
 delete from folder_tag_summaries where folder=old.folder;
end;
create trigger if not exists tag_cache_assignment_ai after insert on assignments
when new.weight_q is not null
  and (exists(select 1 from folder_tag_parts) or exists(select 1 from folder_tag_summaries)) begin
 delete from folder_tag_parts where folder=(select folder from photos where id=new.photo and archived=0 and missing=0 and recycled=0) and block=(new.photo >> 13);
 delete from folder_tag_summaries where folder=(select folder from photos where id=new.photo and archived=0 and missing=0 and recycled=0);
end;
create trigger if not exists tag_cache_assignment_ad after delete on assignments
when old.weight_q is not null
  and (exists(select 1 from folder_tag_parts) or exists(select 1 from folder_tag_summaries)) begin
 delete from folder_tag_parts where folder=(select folder from photos where id=old.photo and archived=0 and missing=0 and recycled=0) and block=(old.photo >> 13);
 delete from folder_tag_summaries where folder=(select folder from photos where id=old.photo and archived=0 and missing=0 and recycled=0);
end;
create trigger if not exists tag_cache_assignment_au after update of tid,photo,weight_q on assignments
when (old.tid,old.photo,old.weight_q) is not (new.tid,new.photo,new.weight_q)
  and (exists(select 1 from folder_tag_parts) or exists(select 1 from folder_tag_summaries)) begin
 delete from folder_tag_parts where (folder,block) in (select folder,id >> 13 from photos where id in (old.photo,new.photo) and archived=0 and missing=0 and recycled=0);
 delete from folder_tag_summaries where folder in (select folder from photos where id in (old.photo,new.photo) and archived=0 and missing=0 and recycled=0);
end;
create trigger if not exists tag_cache_category_ai after insert on categories
when (exists(select 1 from folder_tag_parts) or exists(select 1 from folder_tag_summaries))
  and exists(select 1 from assignments where tid=new.tid and weight_q is not null) begin
 delete from folder_tag_parts;
 delete from folder_tag_summaries;
end;
create trigger if not exists tag_cache_category_ad after delete on categories
when exists(select 1 from folder_tag_parts) or exists(select 1 from folder_tag_summaries) begin
 delete from folder_tag_parts;
 delete from folder_tag_summaries;
end;
create trigger if not exists tag_cache_category_au after update on categories
when exists(select 1 from folder_tag_parts) or exists(select 1 from folder_tag_summaries) begin
 delete from folder_tag_parts;
 delete from folder_tag_summaries;
end;
create trigger if not exists tag_cache_visibility_au after update of hidden on tags
when old.hidden!=new.hidden
  and (exists(select 1 from folder_tag_parts) or exists(select 1 from folder_tag_summaries)) begin
 delete from folder_tag_parts;
 delete from folder_tag_summaries;
end;

create table if not exists short_name_blocks(block integer primary key,token text not null,bits blob);
create trigger if not exists short_name_ai after insert on photos begin
 delete from short_name_blocks where block=(new.id-1)/4096;
end;
create trigger if not exists short_name_au after update of name,id on photos when old.name!=new.name or old.id!=new.id begin
 delete from short_name_blocks where block=(new.id-1)/4096;
end;

-- Only files imported through a verified imTageOL manifest have membership.
create table if not exists artworks(
 id integer primary key, source integer not null references sources(id),
 site text not null, remote text not null, total integer not null, title text not null,
 author text not null, tags text not null, last integer not null default 0,
 heart integer not null default 0, dirty integer not null default 1,
 rating text not null default '', gore integer not null default 0, ai integer not null default 0,
 unique(source,site,remote)
);
create table if not exists art_pages(
 photo integer primary key references photos(id) on delete cascade,
 work integer not null references artworks(id) on delete cascade,
 page integer not null, sha text not null, fav integer not null default 0,
 hidden integer not null default 0, unique(work,page)
);
create index if not exists art_hidden on art_pages(photo) where hidden=1;
create index if not exists art_duplicates on art_pages(sha);
create table if not exists art_rules(
 work integer not null references artworks(id) on delete cascade,
 tid integer not null references tags(tid), manual integer not null,
 primary key(work,tid)
) without rowid;
create index if not exists dirty_art on artworks(id) where dirty=1;
create index if not exists art_remote on artworks(site,remote);
