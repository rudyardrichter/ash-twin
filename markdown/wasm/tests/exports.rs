//! These tests call the exports the way the JavaScript binding calls them.

use std::sync::{Mutex, PoisonError};

use markdown::Options;
use markdown::flat::{FORMAT, HEADER_WORDS};
use markdown_wasm::{allocate, bits, deallocate, options, parse};

/// The next call overwrites the result, and the test harness runs tests on several threads.
static ONE_CALLER: Mutex<()> = Mutex::new(());

fn call(src: &[u8], options: &Options) -> Option<Vec<u32>> {
    let _one = ONE_CALLER.lock().unwrap_or_else(PoisonError::into_inner);
    let ptr = allocate(src.len());
    assert!(!ptr.is_null());
    // SAFETY: `ptr` has room for `src.len()` bytes, and `parse`'s result stays valid until the
    // next call.
    unsafe {
        std::ptr::copy_nonoverlapping(src.as_ptr(), ptr, src.len());
        let out = parse(ptr, src.len(), bits(options));
        let copy = (!out.is_null()).then(|| {
            let header = std::slice::from_raw_parts(out, HEADER_WORDS);
            let &[_, nodes, records, lines, strings] = header else {
                return Vec::new();
            };
            let words = HEADER_WORDS
                + [nodes, records, 4 * lines].iter().sum::<u32>() as usize
                + (strings as usize).div_ceil(4);
            std::slice::from_raw_parts(out, words).to_vec()
        });
        deallocate(ptr, src.len());
        copy
    }
}

#[test]
fn parse_returns_the_native_encoding() {
    let src = "# Notes\n\n- [ ] see [[Café|the café]]\n- [x] *done* `x`\n\n| a | b |\n|:-|-:|\n| 1 | 😀 |\n";
    for o in [Options::COMMONMARK, Options::GFM, Options::NOTES] {
        let mut want = Vec::new();
        markdown::flat::encode(&markdown::parse(src, &o), &mut want);
        assert_eq!(call(src.as_bytes(), &o), Some(want));
    }
}

#[test]
fn a_second_parse_replaces_the_first() {
    let first = call(
        b"a long first body\n\nwith two paragraphs\n",
        &Options::NOTES,
    );
    let second = call(b"b\n", &Options::NOTES).expect("UTF-8");
    assert_eq!(second[0], FORMAT);
    assert_eq!(second[1], 3, "a document, a paragraph and its text");
    assert_ne!(first, Some(second));
}

#[test]
fn bytes_that_are_not_utf8_return_null() {
    assert_eq!(call(b"a \xff b", &Options::NOTES), None);
}

#[test]
fn the_empty_body_parses() {
    let out = call(b"", &Options::NOTES).expect("UTF-8");
    assert_eq!(out[1], 1, "the document alone");
}

#[test]
fn option_bits_round_trip() {
    for o in [Options::COMMONMARK, Options::GFM, Options::NOTES] {
        assert_eq!(options(bits(&o)), o);
    }
    assert_eq!(bits(&Options::COMMONMARK), 1);
    assert_eq!(bits(&Options::NOTES), 254);
}
