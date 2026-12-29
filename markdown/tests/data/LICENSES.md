# Test data licenses

- `commonmark-0.31.2.json` is the example set of the CommonMark Spec
  0.31.2 (https://spec.commonmark.org/0.31.2/spec.json), by John MacFarlane,
  licensed CC-BY-SA 4.0 (https://creativecommons.org/licenses/by-sa/4.0/).
  It is unmodified.
- `gfm-0.29-extensions.json` holds the extension examples (the ones tagged
  `table`, `disabled`, `strikethrough`, `autolink` and `tagfilter`) of the
  GitHub Flavored Markdown Spec 0.29-gfm, `test/spec.txt` in cmark-gfm at
  commit 27d942c8b0a62d192f616e5bf3578f4b6a89e180
  (https://github.com/github/cmark-gfm), licensed CC-BY-SA 4.0. The examples
  are converted to the `spec.json` shape, with `→` turned back into tabs.
- `cmark-gfm-extensions.json` is every example of `test/extensions.txt` in
  cmark-gfm at the same commit, converted the same way. cmark-gfm is
  copyright (c) 2014 John MacFarlane and licensed under the BSD 2-Clause
  license; `cmark-gfm-COPYING` is its `COPYING`.
- `commonmark-0.31.2-html-off.json` holds the CommonMark examples' input with
  the HTML that markdown-it 15.0.3 (MIT, https://github.com/markdown-it/markdown-it)
  renders for it with `html: false` and `xhtmlOut: true`.
- `wikilinks.json` and `dialect.json` were written for this repository.
