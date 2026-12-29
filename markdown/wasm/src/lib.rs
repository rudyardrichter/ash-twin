//! A caller allocates the body's UTF-8 bytes, calls [`parse`], copies the result out, and frees
//! the bytes.

use std::alloc::Layout;
use std::sync::{Mutex, PoisonError};

use markdown::Options;

/// The next [`parse`] overwrites this, so a caller copies the result out first.
static OUT: Mutex<Vec<u32>> = Mutex::new(Vec::new());

/// The hash of this build's sources, as `web/scripts/build-markdown.sh` computed it.
static SOURCE_HASH: [u8; 64] = hash_digits(option_env!("ASHTWIN_MARKDOWN_SOURCE_HASH"));

#[allow(
    clippy::indexing_slicing,
    reason = "the assert bounds both indexes, and this runs at compile time"
)]
const fn hash_digits(hash: Option<&str>) -> [u8; 64] {
    let mut digits = [b'0'; 64];
    if let Some(hash) = hash {
        let bytes = hash.as_bytes();
        assert!(bytes.len() == 64, "the source hash is 64 hex digits");
        let mut i = 0;
        while i < 64 {
            digits[i] = bytes[i];
            i += 1;
        }
    }
    digits
}

#[must_use]
pub fn options(bits: u32) -> Options {
    let on = |bit: u32| bits & (1 << bit) != 0;
    Options {
        html: on(0),
        tables: on(1),
        tasks: on(2),
        strikethrough: on(3),
        autolinks: on(4),
        footnotes: on(5),
        wikilinks: on(6),
        empty_tasks: on(7),
    }
}

#[must_use]
pub fn bits(o: &Options) -> u32 {
    [
        o.html,
        o.tables,
        o.tasks,
        o.strikethrough,
        o.autolinks,
        o.footnotes,
        o.wikilinks,
        o.empty_tasks,
    ]
    .iter()
    .enumerate()
    .fold(0, |bits, (bit, &on)| bits | u32::from(on) << bit)
}

fn layout(len: usize) -> Option<Layout> {
    Layout::from_size_align(len.max(1), 8).ok()
}

#[unsafe(no_mangle)]
pub extern "C" fn allocate(len: usize) -> *mut u8 {
    match layout(len) {
        // SAFETY: the layout's size isn't zero.
        Some(layout) => unsafe { std::alloc::alloc(layout) },
        None => std::ptr::null_mut(),
    }
}

/// # Safety
/// `ptr` came from [`allocate`] with this `len`, and isn't freed yet.
// This must not be called `free`; natively, a `no_mangle` `free` replaces libc's.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn deallocate(ptr: *mut u8, len: usize) {
    if let Some(layout) = layout(len) {
        // SAFETY: the caller's contract.
        unsafe { std::alloc::dealloc(ptr, layout) }
    }
}

/// The returned encoding stays valid until the next call.
///
/// # Safety
/// `ptr` points to `len` initialized bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn parse(ptr: *const u8, len: usize, bits: u32) -> *const u32 {
    // SAFETY: the caller's contract.
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
    let Ok(src) = std::str::from_utf8(bytes) else {
        return std::ptr::null();
    };
    let tree = markdown::parse(src, &options(bits));
    let mut out = OUT.lock().unwrap_or_else(PoisonError::into_inner);
    markdown::flat::encode(&tree, &mut out);
    out.as_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn source_hash() -> *const u8 {
    SOURCE_HASH.as_ptr()
}
