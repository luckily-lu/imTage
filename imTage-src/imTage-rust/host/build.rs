fn main() {
    println!("cargo:rerun-if-changed=src/recycle_windows.c");
    if std::env::var_os("CARGO_CFG_WINDOWS").is_some() {
        cc::Build::new()
            .file("src/recycle_windows.c")
            .flag_if_supported("/std:c11")
            .compile("imtage_recycle");
        for lib in ["ole32", "shell32", "uuid"] {
            println!("cargo:rustc-link-lib={lib}");
        }
    }
}
