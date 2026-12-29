use std::fmt::Write as _;
use std::time::{Duration, Instant};

use markdown::{Options, Render, parse, render_html};

type Case = (&'static str, fn(usize) -> String);

fn repeat(s: &str, n: usize) -> String {
    s.repeat(n)
}

const CASES: &[Case] = &[
    ("nested strong emphasis", |n| {
        format!("{}b{}", repeat("*a **a ", n), repeat(" a** a*", n))
    }),
    ("emphasis closers with no openers", |n| repeat("a_ ", n)),
    ("emphasis openers with no closers", |n| repeat("_a ", n)),
    ("link closers with no openers", |n| repeat("a]", n)),
    ("link openers with no closers", |n| repeat("[a", n)),
    ("mismatched openers and closers", |n| repeat("*a_ ", n)),
    ("openers and closers in multiples of 3", |n| {
        format!("a**b{}", repeat("c* ", n))
    }),
    ("link openers and emphasis closers", |n| repeat("[ a_", n)),
    ("an opener, a paren and a link tail", |n| repeat("[ (](", n)),
    ("nested brackets", |n| {
        format!("{}a{}", repeat("[", n), repeat("]", n))
    }),
    ("nested quotes", |n| format!("{}a\n", repeat("> ", n))),
    // The depth cycles several times at both sizes, so both nest alike. A line's cost grows with
    // its depth.
    ("deeply nested lists", |n| {
        let mut s = String::new();
        for i in 0..n {
            let _ = writeln!(s, "{}* a", "  ".repeat(i % 60));
        }
        s
    }),
    ("NUL bytes", |n| repeat("abc\u{0}de\u{0}", n)),
    ("backtick runs of every length", |n| {
        let mut s = String::new();
        for i in 1..n {
            let _ = write!(s, "e{}", "`".repeat(i % 2000));
        }
        s
    }),
    ("unclosed angle-bracket destinations", |n| {
        repeat("[a](<b", n)
    }),
    ("unclosed destinations", |n| repeat("[a](b", n)),
    ("unclosed comments", |n| format!("</{}", repeat("<!--", n))),
    ("a flood of reference definitions", |n| {
        let mut s = String::new();
        for i in 0..n {
            let _ = writeln!(s, "[{i}]: u");
        }
        s + &repeat("[0] ", n)
    }),
    ("unclosed wikilink openers", |n| repeat("[[a ", n)),
    ("wikilink openers inside link text", |n| repeat("[x [[a", n)),
    ("nested wikilinks and emphasis", |n| repeat("*[[a*]] ", n)),
    ("table rows", |n| {
        format!("| a | b |\n| - | - |\n{}", repeat("| x | y |\n", n))
    }),
    ("table columns", |n| {
        format!("{}\n{}\n", repeat("| a ", n), repeat("| - ", n))
    }),
    ("www addresses", |n| repeat("www.a.b ", n)),
    ("underscores in a domain", |n| {
        format!("www.{}", repeat("_a.", n))
    }),
    ("parentheses after an address", |n| {
        format!("http://x.y/{}", repeat("(", n))
    }),
    ("rejected addresses after punctuation", |n| {
        repeat("(www._", n)
    }),
    ("rejected scheme addresses after punctuation", |n| {
        repeat("(http://a_", n)
    }),
    ("addresses inside an open bracket", |n| {
        format!("[{}", repeat("\"https://a.b/c\", ", n))
    }),
    ("addresses after quotes", |n| repeat("\"www.a.b\", ", n)),
    ("at signs", |n| repeat("a@b@", n)),
    ("footnote references", |n| {
        format!("{}\n\n[^1]: a\n", repeat("[^1]", n))
    }),
    ("strikethrough openers", |n| repeat("~~a ", n)),
    ("unmatched delimiters under many links", |n| {
        repeat("_a ", n) + &repeat("[x](y) ", n)
    }),
    ("open brackets under many links", |n| {
        repeat("[a ", n) + &repeat("[x](y) ", n)
    }),
    ("open image brackets under many links", |n| {
        repeat("![a ", n) + &repeat("[x](y) ", n)
    }),
    ("open brackets under many wikilinks", |n| {
        repeat("[a ", n) + &repeat("[[b]] ", n)
    }),
];

fn size_for(make: fn(usize) -> String, bytes: usize) -> usize {
    let (mut lo, mut hi) = (1, 1);
    while make(hi).len() < bytes {
        lo = hi;
        hi *= 2;
    }
    while lo < hi {
        let mid = usize::midpoint(lo, hi);
        if make(mid).len() < bytes {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    lo
}

fn time(src: &str) -> Duration {
    (0..3)
        .map(|_| {
            let start = Instant::now();
            let tree = parse(src, &Options::GFM);
            let notes = parse(src, &Options::NOTES);
            std::hint::black_box((render_html(&tree, &Render::SPEC), notes.len()));
            start.elapsed()
        })
        .min()
        .unwrap_or_default()
}

#[test]
fn every_pathological_input_parses_in_linear_time() {
    let mut slow = Vec::new();
    for (name, make) in CASES {
        let small = make(size_for(*make, 10_000));
        let large = make(size_for(*make, 100_000));
        let (a, b) = (time(&small), time(&large));
        // Below a millisecond, timer noise outweighs the input.
        let ratio = b.as_secs_f64() / a.as_secs_f64().max(0.001);
        if ratio > 15.0 {
            slow.push(format!(
                "{name}: {a:?} at {} B, {b:?} at {} B",
                small.len(),
                large.len()
            ));
        }
    }
    assert!(slow.is_empty(), "superlinear:\n{}", slow.join("\n"));
}
