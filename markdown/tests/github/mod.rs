//! Rewrites HTML to one form, so that github.com's rendering of a file and the crate's
//! rendering compare equal when a browser shows the same content for both. On both sides it drops
//! what github.com drops after rendering.

use std::fmt::Write as _;

const VOID: &[&str] = &[
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track",
    "wbr",
];

const BLOCK: &[&str] = &[
    "blockquote",
    "dd",
    "details",
    "div",
    "dl",
    "dt",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "li",
    "ol",
    "p",
    "pre",
    "section",
    "summary",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
    "ul",
];

const CONTAINER: &[&str] = &[
    "blockquote",
    "dl",
    "ol",
    "section",
    "table",
    "tbody",
    "tfoot",
    "thead",
    "tr",
    "ul",
];

const DROPPED_ATTRIBUTES: &[&str] = &[
    "class",
    "data-canonical-src",
    "data-footnote-backref-idx",
    "dir",
    "rel",
    "style",
    "tabindex",
    "target",
];

#[derive(Clone, Debug, PartialEq, Eq)]
enum Token {
    Start {
        name: String,
        attrs: Vec<(String, String)>,
    },
    End(String),
    Text(String),
}

pub fn normalize(html: &str) -> String {
    serialize(&trim(&rewrite(tokenize(html))))
}

fn tokenize(html: &str) -> Vec<Token> {
    let mut out = Vec::new();
    let mut text = String::new();
    let mut rest = html;
    while let Some(at) = rest.find('<') {
        let (before, tail) = rest.split_at(at);
        text.push_str(before);
        if let Some((token, after)) = tag(tail) {
            if let Some(token) = token {
                if !text.is_empty() {
                    out.push(Token::Text(decode(&text)));
                    text.clear();
                }
                out.push(token);
            }
            rest = after;
        } else {
            text.push('<');
            rest = tail.strip_prefix('<').unwrap_or_default();
        }
    }
    text.push_str(rest);
    if !text.is_empty() {
        out.push(Token::Text(decode(&text)));
    }
    out
}

/// github.com drops comments, declarations and processing instructions.
fn tag(s: &str) -> Option<(Option<Token>, &str)> {
    let body = s.strip_prefix('<')?;
    if let Some(comment) = body.strip_prefix("!--") {
        let end = comment.find("-->")?;
        return Some((None, comment.get(end + 3..).unwrap_or_default()));
    }
    if body.starts_with(['!', '?']) {
        let end = body.find('>')?;
        return Some((None, body.get(end + 1..).unwrap_or_default()));
    }
    let (end, body) = match body.strip_prefix('/') {
        Some(body) => (true, body),
        None => (false, body),
    };
    let name_len = body
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '-'))
        .unwrap_or(body.len());
    let (name, mut rest) = body.split_at(name_len);
    if !name.starts_with(|c: char| c.is_ascii_alphabetic()) {
        return None;
    }
    let name = name.to_ascii_lowercase();
    let mut attrs = Vec::new();
    loop {
        rest = rest.trim_start();
        if let Some(after) = rest.strip_prefix("/>").or_else(|| rest.strip_prefix('>')) {
            let token = if end {
                Token::End(name)
            } else {
                Token::Start { name, attrs }
            };
            return Some((Some(token), after));
        }
        let key_len = rest.find(|c: char| c.is_ascii_whitespace() || "=>/".contains(c))?;
        if key_len == 0 {
            return None;
        }
        let (key, after_key) = rest.split_at(key_len);
        let after_key = after_key.trim_start();
        let (value, after_value) = match after_key.strip_prefix('=') {
            Some(v) => attribute_value(v.trim_start())?,
            None => (String::new(), after_key),
        };
        attrs.push((key.to_ascii_lowercase(), value));
        rest = after_value;
    }
}

