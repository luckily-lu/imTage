fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        println!("cargo:rerun-if-changed=imtage.rc");
        println!("cargo:rerun-if-changed=imtage.manifest");
        println!("cargo:rerun-if-changed=../../../imTage-assets/imTage-icon.ico");
        embed_resource::compile_for("imtage.rc", ["imtage"], embed_resource::NONE)
            .manifest_required()
            .expect("embed the imTage Windows icon");
    }
}
