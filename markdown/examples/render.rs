use std::io::Read as _;

use markdown::{NodeId, Options, Render, Tree, parse, render_html};

fn dump(tree: &Tree<'_>, id: NodeId, depth: usize) {
    let node = tree.node(id);
    println!(
        "{:indent$}{id} {:?} {}..{} {:?}",
        "",
        node.kind,
        node.start,
        node.end,
        tree.text(id),
        indent = depth * 2
    );
    for child in tree.children(id) {
        dump(tree, child, depth + 1);
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let flag = |name: &str| args.iter().any(|arg| arg == name);
    let mut src = String::new();
    std::io::stdin()
        .read_to_string(&mut src)
        .expect("stdin is UTF-8");
    let (options, render) = if flag("--spec") {
        (Options::GFM, Render::SPEC)
    } else {
        (Options::NOTES, Render::DIALECT)
    };
    let tree = parse(&src, &options);
    if flag("--tree") {
        dump(&tree, 0, 0);
    } else {
        print!("{}", render_html(&tree, &render));
    }
}
