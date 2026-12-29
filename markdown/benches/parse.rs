//! A 50 KB note must parse in under 0.5 ms on the development Mac.

use std::time::Duration;

use criterion::{BenchmarkId, Criterion, Throughput, criterion_group, criterion_main};
use markdown::{Options, Render, parse, render_html};

fn section(i: usize) -> String {
    format!(
        "## Section {i}\n\
         \n\
         Some prose about [[Topic {i}]] with *emphasis*, **strong** text, `code`, a \
         [link](https://example.com/{i}) and a footnote[^n{i}]. It wraps onto\n\
         a second line, as written prose does, and mentions www.example.org too.\n\
         \n\
         - first item, linking [[Note {i}|an alias]]\n\
         \u{20} - a nested item with ~~struck~~ text\n\
         \u{20} - [ ] an open task\n\
         \u{20} - [x] a done task\n\
         - second item\n\
         \n\
         1. one\n\
         2. two, with a [reference][r{i}]\n\
         \n\
         > if your girl\n\
         > - dances wunderbar\n\
         > - lived in russia long ago\n\
         >\n\
         > that's not your girl, that's Rasputin\n\
         \n\
         | name | value |\n\
         | --- | ---: |\n\
         | alpha | {i} |\n\
         | [[Beta]] | 2 |\n\
         \n\
         ```rust\n\
         fn main() {{ println!(\"{i}\"); }}\n\
         ```\n\
         \n\
         [r{i}]: https://example.com/ref/{i}\n\
         [^n{i}]: The note for section {i}.\n\
         \n"
    )
}

fn note(bytes: usize) -> String {
    let mut out = String::new();
    let mut i = 0;
    while out.len() < bytes {
        out.push_str(&section(i));
        i += 1;
    }
    let mut end = bytes;
    while !out.is_char_boundary(end) {
        end -= 1;
    }
    out.truncate(end);
    out
}

const SIZES: [(&str, usize); 4] = [
    ("1k", 1_000),
    ("10k", 10_000),
    ("50k", 50_000),
    ("100k", 100_000),
];

fn benches(c: &mut Criterion) {
    let mut g = c.benchmark_group("markdown");
    g.sample_size(30).measurement_time(Duration::from_secs(3));
    for (name, bytes) in SIZES {
        let body = note(bytes);
        g.throughput(Throughput::Bytes(body.len() as u64));
        g.bench_with_input(BenchmarkId::new("parse", name), &body, |b, body| {
            b.iter(|| parse(body, &Options::NOTES));
        });
        g.bench_with_input(BenchmarkId::new("wikilinks", name), &body, |b, body| {
            b.iter(|| parse(body, &Options::NOTES).wikilinks().len());
        });
        g.bench_with_input(BenchmarkId::new("render", name), &body, |b, body| {
            let tree = parse(body, &Options::NOTES);
            b.iter(|| render_html(&tree, &Render::DIALECT));
        });
    }
    g.finish();
}

criterion_group!(group, benches);
criterion_main!(group);