fn attribute_value(s: &str) -> Option<(String, &str)> {
    if let Some(quote) = s.chars().next().filter(|c| *c == '"' || *c == '\'') {
        let inner = s.strip_prefix(quote)?;
        let (value, after) = inner.split_once(quote)?;
        return Some((decode(value), after));
    }
    let len = s
        .find(|c: char| c.is_ascii_whitespace() || c == '>')
        .unwrap_or(s.len());
    let (value, after) = s.split_at(len);
    Some((decode(value), after))
}

fn decode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(at) = rest.find('&') {
        let (before, tail) = rest.split_at(at);
        out.push_str(before);
        if let Some((c, len)) = entity(tail) {
            out.push(c);
            rest = tail.get(len..).unwrap_or_default();
        } else {
            out.push('&');
            rest = tail.strip_prefix('&').unwrap_or_default();
        }
    }
    out.push_str(rest);
    out
}

fn entity(s: &str) -> Option<(char, usize)> {
    let end = s.get(..34).unwrap_or(s).find(';')?;
    let name = s.get(1..end)?;
    let c = match name {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" => '\u{a0}',
        _ => {
            let digits = name.strip_prefix('#')?;
            let n = match digits.strip_prefix(['x', 'X']) {
                Some(hex) => u32::from_str_radix(hex, 16).ok()?,
                None => digits.parse().ok()?,
            };
            char::from_u32(n)?
        }
    };
    Some((c, end + 1))
}

fn attr<'a>(attrs: &'a [(String, String)], key: &str) -> Option<&'a str> {
    attrs
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.as_str())
}

fn has_class(attrs: &[(String, String)], class: &str) -> bool {
    attr(attrs, "class").is_some_and(|v| v.split_ascii_whitespace().any(|c| c == class))
}

fn dropped(name: &str, attrs: &[(String, String)]) -> bool {
    (name == "a" && has_class(attrs, "anchor"))
        || (name == "h2" && attr(attrs, "id") == Some("footnote-label"))
}

/// The scheme of `url`, as github.com's sanitizer reads it.
fn scheme(url: &str) -> Option<&str> {
    let end = url.find([':', '/', '#'])?;
    url.get(..end)
        .filter(|_| url.get(end..).is_some_and(|rest| rest.starts_with(':')))
}

/// github.com wraps each image in a link with a `target`. It also drops a strong whose parent is a
/// strong, and an anchor whose scheme it doesn't allow.
fn unwrapped(name: &str, attrs: &[(String, String)], open: &[(String, bool)]) -> bool {
    match name {
        "a" => {
            attr(attrs, "target").is_some()
                || attr(attrs, "href").and_then(scheme).is_some_and(|s| {
                    !["http", "https", "mailto", "xmpp"]
                        .iter()
                        .any(|safe| s.eq_ignore_ascii_case(safe))
                })
        }
        "strong" => open.last().is_some_and(|(n, _)| n == "strong"),
        "article" => has_class(attrs, "markdown-body"),
        "div" => {
            attr(attrs, "id") == Some("file")
                || has_class(attrs, "markdown-heading")
                || has_class(attrs, "highlight")
                || has_class(attrs, "snippet-clipboard-content")
        }
        "markdown-accessiblity-table" => true,
        _ => false,
    }
}

fn rewrite(tokens: Vec<Token>) -> Vec<Token> {
    let mut out = Vec::with_capacity(tokens.len());
    let mut open: Vec<(String, bool)> = Vec::new();
    let mut tokens = tokens.into_iter();
    while let Some(token) = tokens.next() {
        match token {
            Token::Start { name, attrs } => {
                if dropped(&name, &attrs) {
                    skip(&mut tokens, &name);
                } else if name == "pre" {
                    out.extend(code_block(&mut tokens));
                } else {
                    let keep = !unwrapped(&name, &attrs, &open);
                    if !VOID.contains(&name.as_str()) {
                        open.push((name.clone(), keep));
                    }
                    if keep {
                        let attrs = clean(&name, attrs);
                        out.push(Token::Start { name, attrs });
                    }
                }
            }
            Token::End(name) => {
                let keep = match open.iter().rposition(|(n, _)| *n == name) {
                    Some(at) => open.split_off(at).first().is_none_or(|(_, keep)| *keep),
                    None => true,
                };
                if keep {
                    out.push(Token::End(name));
                }
            }
            token @ Token::Text(_) => out.push(token),
        }
    }
    out
}

