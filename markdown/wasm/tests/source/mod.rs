//! `web/scripts/build-markdown.sh` embeds [`source_hash`] in each build and in the committed
//! `source-hash` file, and `tests/artifacts.rs` recomputes it.
//!
//! The hash covers the build script, which sets every profile value and flag. Of the root
//! manifest it only covers `[workspace.package]`, which sets the edition. The crates have no
//! other dependencies, so `Cargo.lock` can't change the build.

use std::fmt::Write;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

pub fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

pub fn source_hash(root: &Path) -> io::Result<String> {
    let mut files = vec![
        "markdown/Cargo.toml".to_string(),
        "markdown/wasm/Cargo.toml".to_string(),
        "web/scripts/build-markdown.sh".to_string(),
    ];
    for dir in ["markdown/src", "markdown/wasm/src"] {
        walk(root, dir, &mut files)?;
    }
    files.sort();
    let mut hasher = Sha256::new();
    for file in &files {
        add(&mut hasher, file, &fs::read(root.join(file))?);
    }
    let manifest = fs::read_to_string(root.join("Cargo.toml"))?;
    add(
        &mut hasher,
        "Cargo.toml [workspace.package]",
        package_table(&manifest).as_bytes(),
    );
    let mut hex = String::with_capacity(64);
    for b in hasher.finalize() {
        let _ = write!(hex, "{b:02x}");
    }
    Ok(hex)
}

fn add(hasher: &mut Sha256, name: &str, bytes: &[u8]) {
    hasher.update(name.as_bytes());
    hasher.update([0]);
    hasher.update(bytes.len().to_string().as_bytes());
    hasher.update([0]);
    hasher.update(bytes);
}

/// Only `.rs` files compile, and a `.DS_Store` or an editor's swap file in the tree must not mark
/// the builds stale.
fn walk(root: &Path, dir: &str, files: &mut Vec<String>) -> io::Result<()> {
    for entry in fs::read_dir(root.join(dir))? {
        let entry = entry?;
        let file = entry.file_name().to_string_lossy().into_owned();
        let name = format!("{dir}/{file}");
        if file.starts_with('.') {
            continue;
        }
        if entry.file_type()?.is_dir() {
            walk(root, &name, files)?;
        } else if Path::new(&file).extension().is_some_and(|e| e == "rs") {
            files.push(name);
        }
    }
    Ok(())
}

fn package_table(manifest: &str) -> String {
    manifest
        .lines()
        .skip_while(|line| line.trim() != "[workspace.package]")
        .enumerate()
        .take_while(|(i, line)| *i == 0 || !line.starts_with('['))
        .fold(String::new(), |mut table, (_, line)| {
            table.push_str(line);
            table.push('\n');
            table
        })
}
