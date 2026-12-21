use std::{
    env,
    fs::{self, File},
    io::Write,
    path::{Path, PathBuf},
};

fn mime_for(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".html") {
        "text/html; charset=utf-8"
    } else if lower.ends_with(".js") || lower.ends_with(".mjs") {
        "text/javascript; charset=utf-8"
    } else if lower.ends_with(".css") {
        "text/css; charset=utf-8"
    } else if lower.ends_with(".svg") {
        "image/svg+xml"
    } else if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".woff2") {
        "font/woff2"
    } else if lower.ends_with(".woff") {
        "font/woff"
    } else if lower.ends_with(".json") {
        "application/json; charset=utf-8"
    } else {
        "application/octet-stream"
    }
}

fn collect_files(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut items: Vec<_> = entries.flatten().collect();
    items.sort_by_key(|e| e.file_name());
    for entry in items {
        let path = entry.path();
        if path.is_dir() {
            println!("cargo:rerun-if-changed={}", path.display());
            collect_files(root, &path, out);
        } else if path.is_file() {
            println!("cargo:rerun-if-changed={}", path.display());
            if let Ok(rel) = path.strip_prefix(root) {
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                out.push((rel_str, path));
            }
        }
    }
}

fn generate_embedded_web() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let dist_dir = manifest_dir.join("../web/dist");
    println!("cargo:rerun-if-changed={}", dist_dir.display());

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let dest = out_dir.join("embedded_web.rs");
    let mut file = File::create(&dest).expect("create embedded_web.rs");

    let index_path = dist_dir.join("index.html");
    if !index_path.is_file() {
        panic!(
            "前端编译产物不存在：{}\n请先在 imTage-src/imTage-rust/web 目录执行前端构建（pnpm run build）。",
            index_path.display()
        );
    }

    let mut files = Vec::new();
    collect_files(&dist_dir, &dist_dir, &mut files);

    writeln!(
        file,
        "pub const INDEX_HTML: &str = include_str!({:?});",
        index_path
    )
    .unwrap();
    writeln!(
        file,
        "pub fn lookup_embedded(rel_path: &str) -> Option<(&'static str, &'static [u8])> {{"
    )
    .unwrap();
    writeln!(file, "    match rel_path {{").unwrap();
    for (rel, full) in &files {
        if rel == "index.html" {
            continue;
        }
        let mime = mime_for(rel);
        writeln!(
            file,
            "        {:?} => Some(({:?}, include_bytes!({:?}))),",
            rel, mime, full
        )
        .unwrap();
    }
    writeln!(file, "        _ => None,").unwrap();
    writeln!(file, "    }}").unwrap();
    writeln!(file, "}}").unwrap();
}

fn main() {
    generate_embedded_web();

    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        println!("cargo:rerun-if-changed=imtage.rc");
        println!("cargo:rerun-if-changed=imtage.manifest");
        println!("cargo:rerun-if-changed=../../../imTage-assets/imTage-icon.ico");
        let version = [
            concat!(
                "IMTAGE_FILE_VERSION=",
                env!("CARGO_PKG_VERSION_MAJOR"),
                ",",
                env!("CARGO_PKG_VERSION_MINOR"),
                ",",
                env!("CARGO_PKG_VERSION_PATCH"),
                ",0"
            ),
            concat!("IMTAGE_VERSION_TEXT=\"", env!("CARGO_PKG_VERSION"), "\""),
        ];
        embed_resource::compile_for("imtage.rc", ["imtage"], version)
            .manifest_required()
            .expect("embed the imTage Windows resources");
    }
}
