fn main() {
    // Without this, a new migration doesn't trigger a rebuild, and the server
    // boots on the old schema.
    println!("cargo:rerun-if-changed=../migrations");
}
