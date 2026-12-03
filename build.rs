fn main() {
    println!("cargo:rerun-if-changed=assets/cloudwave.rc");
    println!("cargo:rerun-if-changed=assets/cloudwave.ico");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        embed_resource::compile("assets/cloudwave.rc", embed_resource::NONE)
            .manifest_optional()
            .expect("failed to embed icon resource");
    }
}
