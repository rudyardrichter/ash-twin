//! `web/scripts/build-markdown.sh` runs this.

#[path = "../tests/source/mod.rs"]
mod source;

fn main() -> std::io::Result<()> {
    println!("{}", source::source_hash(&source::root())?);
    Ok(())
}
