# Markdown dialect

This file defines the markdown that ash-twin reads and writes, and the
parser that reads it. It's portable. Nothing here refers to ash-twin's
code.

The rule in one sentence: a note renders the way github.com renders the
same text in a `.md` file, plus wikilinks, minus raw HTML. The baseline
(section 1) lists what the dialect leaves out and its one limit. Sections
2 and 3 list every place where it renders differently from github.com,
with the reason.

## 1. Baseline

- **CommonMark 0.31.2** (https://spec.commonmark.org/0.31.2/), all of it.
  This includes setext headings, indented code, lazy continuation, list
  items that contain blocks, link reference definitions, backslash escapes,
  entity references, and hard line breaks (two trailing spaces, or a
  trailing backslash).
- **The GFM extensions** as github.com renders them:
  - tables;
  - task list items;
  - strikethrough;
  - extended autolinks: `www.` addresses, `http://`, `https://` and
    `ftp://` addresses, email addresses, and `mailto:` and `xmpp:`
    addresses;
  - footnotes.

  The sources, in order of authority, are:
  1. github.com's output, recorded in the golden corpus (section 6.3);
  2. cmark-gfm's `test/extensions.txt`;
  3. the published GFM spec (0.29-gfm, https://github.github.com/gfm/).

  Known places where github.com and its parser, cmark-gfm, depart from
  the spec texts:
  - a single tilde strikes through (`~a~`) as well as two;
  - an `http://`, `https://` or `ftp://` address doesn't require a
    period in its domain, so `http://localhost` is a link;
  - no extended autolink starts inside link text;
  - github.com finds extended autolinks twice:
    - **The scan** finds them as cmark-gfm does. It finds none while a `[`
      is open, and a `www.` address only after whitespace or `*`, `_`,
      `~` or `(`. A scheme address may start after any character that
      isn't an ASCII letter, so `"https://x.com"` links.
    - **A second pass**, once links are parsed, looks in the text outside
      links and outside raw `<a>`, `<code>`, `<kbd>` and `<pre>` elements.
      It finds an address after any character that isn't a letter or
      digit, inside brackets that made no link, and `www.` in any case.
      So `"www.x.com"`, `[www.x.com is not closed` and `WWW.x.com` all
      link. The address ends where other markup starts. It drops a final
      `]` or `)` that nothing in the address opened, and a final `;`
      alone, where the scan drops the entity it ends.
    - Every email address is found in the second pass, so one may run
      through backslash escapes and entities: `foo\_bar@example.com`
      links `foo_bar@example.com`;
  - `![^` is the text `!` followed by a bracket, so `![^x](u)` is a link;
  - a blank second label, as in `[foo][ ]`, reads as `[]`;
  - a link label is at most 1000 bytes long, where CommonMark says 999
    characters.

  github.com also follows an older CommonMark in two places, where the
  dialect keeps 0.31.2 (section 3.7).
- **A single newline inside a paragraph is a soft break**, as in a
  github.com file. The dialect draws it as a line break (section 3.6).
- **Line endings and special characters.** `\r\n` and `\r` end a line, as
  `\n` does, so an application that numbers lines counts all three.
  U+0000 renders as U+FFFD. A byte order mark at the start of the text
  belongs to no node. The parser never rewrites the text, so every range
  indexes the text as given (section 4.1).
- **Ordered lists count from their first number.** `1.` `1.` `1.` shows
  1, 2, 3, and `3.` `5.` shows 3, 4. The label style of nested ordered
  lists (1, a, i) belongs to the renderer, not the grammar.
- **The one limit: containers nest at most 100 deep.** A quote or list
  marker deeper than that is text. This bounds the parser's stack
  (section 6.4).

Not part of the dialect:
- emoji shortcodes;
- `> [!NOTE]` alerts;
- math;
- heading anchors;
- mentions;
- issue references.

## 2. Extensions

### 2.1 Wikilinks

`[[Target]]` links to the note titled `Target`. `[[Target|shown text]]`
links to the same note and shows `shown text`.

**Grammar.**
- **The opener** is `[[`.
- **The inner text** runs to the first `]`. That `]` must be followed by
  a second `]`.
- **The inner text may contain a single `[`, but never `[[`.** So an
  unclosed opener ends at the next opener, and the link after it still
  parses.
- **The inner text may cross a soft line break** inside its paragraph. It
  may not cross a block boundary, such as a blank line or the end of a
  quote or list item.
- **The first `|` in the inner text ends the target.** The rest is the
  alias.
- **Backslash escapes and entity references aren't decoded** inside a
  wikilink. The inner text is literal, as in a code span. Table cells
  are the one exception (below).
- **When the text after a `[[` forms no wikilink, both brackets are
  ordinary CommonMark brackets.** That happens when no `]]` follows, when
  a `[[` comes first, when the inner text is empty, and when the target
  before a `|` is blank. So `[[]]` and `[[|a]]` are text, and `[[|a]](u)`
  is a link whose text is `[|a]`.

**Whitespace**, in this section, means the characters that JavaScript's
`String.prototype.trim` removes: U+0009 to U+000D, U+0020, U+00A0,
U+1680, U+2000 to U+200A, U+2028, U+2029, U+202F, U+205F, U+3000 and
U+FEFF.

**The title**, which is the text a link resolves by:
- **Without a `|`:** the inner text exactly as written, leading and
  trailing spaces included.
- **With a `|`:** the target trimmed of whitespace.
- **Line breaks:** in both cases, each line break inside the target
  becomes one space. That space replaces the line ending, the spaces and
  tabs before it, and the container prefix and the spaces and tabs after
  it. The container prefix is the `>` markers and the list indentation.

**The alias** is the text after the `|`, trimmed of whitespace, with line
breaks treated as in the title. It's plain text, not parsed as markdown.
A blank alias falls back to the title.

**Source ranges.** A wikilink's `target` range is the raw bytes from the
first character of the title to its last. Line breaks and prefixes inside
it are included. A rename replaces exactly that range with the new title,
so the brackets and any `|alias` stay where the author put them. The
`alias` range covers the alias the same way.

**Precedence.**
- **Wikilinks join the group of inline constructs where the leftmost
  opener wins:** code spans, autolinks, extended autolinks and (in HTML
  mode, section 3.1) raw HTML.
  - `` `a [[b]]` `` is code, and ``[[a `b]] c` `` is a wikilink followed
    by text.
  - `see https://ex.com/[[Foo]]` is one extended autolink. The address
    starts first and runs to the next whitespace.
  - An address that only the second autolink pass (section 1) finds
    doesn't take part, because that pass runs after wikilinks are parsed.
    So `"www.ex.com/[[Foo]]"` has the wikilink `Foo`, and the address is
    `www.ex.com/`.
- **A wikilink is an atom to everything else.** A delimiter inside it
  never pairs with one outside it, so `**a [[b** c]]**` is one strong
  span that contains `a ` and the wikilink `b** c`.
- **A wikilink counts as a link for CommonMark's rule that links don't
  nest.** Like a link, it deactivates every `[` opener before it.
  - `[see [[a]]](u)` is the text `[see `, the wikilink `a`, then the text
    `](u)`.
  - `[[a]](u)` is the wikilink `a` followed by the text `(u)`.
- **A wikilink beats a reference link.** `[[x]]` stays a wikilink when a
  definition `[x]: url` exists.
- **`![[a]]`** is the text `!` followed by the wikilink `a`.
- **Inside an image description**, `[[a]]` renders as its title in the
  alt text and doesn't count as a link.
- **In a table cell, the cell split comes first**, and then `\|` reads as
  `|` (section 4.1). `[[A|b]]` in a cell splits at the pipe, and
  `[[A\|b]]` is the wikilink `A` with the alias `b`.
- **`\[[A]]`** doesn't contain a wikilink, because the escaped `[` doesn't
  leave a `[[` opener. The rest parses as CommonMark. That gives the text
  `[[A]]`, or, when `[A]: url` is defined, the text `[`, the link `A` and
  the text `]`.

**What counts as a link** for backlinks and renames: every wikilink the
renderer shows as a link, and nothing else. There is one list, and the
parser's `wikilinks` query (section 4.4) produces it. No other scanner
computes it.

### 2.2 Empty task items

GFM only makes a list item a task when its marker, `[ ]`, `[x]` or `[X]`,
is followed by whitespace and then content. Here a marker with nothing
after it also makes an **empty task**: `- [ ]`, with or without trailing
spaces. An editor that opens a new task after a task requires this,
because the new item has no text yet. GitHub shows the literal `[ ]`
instead.

An empty task item doesn't contain a paragraph. Its task marker is its only
content.

### 2.3 Images on a line of their own

The grammar has no image block. An image is an inline. An image is
**alone on its line** when nothing comes before it on its first line but
the container prefix and whitespace, and nothing comes after it on its
last line but whitespace. The renderer draws such an image as a block,
and an editor may treat it as a block of its own. A paragraph that
contains text, then such an image, then more text draws as text, image,
text.
github.com does the same in effect, because a wide image fills the line.

**The application resolves image destinations.** The renderer passes each
image to a resolver that the application supplies. The resolver gets the
destination's decoded string and its raw source range, and returns the
address to load, or nothing.
- A resolver that maps relative destinations to stored files should match
  the raw source text, not the decoded string. A scanner that finds the
  stored files a note uses by reading its raw text then finds every file
  the renderer shows.
- An image the resolver doesn't resolve draws as a remote image
  (section 3.3) when its destination is `http` or `https`, and as its
  alt text otherwise.

## 3. Deviations from github.com

### 3.1 Raw HTML is text

**The parser's production mode doesn't recognize HTML.** There are no
HTML blocks and no inline HTML. A `<` is literal text, unless it opens an
autolink (`<https://x>`, `<a@b.c>`). So `Vec<u8>`, `<name>` and
`<div>[[Foo]]</div>` all show as typed, and the wikilink in the last one
works.

github.com instead passes HTML through a sanitizer. That drops whatever
the sanitizer doesn't allow, so `Vec<u8>` loses its `<u8>`. A notes app
must never lose text the user wrote, and a sanitizer is security-critical
code that the app would then have to maintain.

The parser keeps an **HTML mode** so that the CommonMark spec suite runs
unchanged (section 6.1). That suite checks every other rule too, which is
worth more than the HTML code costs. Production never enables HTML mode.

### 3.2 Link destinations

**A link is only drawn as a link when its destination's scheme is
`http`, `https` or `mailto`**, in any case. This applies to inline links,
reference links, autolinks and extended autolinks.

Every other destination draws the link's text without an anchor. That
covers `javascript:`, `data:`, `xmpp:`, relative paths and `#fragment`.
CommonMark itself filters nothing. Image destinations go through the
application's resolver (section 2.3).

### 3.3 Remote images

An image whose destination is `http` or `https` draws as a link to that
address. The link's label is the alt text, or the address's host when the
alt text is empty. Nothing is fetched.

github.com shows remote images through its own image proxy, so the
viewer's address never reaches the image's host. Without a proxy,
fetching the image reveals to its host who read the note and when.

### 3.4 Footnotes

- **References follow github.com.** A reference shows its number, in
  order of first reference. A reference with no definition is literal
  text. Labels match without regard to case, as link labels do.
- **Definitions render where they are written**, each showing its number.
  github.com collects them at the end of the document.
- **A definition that nothing references renders in place without a
  number.** github.com drops it, which hides text the user wrote.

Reading order then equals source order. An editor that acts on a run of
blocks acts on one contiguous run of lines, and no block shows away from
where it was written.

### 3.5 Link reference definitions

A definition such as `[1]: https://example.com` makes `[text][1]` a link,
and github.com draws the definition line itself as nothing. Here it draws
as one muted line in place, showing its source. Nothing the user wrote
then becomes invisible, and a reader that edits by clicking a block can
still reach the line.

### 3.6 Line breaks

**A soft line break draws as a line break**, as in a GitHub comment or
issue. A github.com file draws it as a space. Here one newline starts a new
line, which is what a person who typed one expects. A hard break, two
trailing spaces or a trailing backslash, draws the same single line break.
The break after an image that draws as a block (section 2.3) doesn't
draw a line break, because the block already ends its line, and one more
would draw an empty line.

The tree keeps its `soft_break` nodes, so only drawing changes. The spec
profile draws a space instead, and `plain_text` returns a space, so a
title or a search joins the lines. A reader may let the user draw soft
breaks as spaces instead; ash-twin's Line breaks setting does.

### 3.7 Where github.com follows an older CommonMark

The dialect follows CommonMark 0.31.2 in two places where github.com
follows an older version:
- **Currency and other symbols count as punctuation** beside emphasis, as
  they have since CommonMark 0.31. So `*£*bravo` is text here and
  emphasis on github.com.
- **A numeric reference has at most 7 decimal or 6 hexadecimal digits.**
  github.com reads longer ones, so `&#12345678;` and `&#x0000041;` are
  characters there and text here.

The CommonMark suite pins the first and the decimal limit, in examples
354 and 28, and a dialect test pins the hexadecimal limit. The golden
corpus records github.com's side (section 6.3).

## 4. The tree

The parser turns a body into one tree. Renderers, editors and the link
index read that tree and nothing else. None of them re-parses lines with
its own regexes.

### 4.1 Positions

**Every node has a source range `[start, end)`.** Ranges count bytes in
the Rust API and UTF-16 code units in the JavaScript API, because
JavaScript strings, CodeMirror and Yjs all index by UTF-16 code units.
Ranges index the text as given: line endings, U+0000 and a leading byte
order mark stay in it (section 1).

**Invariants**, all checked by property tests:
- A child's range is inside its parent's.
- Siblings are in source order and don't overlap.
- Each leaf block stores its lines. For every line it covers, it records
  where the line starts, where the leaf's content starts on that line
  (past the container prefix and any indentation the leaf strips), and
  where the line ends. It also records the columns of a tab that a
  container marker split, which belong to the content but have no byte of
  their own. So an editor can hide or rewrite container prefixes line by
  line without re-deriving them.
- **A node's children are contiguous.** A leaf block's inline children
  cover its content from its first content byte to its last. An inline
  container's children are between its delimiters. For a link or image,
  they cover the text inside the brackets, and the destination and title
  follow inside the link's range.
- **A container prefix between two lines is inside one inline node**:
  the innermost node whose range crosses that line break. That node is a
  soft or hard break, a code span, a wikilink, or a link or image whose
  destination or title crosses the line.
- **Hidden bytes.** In a table cell, the `\` of each `\|` is hidden. The
  cell's inline content parses as if the `\` were absent, so `\|` is a
  literal `|` in text, code spans and wikilinks alike. The `\` renders
  nothing, and the map from rendered text to source (section 4.3) sends
  it to the `|` after it. Ranges still index the original bytes. In a
  cell's text, `\|` is an ordinary `escape` node.
- Rendered text maps back to source exactly. Each inline leaf states
  which source range produced which rendered characters (section 4.3).
  No consumer has to match rendered text against source.

### 4.2 Node kinds

**Block nodes:**

| Kind | Fields |
| --- | --- |
| `document` | |
| `blockquote` | |
| `list` | `ordered`, `start` (the first item's number; 0 for a bullet list), `marker` (`.` or `)`, or `-`, `+`, `*`), `tight` |
| `item` | `marker` range, `marker_column`, `content_column` (the column the item's content starts at, which is where a child must start to nest), `task` (none, open or done, with the range of its `[ ]`) |
| `paragraph` | lines |
| `heading` | `level`, `setext`, lines |
| `thematic_break` | |
| `code_block` | `fenced`, `info` (decoded), lines |
| `html_block` | lines (HTML mode only) |
| `table` | `align` per column |
| `table_head`, `table_row` | |
| `table_cell` | one line |
| `footnote_definition` | `label`, `number` (none when unreferenced) |
| `link_definition` | `label`, `destination`, `title`. It renders as one muted line in place (section 3.5). |

**Inline nodes:**

| Kind | Renders | Fields |
| --- | --- | --- |
| `text` | its source range, verbatim | |
| `escape` | the escaped character | range covers `\` and the character |
| `entity` | the decoded character or characters | range covers `&…;` |
| `soft_break` | a line break in the dialect, a space in the spec profile (section 3.6) | range covers the line ending, the next line's container prefix, and the whitespace stripped around the break |
| `hard_break` | a line break | range covers the two spaces or the backslash, plus everything `soft_break` covers |
| `code` | its content after CommonMark's stripping; line endings inside it render as spaces | `text`, the rendered content |
| `emphasis`, `strong`, `strikethrough` | their children | |
| `link` | its children | `destination` (decoded), `destination_range` (raw; in the definition for a reference link), `title`, `form` (inline, reference, autolink, extended autolink), `allowed` (section 3.2) |
| `image` | its description as alt text | `destination`, `destination_range`, `title`, `alone` (section 2.3) |
| `wikilink` | its alias, else its title | `title`, `target` range, `alias`, `alias` range (section 2.1) |
| `footnote_reference` | its number | `label`, `number`, `occurrence` (which reference to its definition this is) |
| `html_inline` | its literal text (HTML mode only) | |

### 4.3 Rendered text and source

A consumer that needs to map a point in the rendered text back to the
source walks the inline leaves in order:
- **`text`:** rendered character `k` comes from source byte or code unit
  `start + k`.
- **`escape`, `entity`, `soft_break`, `hard_break`, `footnote_reference`:**
  each is one unit. Any point inside it maps to its start, and any point
  after it maps to its end.
- **`code`:** its rendered characters map into its content in order. A
  line ending inside it renders as a space and maps to the line ending.
  Each run of bytes the rendering drops maps to the rendered character
  after it. Dropped bytes are a stripped space, a container prefix and a
  hidden `\`.
- **`wikilink`:** its rendered characters map into the alias range, or
  into the target range when there is no alias or the alias is blank.
  Each space that replaced a line break maps to the start of the run it
  replaced.

### 4.4 Queries the parser answers

These are part of the parser's API, so that no consumer re-derives them:
- **`wikilinks(tree)`:** every wikilink the renderer shows as a link, in
  source order, with its title and target range. This is the link
  index's only source.
- **`plain_text(node)`:** a node's rendered text without markup, for
  titles, search and alt text.
- **`node_at(offset)`:** the innermost node containing a source offset.

### 4.5 The flat encoding

Across a language boundary, for example Rust compiled to WebAssembly and
read from JavaScript, the tree travels as one flat array of 32-bit
records in pre-order: `kind`, `start`, `end`, `parent`, then the fields
of that kind. Strings (destinations, titles, info strings, labels, decoded
entities) go in one side table of UTF-8 bytes that records point into.
Positions in the array are already converted to UTF-16 code units.

The reader on the JavaScript side copies the array out of the module's
memory before its next call into the module, because a later call may
free the array or grow the memory. It then wraps the copy in a typed view
and builds no object per node unless a renderer requests one. A
JavaScript build of the same crate, such as binaryen's `wasm2js` makes,
has the same exports and memory, so one reader serves both builds.

## 5. Rendering

Renderers turn nodes into DOM or HTML. These rules apply to every
renderer:
- **Text is escaped.** The only markup in the output is what the
  renderer itself emits for a node.
- **A link without `allowed` renders its children and no anchor.**
- **Images resolve through the application's resolver** (section 2.3).
- **Footnotes, link reference definitions and soft breaks** render as
  sections 3.4, 3.5 and 3.6 say.
- **Depth doesn't cost any call stack.** Inline containers nest without limit:
  3,000 nested emphasis spans are valid input. The parser's walks use explicit
  stacks. A renderer that recurses stops at depth 100 and draws the rest of
  that subtree as its plain text.

The parser ships one reference HTML renderer with two profiles: the
dialect, and the spec profile (section 6.1). The spec tests compare
against it, and an application may use the dialect profile for export or
copy.

## 6. Validation

Each of these runs in the crate's ordinary test suite, apart from the
long fuzz run and the benchmarks, which run manually before a change to
the parser merges.

### 6.1 Spec suites

**The spec profile.** The suites run the parser and the reference
renderer in a profile that turns off the dialect's rules:
- the GFM extensions are off for the CommonMark suites and on for the GFM
  suites;
- HTML mode is on (section 3.1);
- wikilinks and empty tasks are off (sections 2.1 and 2.2);
- there is no destination filter (section 3.2), and images render as
  `<img>`;
- footnotes render as github.com renders them: collected at the end, with
  unreferenced definitions dropped (section 3.4);
- a soft break renders as a newline, not a line break (section 3.6);
- for the GFM suites only, GFM's tag filter is on: the `<` of `<title>`,
  `<textarea>`, `<style>`, `<xmp>`, `<iframe>`, `<noembed>`,
  `<noframes>`, `<script>` and `<plaintext>` renders as `&lt;`.

Every rule the profile turns off has its own fixtures (section 6.2).

**The suites:**
- **CommonMark 0.31.2, all 652 examples** from `spec.json`, with the HTML
  compared as text. None is skipped.
- **The GFM spec's extension examples** (0.29-gfm: tables, task lists,
  strikethrough, extended autolinks and disallowed raw HTML) and **every
  example in cmark-gfm's `test/extensions.txt`**, compared the same way, both
  from one pinned cmark-gfm commit. cmark-gfm itself disables the spec's two
  task list examples, whose checkbox markup predates its own. They run with
  their checkboxes rewritten to the markup `extensions.txt` checks. Where
  github.com contradicts an expected output, the golden corpus records
  github.com's output with the reason, and the suite's case points to it.
- **The production mode suite:** the CommonMark examples with HTML mode
  off and the rest of the spec profile on. The expected output comes from
  markdown-it (a pinned version, its `commonmark` preset, with `html:
  false` and `xhtmlOut: true`), an independent implementation of the same
  mode. It's generated once and committed. With HTML on, markdown-it's
  output only differs from the spec's in writing an empty quote on one
  line, so this suite compares the text after rewriting that one
  shape. It pins exactly what production mode (section 3.1) changes.

The vendored test files keep their licenses: the CommonMark spec text and
the GFM spec are CC-BY-SA 4.0, and the commonmark-spec test scripts are
BSD-2.

### 6.2 Fixtures for the dialect's rules

- **One JSON fixture of wikilink cases**, with input, expected titles,
  and expected target and alias ranges. The application's link index
  tests run the same file. It has a case for every wikilink rule
  (section 2.1), including each precedence case.
- **Fixtures in the same form** cover empty tasks, images alone on their
  line, the destination filter, hidden bytes in table cells, footnotes in
  place, link reference definitions and line breaks, including the one
  after an image alone on its line, which draws nothing.

### 6.3 The github.com golden corpus

A corpus of inputs whose expected output is what github.com showed for
them. Each input is a `.md` file in the repository. Recording fetches
each file's HTML as github.com renders a file, with
`gh api -H 'Accept: application/vnd.github.html'
repos/<owner>/<repo>/contents/<path>?ref=<commit>`, and commits the
output with the date and the commit. It doesn't use the `/markdown` API,
because that API's `markdown` mode leaves task lists as text, and its
`gfm` mode renders a comment, where a newline is a line break.

**Layout.** The inputs are the files in `markdown/tests/data/golden/`.
`markdown/scripts/record_golden.py` records github.com's HTML for each
input, unchanged, in `markdown/tests/data/golden.json`, beside the input
as rendered. Each case there says what it pins.
- **A case** must match the crate's GFM rendering, after normalizing
  both.
- **A case that the crate can't draw as github.com does** gives the
  reason in `differs` instead. It must not match, so the case fails once
  the crate draws it as github.com does.
- **A case of one of the dialect's rules** also records the dialect's
  output in `dialect`, which the dialect rendering must equal.
- **An input that changed after its recording** fails until it's recorded
  again.

**The normalizer**, with its own tests, removes what github.com adds
around the rendering:
- the wrappers around the file, headings, tables and highlighted code,
  and heading anchors;
- `user-content-` prefixes, and the hash at the end of footnote ids;
- `rel`, `dir`, `class`, `aria-` and the other presentation attributes;
- syntax highlighting, and the newlines at the end of a code block, which
  github.com drops when it highlights one;
- the links and proxy addresses around images.

On both sides it also drops what github.com drops after rendering:
comments, a strong whose parent is a strong, and the anchor of a link
whose scheme isn't http, https, mailto or xmpp. It writes entities, void
tags, attribute order, brackets in addresses and line ends at block edges
one way.

**How the cases were chosen.** Every example of the spec suites
(section 6.1) went through the `/markdown` API once, unrecorded. Outside
raw HTML, which github.com sanitizes, and task lists, which that API
leaves as text, only the two examples where github.com follows an older
CommonMark (section 3.7) drew differently. Probe cases pin the places
where github.com's extended autolinks and label limit differ from
cmark-gfm's source, as the baseline (section 1) states them.

The corpus covers every point where the sources of the baseline
(section 1) disagree, every deviation from github.com in section 3 (as
the expected github.com output, beside the dialect's expected output),
and real-world shapes: outlines, pasted how-tos with fenced code in list
items, quotes with lists, and tables with links. Re-recording the corpus
is a deliberate act. A changed github.com output requires investigation,
not a test update.

### 6.4 Pathological inputs

Parse time is linear in input size. Each of cmark's pathological cases
runs at 10 KB and 100 KB, and the 100 KB time must stay within 15 times
the 10 KB time:
- nested brackets;
- nested emphasis and unclosed emphasis openers;
- backtick runs;
- deeply nested quotes and lists, which also test the depth limit
  (section 1);
- link reference floods;
- unclosed HTML comments;
- many unclosed `[[`;
- deep inline nesting, which tests the rule that depth doesn't cost any
  call stack (section 5);
- tables with many rows and many columns, and the extended autolink
  shapes cmark-gfm guards against.

Each case's input keeps one shape as it grows: a case whose nesting
deepens with its size measures depth, not linearity.

### 6.5 Differential fuzzing

A fuzz target feeds generated inputs, built from syntax fragments, to
this parser and to pulldown-cmark (a test-only dependency). Both run
CommonMark alone, because pulldown-cmark's GFM extensions differ from
cmark-gfm's. The target compares HTML normalized for what renderers may
write differently: whitespace between tags, `<br>` against `<br />`,
character references for `'` and `"`, and which URL characters are
percent-encoded.

Every divergence is either fixed or recorded as a case where
pulldown-cmark is wrong. A recorded case has a test that checks this
parser's output against commonmark.js or cmark, and the generator skips
that input shape. A bounded run of 3,000 inputs is part of the test
suite. It draws the same inputs every time, so a pulldown-cmark bug that
no recorded case covers yet can't fail it at random. A long run, set by
an environment variable, draws fresh inputs, and happens before a change
to the parser merges.

### 6.6 Property tests

- The position invariants (section 4.1) are true for every input the
  fuzzer generates.
- Parsing never panics, and no tree nests containers past the depth limit
  (section 1).
- The wikilinks the tree reports are exactly the `wikilink` nodes the
  renderer draws as links.

### 6.7 Speed

Benchmarks at 1 KB, 10 KB, 50 KB and 100 KB, built from realistic notes:
outlines, prose, tables, code, quotes. Budgets:
- **native, 50 KB:** under 0.5 ms on the development Mac;
- **in the browser, 50 KB:** under 2 ms on an iPhone;
- **in the browser, 5 KB:** under 0.3 ms on an iPhone, which is the
  per-keystroke case.

The browser figures include the boundary crossing and the UTF-16 conversion.
The ordinary test suite runs unoptimized, so it doesn't check times. The
pathological tests (section 6.4) keep the parse linear there, and the
benchmarks check the budgets.

## 7. Porting

Another application adopts this dialect by copying, unchanged:
- this file;
- the parser crate;
- its JavaScript binding;
- the test files.

The application then writes its own adapters, which are:
- its renderers, with its image resolver;
- what its editor makes of the tree (cursor stops, folds, line
  operations);
- its link index.

Adapters depend on the tree. The parser depends on nothing in the
application.