fn skip(tokens: &mut impl Iterator<Item = Token>, name: &str) {
    let mut depth = 1;
    for token in tokens {
        match token {
            Token::Start { name: n, .. } if n == name => depth += 1,
            Token::End(n) if n == name => depth -= 1,
            _ => {}
        }
        if depth == 0 {
            return;
        }
    }
}

/// github.com drops every newline at the end of a block it highlights. The CommonMark suite checks
/// them.
fn code_block(tokens: &mut impl Iterator<Item = Token>) -> [Token; 5] {
    let mut text = String::new();
    for token in tokens {
        match token {
            Token::Text(t) => text.push_str(&t),
            Token::End(n) if n == "pre" => break,
            _ => {}
        }
    }
    text.truncate(text.trim_end_matches('\n').len());
    [
        Token::Start {
            name: "pre".to_owned(),
            attrs: Vec::new(),
        },
        Token::Start {
            name: "code".to_owned(),
            attrs: Vec::new(),
        },
        Token::Text(text),
        Token::End("code".to_owned()),
        Token::End("pre".to_owned()),
    ]
}

fn clean(name: &str, mut attrs: Vec<(String, String)>) -> Vec<(String, String)> {
    if name == "img"
        && let Some(src) = attr(&attrs, "data-canonical-src").map(str::to_owned)
    {
        attrs.retain(|(k, _)| k != "src");
        attrs.push(("src".to_owned(), src));
    }
    attrs.retain(|(k, v)| {
        !(DROPPED_ATTRIBUTES.contains(&k.as_str())
            || k.starts_with("aria-")
            || (k == "id" && v.is_empty()))
    });
    for (k, v) in &mut attrs {
        match k.as_str() {
            "id" => *v = local_id(v),
            "href" => {
                if let Some(id) = v.strip_prefix('#') {
                    *v = format!("#{}", local_id(id));
                }
                // github.com escapes brackets in some addresses and not in others.
                *v = v.replace("%5B", "[").replace("%5D", "]");
            }
            _ => {}
        }
    }
    attrs.sort();
    attrs
}

