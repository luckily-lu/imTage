fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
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