/// github.com ends a footnote's ids with a hash of the document.
fn local_id(id: &str) -> String {
    let id = id.strip_prefix("user-content-").unwrap_or(id);
    if !(id.starts_with("fn-") || id.starts_with("fnref-")) {
        return id.to_owned();
    }
    id.rsplit_once('-')
        .filter(|(_, hash)| hash.len() == 32 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
        .map_or(id, |(id, _)| id)
        .to_owned()
}

fn is_block(token: Option<&Token>) -> bool {
    matches!(token, Some(Token::Start { name, .. } | Token::End(name)) if BLOCK.contains(&name.as_str()))
}

fn trim(tokens: &[Token]) -> Vec<Token> {
    let mut out = Vec::with_capacity(tokens.len());
    for (i, token) in tokens.iter().enumerate() {
        let Token::Text(text) = token else {
            out.push(token.clone());
            continue;
        };
        let mut text = text.as_str();
        if i == 0 || is_block(i.checked_sub(1).and_then(|p| tokens.get(p))) {
            text = text.trim_start_matches('\n');
        }
        if i + 1 == tokens.len() || is_block(tokens.get(i + 1)) {
            text = text.trim_end_matches('\n');
        }
        if !text.is_empty() {
            out.push(Token::Text(text.to_owned()));
        }
    }
    out
}

fn serialize(tokens: &[Token]) -> String {
    let mut out = String::new();
    for token in tokens {
        match token {
            Token::Start { name, attrs } => {
                out.push('<');
                out.push_str(name);
                for (k, v) in attrs {
                    let v = v.replace('&', "&amp;").replace('"', "&quot;");
                    write!(out, " {k}=\"{v}\"").expect("writing to a String");
                }
                out.push('>');
                if CONTAINER.contains(&name.as_str()) || name == "hr" {
                    out.push('\n');
                }
            }
            Token::End(name) => {
                write!(out, "</{name}>").expect("writing to a String");
                if BLOCK.contains(&name.as_str()) {
                    out.push('\n');
                }
            }
            Token::Text(text) => {
                for c in text.chars() {
                    match c {
                        '&' => out.push_str("&amp;"),
                        '<' => out.push_str("&lt;"),
                        '>' => out.push_str("&gt;"),
                        c => out.push(c),
                    }
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::normalize;

    #[track_caller]
    fn same(github: &str, ours: &str) {
        assert_eq!(normalize(github), normalize(ours));
        assert_eq!(normalize(&normalize(github)), normalize(github));
    }

    #[track_caller]
    fn differ(a: &str, b: &str) {
        assert_ne!(normalize(a), normalize(b));
    }

    #[test]
    fn the_file_wrappers_and_direction_attributes_go() {
        same(
            r#"<div id="file" class="md" data-path="a.md"><article class="markdown-body entry-content container-lg" itemprop="text"><p dir="auto">A <a href="https://example.com" rel="nofollow">link</a>.</p>
</article></div>"#,
            "<p>A <a href=\"https://example.com\">link</a>.</p>\n",
        );
    }

    #[test]
    fn a_heading_loses_its_anchor() {
        same(
            r##"<div class="markdown-heading" dir="auto"><h2 class="heading-element" dir="auto">Usage</h2><a id="user-content-usage" class="anchor" aria-label="Permalink: Usage" href="#usage"><svg class="octicon octicon-link" viewBox="0 0 16 16" aria-hidden="true"><path d="m7.775 3.275Z"></path></svg></a></div>"##,
            "<h2>Usage</h2>\n",
        );
    }

    #[test]
    fn an_image_loses_its_proxy_and_the_link_around_it() {
        same(
            r#"<p dir="auto"><a target="_blank" rel="noopener noreferrer nofollow" href="https://camo.githubusercontent.com/fa62/6874"><img src="https://camo.githubusercontent.com/fa62/6874" alt="a cat" title="t" data-canonical-src="https://example.com/cat.png" style="max-width: 100%;"></a></p>"#,
            "<p><img src=\"https://example.com/cat.png\" alt=\"a cat\" title=\"t\" /></p>\n",
        );
    }

    #[test]
    fn highlighted_code_reads_as_its_text() {
        same(
            r#"<div class="highlight highlight-source-rust notranslate position-relative overflow-auto" dir="auto" data-snippet-clipboard-copy-content="fn main() {}"><pre><span class="pl-k">fn</span> <span class="pl-en">main</span>() {}</pre></div>"#,
            "<pre><code class=\"language-rust\">fn main() {}\n</code></pre>\n",
        );
        // github.com drops a highlighted block's final blank line too.
        same(
            "<div class=\"highlight highlight-source-rust\"><pre>a</pre></div>",
            "<pre><code class=\"language-rust\">a\n\n</code></pre>\n",
        );
    }

    #[test]
    fn footnotes_lose_their_prefixes_hashes_and_hidden_heading() {
        same(
            r##"<p dir="auto">A<sup><a href="#user-content-fn-b-916030755f8563f838acc24037fb9629" id="user-content-fnref-b-916030755f8563f838acc24037fb9629" data-footnote-ref="" aria-describedby="footnote-label">1</a></sup></p>
<section data-footnotes="" class="footnotes"><h2 id="footnote-label" class="sr-only" dir="auto">Footnotes</h2>
<ol dir="auto">
<li id="user-content-fn-b-916030755f8563f838acc24037fb9629">
<p dir="auto">Beta. <a href="#user-content-fnref-b-916030755f8563f838acc24037fb9629" data-footnote-backref="" aria-label="Back to reference 1" class="data-footnote-backref">↩</a></p>
</li>
</ol>
</section>"##,
            r##"<p>A<sup class="footnote-ref"><a href="#fn-b" id="fnref-b" data-footnote-ref>1</a></sup></p>
<section class="footnotes" data-footnotes>
<ol>
<li id="fn-b">
<p>Beta. <a href="#fnref-b" class="footnote-backref" data-footnote-backref data-footnote-backref-idx="1" aria-label="Back to reference 1">↩</a></p>
</li>
</ol>
</section>
"##,
        );
    }

    #[test]
    fn a_task_loses_its_classes_and_label() {
        same(
            r#"<ul class="contains-task-list">
<li class="task-list-item"><input type="checkbox" id="" disabled="" class="task-list-item-checkbox" aria-label="Completed task" checked=""> b</li>
</ul>"#,
            "<ul>\n<li><input type=\"checkbox\" checked=\"\" disabled=\"\" /> b</li>\n</ul>\n",
        );
    }

    #[test]
    fn a_table_loses_its_wrapper() {
        same(
            "<markdown-accessiblity-table><table>\n<thead>\n<tr>\n<th>a</th>\n</tr>\n</thead>\n</table></markdown-accessiblity-table>",
            "<table>\n<thead>\n<tr>\n<th>a</th>\n</tr>\n</thead>\n</table>\n",
        );
    }

    #[test]
    fn entities_void_tags_and_line_ends_at_block_edges_are_written_one_way() {
        same(
            "<h1>Title <em>em</em>\n</h1>\n<p dir=\"auto\">\"a\" &amp; 'b'<br>\nc</p>\n<hr>",
            "<h1>Title <em>em</em></h1>\n<p>&quot;a&quot; &amp; &#39;b&#39;<br />\nc</p>\n<hr />\n",
        );
    }

    #[test]
    fn both_sides_lose_what_the_sanitizer_drops() {
        same(
            "<p>ftp://x and irc://y and <a href=\"xmpp:a@b.c\">xmpp:a@b.c</a></p>",
            "<!-- c --><p><a href=\"ftp://x\">ftp://x</a> and <a href=\"irc://y\">irc://y</a> and <a href=\"xmpp:a@b.c\">xmpp:a@b.c</a></p>\n",
        );
        same(
            "<p><strong>foo bar</strong></p>",
            "<p><strong>foo <strong>bar</strong></strong></p>\n",
        );
        same(
            "<p><a href=\"http://www.example.com][x\">www.example.com][x</a></p>",
            "<p><a href=\"http://www.example.com%5D%5Bx\">www.example.com][x</a></p>\n",
        );
    }

    #[test]
    fn what_draws_differently_stays_different() {
        differ("<p>a b</p>", "<p>a\nb</p>");
        differ("<p>a<br>\nb</p>", "<p>a\nb</p>");
        differ("<p><em>a</em></p>", "<p><strong>a</strong></p>");
        differ("<p><em>a <em>b</em></em></p>", "<p><em>a b</em></p>");
        differ(
            "<p><strong>a <em>b <strong>c</strong></em></strong></p>",
            "<p><strong>a <em>b c</em></strong></p>",
        );
        differ(
            "<ul>\n<li>a</li>\n</ul>",
            "<ul>\n<li>\n<p>a</p>\n</li>\n</ul>",
        );
        differ("<p><a href=\"https://x\">x</a></p>", "<p>x</p>");
        differ("<p><a href=\"/x\">x</a></p>", "<p>x</p>");
        differ(
            "<pre><code>a\n\nb\n</code></pre>",
            "<pre><code>a\nb\n</code></pre>",
        );
        differ(
            "<p><img src=\"a\" alt=\"x\"></p>",
            "<p><img src=\"a\" alt=\"y\"></p>",
        );
        differ(
            "<ol start=\"3\">\n<li>a</li>\n</ol>",
            "<ol>\n<li>a</li>\n</ol>",
        );
    }
}
