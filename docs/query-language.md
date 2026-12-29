# The query language

This is the definition of the one query language that every ash-twin surface
accepts: the rail's pinned queries, the `/` bar, a query pane's header field,
smart-block fences, `GET /api/search` and the `search_notes` tool of `/mcp`.
A surface that takes a query takes this language and no other.

Canon is three files, and each only covers its own part:

| File | Contains | Authority |
|---|---|---|
| `docs/query-language.abnf` | the grammar (RFC 5234 and RFC 7405), machine-checkable | normative: what parses, and to what |
| this document | the semantics (classification, evaluation, ordering) as functions over the parse | normative: what a parse means |
| `docs/query-language.vectors.json` | pinned input and output cases that both implementations must pass | conformance: proof the two agree |

A behavior is canon when the grammar or a definition here requires it, and
a vector pins it.

## 1. Principles

- **P1. A query is a plain string.** Pinnable, typeable, writable in a
  fence, passable in a URL. The same sequence of scalar values means the
  same thing on every surface. Anything a string can't express (a lens's
  `limit`, a pane's cursor) is surface state, not language.
- **P2. Blank is everything.** The everything-query is the empty string,
  not `*` and not `all:`. Where blankness is illegible (a collapsed spine,
  an empty fence), the surface renders a word and the query stays blank.
- **P3. Classification is a total function of the string.** Every input
  falls in exactly one class of the classification table. Both
  implementations compute the same function, pinned by vectors. Structured
  classes evaluate deterministically, in recency order. The word index on
  the device evaluates the free-text class, in the free-text order.
- **P4. Mid-keystroke input is normal input.** No query is an error. What
  can't be parsed or is reserved evaluates to the empty result (a phrase
  with no closing quote finds nothing).
- **P5. Reserved space evaluates empty.** An extension may only add results
  to a reserved form. It must never reinterpret a form that has results, so
  a new operator can't change what an existing pinned query or a fence in
  old markdown means.
- **P6. Structured is never electric.** Instant, local, no running state.
  The free-text class is local too. It has no result only until the word
  index has its first base, and a surface shows that time as no rows, no
  count and no message, outside the electric register of
  `docs/design-language.md`.
- **P7. The language stays regular.** No recursion, no nesting, no
  parentheses: one left-to-right pass, no backtracking across tokens. The
  extensions in the reserved-space table all preserve this. Giving it up
  would need a decision of its own, never a side effect of a feature.

## 2. Input model

- An input is a finite sequence of Unicode scalar values, unbounded.
- `WS = { U+0009, U+000A, U+000D, U+0020 }`, these four only, as the
  grammar lists them. U+00A0, U+FEFF, U+2028 and the like are ordinary
  characters. So implementations must not use their platform's native
  trim: JS `trim()` and Rust `char::is_whitespace` both trim more than
  these four, and they disagree with each other about U+FEFF.
- `normalize(q)` strips leading and trailing `WS`. All classification is
  over `normalize(q)`; interior whitespace is significant.
- A *token* is a maximal run of non-`WS` characters. Operators are
  lowercase ASCII, so `Tag:` isn't an operator.
- `fold(s)` is the un-tailored Unicode default lowercase mapping of `s`,
  which JS `toLowerCase()` and Rust `str::to_lowercase()` both implement
  with no locale argument. Locale-tailored folding (Turkish dotless i and
  the like) must not be used. `fold` only applies where this document says
  "case-folded"; everything else is byte-exact.

## 3. Classification

`classify : Σ* → Class`, where
`Class = A | U | T(name) | AND(ts, s?) | TI(v) | TX(v) | CR(a,b) | UP(a,b) |
R | F(s)` (all, untagged, tag, tag-conjunction, title-contains,
text-contains, created-in, updated-in, reserved, free text). The `body`
production of the grammar defines it. The table below states the same
function as a case analysis over the leading tag run and the first token
after it, which also proves that the grammar's alternatives are disjoint
and total:

| Leading shape of `normalize(q)`, with `t` its first token | Class |
|---|---|
| *(empty input)* | `A` |
| `t = "tag:-"`, sole token | `U` |
| `t = "tag:" · name`, `name` a tag name (`[A-Za-z0-9_:-]+`, not starting with `-`), sole token | `T(name)` |
| `"title:" · v` or `"text:" · v`, `v` a bare token or a closed non-empty `"…"`, nothing after | `TI(v)` / `TX(v)` |
| `"created:" · w` or `"updated:" · w`, `w` a `time-val`, sole token | `CR(a,b)` / `UP(a,b)`; a single prefix `p` reads as the range (p, p) |
| a claimed operator (`tag:` `title:` `text:` `created:` `updated:`) with empty value, alone or as the first token | `R` (incomplete) |
| a leading run of `tag:`-terms (each `tag:`·name or `tag:-`, whole tokens separated by `WS` runs), then a tail whose first token is claimed-operator-shaped: a claimed operator with any value including none, or `-`·one | `R` (reserved for the conjunctions not yet claimed) |
| a leading run of `tag:`-terms: two or more, or one with a tail | `AND(tags, tail?)`; the tail is the verbatim remainder after the run's last separator, and is empty when the run is the whole input |
| a complete `title:`/`text:`/`created:`/`updated:` term (the shapes of the `TI`/`TX` and `CR`/`UP` rows), then anything | `R` (reserved for conjunction) |
| `"-"` · a claimed operator, then anything | `R` (reserved for negation) |
| `title:`/`text:` · `"` where the quote is empty (`""`) or never closes | `R` (quoting reserved) |
| any other `tag:` form (not a tag name, quotes, wildcards) | `R` (tag syntax reserved) |
| any other `created:`/`updated:` form (relative times, deeper precision, malformed shapes) | `R` (time syntax reserved) |
| anything else | `F`(normalized string) |

The rows are mutually exclusive and cover all inputs, because each row
either fixes the leading shape exactly or is the complement. So `classify`
is total and deterministic, computable in one pass, O(|q|), with no
backtracking. The web client's `$lib/notes/query.ts` implements this
table, less the `TI`, `TX`, `CR` and `UP` classes.

- A **tag name** is a string of ASCII letters, digits, `_`, `-` and `:`
  (`[A-Za-z0-9_:-]+`), never starting with `-`, matched byte-exactly.
  Writes enforce the same charset, so every addressable tag can be written
  and every writable tag can be addressed. The first `:` ends the operator
  and a later one is a name character: `tag:proj:alpha` means the tag
  `proj:alpha`, and `tag:proj` doesn't find it. The whole complement after
  `tag:` (emoji, `/` hierarchy separators, `*` wildcards, quotes, a leading
  dash) is one reserved production, so widening the charset or claiming
  syntax in it later is additive and never breaking. `tag:-` is syntax for
  untagged. No tag name starts with `-`, so no tag can collide with it, and
  `tag:-x` stays reserved.
- `AND` is claimed from the multi-term reserved space, for tag-leading
  forms only. Three consequences follow from the classification table.
  Tags lead or they're text: `piranesi tag:a` is `F`. The run is maximal,
  so a tag term never starts a tail. Only the tail's first token is tested
  for operator shape, so `tag:a foo title:x` is `AND` with the tail
  `foo title:x`. The operator stays byte-exact lowercase: `TAG:a` leads
  nothing.
- `title:` and `text:` values (*needles*) come quoted or bare:
  `title:read` and `title:"reading log"` are both `TI`. Needles can be
  quoted because, unlike tag names, they're prose and contain spaces. The
  needle is the verbatim content between the quotes, or the bare token,
  with no escape sequences. A bare needle may contain `"` anywhere but
  first (`title:a"b` is legal). A needle that starts with `"` or contains
  both WS and `"` can't be addressed.
- `created:` and `updated:` take a `time-val`: an RFC 3339 **prefix** at
  year, month, or day granularity (`created:2026`, `created:2026-07`,
  `created:2026-07-15`), or an inclusive **range** of two prefixes
  (`created:2026-01..2026-03`). A single prefix `p` is sugar for the range
  `(p, p)`, so one evaluation rule, `in`, covers both. The grammar checks
  shape, not the calendar: `created:2026-99` parses and evaluates empty.
  Relative forms (`7d`, `today`) are reserved because they would make a
  pinned query's results depend on the wall clock.
- Claiming an operator also reserves its whole neighborhood: `-title:x`,
  `title:"a" b`, `created:` and `created:7d` are all `R` as soon as their
  operators are claimed. The grammar's `claimed-op` set ranges over
  `r-incomplete` and `r-negated`, and each valued operator has a catch-all
  (`r-tagval`, `r-timeval`, `r-quoted`) for its malformed and future forms.

## 4. Evaluation: structured classes

The corpus is a finite set `N` of notes `n = (id, title, body, tags,
created_at, updated_at)` where both stamps are fixed-precision RFC 3339,
so byte order is time order (migration 0002), and `id` is a ULID.

The ordering key is `k(n) = (updated_at, id)`, compared bytewise
lexicographically. Results are sorted by `k` descending unless a fence's
`sort` modifier says otherwise. This is the server's order
(`core/src/notes.rs list`), the store's order (`store.match`), and the
tag-index spine's order. It's maintained once and shared by every
structured query.

```
eval : Class × ℘(N) → sequence of notes

eval(A)        = sort_k↓(N)
eval(U)        = sort_k↓({ n ∈ N | n.tags = ∅ })
eval(T(name))  = sort_k↓({ n ∈ N | name ∈ n.tags })            ; byte-equality
eval(AND(ts))  = sort_k↓({ n ∈ N | carries(n, ts) })
eval(AND(ts,s))= ⟨ n ∈ eval(F(s)) | carries(n, ts) ⟩            ; F's order, §5
eval(TI(v))    = sort_k↓({ n ∈ N | contains(fold(n.title), fold(v)) })
eval(TX(v))    = sort_k↓({ n ∈ N | contains(fold(n.body),  fold(v)) })
eval(CR(a,b))  = sort_k↓({ n ∈ N | in(n.created_at, a, b) })
eval(UP(a,b))  = sort_k↓({ n ∈ N | in(n.updated_at, a, b) })
eval(R)        = ⟨⟩                                             ; P5
eval(F(s))     = §5

carries(n, ts) ⇔ ∀t ∈ ts: (t = "-" ∧ n.tags = ∅) ∨ t ∈ n.tags
```

`contains(h, x)` is contiguous-substring over scalar sequences (and is
true when `x` is a prefix, suffix, or all of `h`).

`in(t, a, b)` is a bytewise string comparison with no date parsing:

```
in(t, a, b)  ⇔  t ≥ a  ∧  t[0 : |b|] ≤ b
```

That is, the range is inclusive at each end's granularity. For a
single prefix `p`, `(a, b) = (p, p)` and the rule reduces to
`startsWith(t, p)`, so one rule covers both shapes. If `a > b` the result
is empty. This is sound because `updated_at` and `created_at` are
fixed-precision RFC 3339 (migration 0002), so byte order is time order.

- `carries` is the membership test of one term, applied to every term of
  the run. `T(name)` and `U` are `AND` with a one-term run, and a
  contradiction (`tag:- tag:botc`) or a repeat follows from the set
  algebra with no case of its own.
- **The two forms of `AND`.** A run with no tail is structured:
  synchronous, local, instant, like every other structured class (P6). A
  run with a tail takes the free-text class's order. The word index
  evaluates `F(tail)` alone, and the run filters those hits against the
  current corpus, so tagging or untagging a note while results are shown
  takes effect. Free text returns every hit, so the filter never reads a
  capped list.
- Tag membership is byte-exact: `tag:BOTC` ≠ `tag:botc`. Title and text
  matching is case-folded contains: `title:SCRIPT` finds "Teensyville
  scripts". Tags are identifiers, and titles and bodies are prose. The
  palette matches titles the same way as `title:`.
- `count(q) = |eval(q)|` before any truncation. A rail chip, a pane header
  and a lens header show this number. A surface's `limit` truncates the
  rendering, never the count.
- These equations define meaning, not placement. Every structured class
  evaluates over the in-memory store, synchronously (P6). At corpus scales
  where bodies load lazily, `TX` evaluates in the SQLite index behind the
  same interface, with the same answer and the same order, pinned by the
  same vectors.

## 5. Evaluation: the free-text class

`eval(F(s))` is engine-defined. The engine is the word index on the
device (`web/src/lib/notes/word-index.ts`). It reads every note on the
device, so the result is the same online and offline. Canon only fixes
these points:

1. **Bare words:** unquoted words match notes containing all of them
   (title or body), in any order, best match first. A word is a run of
   letters, digits and private-use characters. It's compared lowercased
   and with its Latin accents removed, so `cafe` finds "café". In a body a
   word only matches whole words.
2. **`"quoted phrase"`:** matches its words in order. A bare term with
   punctuation inside, such as `foo-bar`, is a phrase too.
3. **Titles: the typed word, and the title rule.** The typed word is the
   last word of the last bare term. It also matches as a prefix of a title
   word (`piran` finds "Piranesi"), because a search field searches as you
   type. That word still matches whole in either column, so a body enters
   the results once its word is finished, and a half-typed word can't fill
   the list with rows the finished word drops. The title rule applies to
   every term, bare or quoted: a term matches a note whose title contains
   it, by `contains(fold(title), fold(term))`. `ard` finds "Garden". A
   phrase is tested without its quotes.
4. **Title-weighted rank:** a title hit outranks an equally relevant
   body-only hit (the implementation is bm25 with a title count weighted
   4 : 1; a term that only matches by the prefix or the title rule scores
   as one whole word in the title; exact scores stay engine-defined).
5. **Unparseable input evaluates empty** (P4), never an error. A phrase
   with no closing quote matches nothing. The engine drops a term with no
   word in it, and a query whose terms all drop matches nothing.
6. **Order:** three groups. First the notes whose title has the typed
   word at the start of a word. Next the notes whose title contains the
   typed word anywhere else. Then the rest. Inside a group the order is by
   relevance rank, and ties are broken by `k(n)` descending. A query with
   no bare term has just the last group. The groups come first because
   many titles can share a prefix or a substring, so it scores low, and
   one body with a rare word would outrank them.

Free text returns every hit, as every other class does.

Everything else is an ordinary word: `AND`, `OR`, `NOT` and `NEAR` have
no meaning of their own. Richer text operators, if added, belong in this
grammar. Column scoping is part of the language, as the structured
`title:` and `text:` classes with contains semantics.

Points 1 to 6 are pinned by `web/src/lib/notes/word-index.spec.ts` rather
than vectors. Exact scores are engine-defined, so `evaluation` vectors
(which require exact sequences) only cover structured classes.

**Before the first base.** The word index builds its first base in a
worker after the corpus loads. Until then free text has no result, which
isn't the same as no hits. A count has no number, and a surface doesn't
show rows, a count or a "No notes match." line (P6). If that build
fails, the surface shows `search unavailable` once.

## 6. The smart-block fence dialect

The body of a ` ```query ` fence contains a query and presentation
modifiers. Its grammar is `fence-body` in the ABNF. It's line-oriented:
split on LF and classify each line, and a modifier takes precedence over a
query. Semantics:

- A fence is **well-formed** iff it has at most one query-line and no
  modifier keyword twice (blank lines are insignificant). A well-formed
  fence renders as a smart block. Any other fence renders as a plain code
  block, which is its lexical form. There's no state in between, and a typo
  (`limi 3` beside a real query line makes two query-lines) shows as a
  code block instead of a guess.
- **Defaults:** with no query-line, the query is blank, the everything-lens
  (P2). With no `limit`, the limit is 50. With no `sort`, the sort is
  `updated desc`.
- `limit` is the render bound on every surface (desktop caps and footers,
  mobile fills its scroll area) and never affects `count`.
- **`sort` takes a key and an optional direction:** `sort title`,
  `sort updated asc`, `sort created asc` (the chronological-journal lens),
  `sort title desc`. The default direction depends on the key: `desc`
  (newest first) for `updated` and `created`, and `asc` (A to Z) for
  `title`. The sort key is the primary key. `updated` and `created`
  compare their stamp bytewise, and `title` compares `fold(title)`. Ties
  are always broken by `k(n)` descending, so every lens order is total and
  deterministic (ids are unique).
- Modifiers are fence-local: `limit 3` typed into a pane field is
  `F`-class text. Only the query string travels between surfaces (P1).
- **A fence whose query classifies `F` is a real lens.** It queries the
  same word index as a query pane, so the same string means the same thing
  on both surfaces. The default order of an `F` lens is the free-text
  order; an explicit `sort` overrides it. Before the first base it follows
  P6, with nothing electric at rest.

## 7. Reserved space, and the rules for claiming it

These forms are reserved, and all evaluate empty (P5):

| Shape | Reserved for |
|---|---|
| `tag:x title:"y"`, `title:a text:b`, `created:2026 tag:x`, `tag:a tag:b/c` (a term, then a claimed-operator-shaped token, less the tag-leading runs that `AND` claims) | conjunction beyond a tag run: intersect result sets, O(min set) |
| `-tag:x`, `-title:y`, `-created:2026` (`-` on any claimed op) | negation: subtract the term's set |
| `tag:` `title:` `created:` (empty value) | nothing; a mid-keystroke state |
| `title:"` `text:"abc` (unclosed quote) | nothing; a mid-keystroke state |
| `title:""` `text:""` (empty quoted value) | nothing |
| `tag:` + anything not a tag name (`tag:a/b`, `tag:proj/*`, `tag:"x"`, `tag:🍄`, `tag:-x`) | hierarchy (`/`), wildcards, quoting, widening the charset (non-ASCII letters), each an additive claim |
| `created:`/`updated:` + anything not a `time-val` (`created:7d`, `created:today`, `created:2026-07-15T10`) | relative times (which make results depend on the wall clock), deeper precision |
| escape sequences inside `"…"` | addressing needles that contain both WS and `"` (bare needles already allow interior `"`) |

Write-time rule: a tag must be a tag name. The addressable set and the
writable set are the same set. A write folds its input into the charset
instead of rejecting it: whitespace runs become `-`, every other
character outside the charset is dropped, and so is a leading `-` (the
`tagWrites` vectors). The tag inputs drop out-of-charset characters as
they're typed, and the server folds the same way on the writes it applies
itself (the REST create and update). A tag the note already has passes
verbatim, so a tag stored outside the charset keeps its spelling. It's
visible in the UI, and no query can address it until it's renamed.

These shapes are adjacent but not reserved, and classify as `F`:

- `status:draft` and every other `op-shaped` token (`^[a-z][a-z0-9_]*:`)
  outside the claimed set `{tag, title, text, created, updated}`. This is
  the operator namespace. Claiming one moves strings from `F` to a
  structured class and changes their results, so it's a breaking change
  and must be made knowingly. `status:` is a candidate.
- Free text mixed with structured terms (text ∧ tag: the word index's hit
  set ∩ posting set). `AND` claims it for tag-leading runs. After any
  other term it stays `F`.

Every extension must obey these rules: the query stays one plain string
(P1); `classify` stays total over the string alone (P3); a new operator
evaluates on the device with no running state, or it doesn't ship (P6);
reserved forms only gain results (P5); the language stays regular (P7).

## 8. Errors

There are none. `classify` is total; `eval` is total; the worst outcome any
input can produce is the empty sequence (P4). The word index rejects no
string: a phrase with no closing quote and a query with no word in it
match nothing. A word index with no base isn't an error of any input, and
the free-text section says what a surface shows for it.

## 9. Surfaces

| Surface | Takes | Adds (surface state, not language) |
|---|---|---|
| rail pin | query string | label, count chip |
| `/` bar | query string | materializes a query pane |
| query pane field | query string, editable in place | cursor, `⏎`-opens-note |
| palette (⌘K) | a `TI` needle, unlabeled; its matching is `eval(TI)` | create-on-miss |
| smart-block fence | `fence-body` | `limit` (render bound), `sort` |
| `GET /api/search?q=` | `F`-class strings, and an `AND` tail alone (its run never travels, because the client intersects) | none |
| `GET /api/notes?tag=&limit=` (planned) | one tag name, pre-classified | covering-index read for clients that don't keep the corpus |
| `search_notes` (planned) | query string | tool-shaped result envelope |

## 10. Where the code deviates from canon

- **`title:` and `text:` evaluate as words.** The web client classifies a
  complete `title:x` as free text (`query.ts`). The word index reads a
  bare term with punctuation inside as a phrase, so `title:script` finds
  the notes with the words "title script" in that order, and not the notes
  whose title contains "script". Structured evaluation defines these
  operators, but no surface evaluates `TI` or `TX` that way.
- **A title hit's snippet has no query word.** A snippet is the body
  around the first whole word that is one of the query's words. A note
  that matched in its title only shows the start of its body. The title
  weight and the three order groups of free text put those hits at the
  top, so the first rows of a result are the ones whose snippet doesn't
  show the query.
- **The palette implements `TI` itself.** `Palette.svelte` implements
  case-folded title-contains as its own inline filter. Canon defines that
  as `eval(TI)`, and the palette should call the one implementation.

## 11. Conformance

Both implementations, vitest in `web/` and the Rust tests in `core/`, read
`docs/query-language.vectors.json` as data rather than copying its cases:

- `classification`: an input and its class, with the parsed tag name,
  needle, time range (as `from` and `to`), or an `AND`'s `tags` and
  `tail`. The cases cover every row of the classification table, the WS
  boundary cases, the tag charset boundary, the run-and-tail boundary, and
  the quoting and time-shape edges. A tail makes the vector free-class, and
  the free-text section says what its rows are.
- `evaluation` and `counts`: structured queries over the fixture corpus,
  with their exact id sequences (pinning `k`, the tiebreak, byte-exact
  tags, case-folded contains, bytewise time ranges) and counts.
- `fence`: fence bodies, with well-formedness, the resolved query, and the
  resolved modifiers as `{limit, sort: {key, dir}}` (pinning defaults,
  direction defaults, and both failure modes of a fence).
- `tagWrites`: raw tag text and the tag a write stores for it. The web
  client's `normalizeTag` and core's `tags::normalize` both read it.

`web/src/lib/notes/word-index.spec.ts` pins the free-text class instead:
the cases of the server's search tests, the title rule, and random edits
checked against a plain scan of the same rules. Exact scores are
engine-defined, so vectors would pin too much.

The tag-index property test (the index checked against a naive
filter-and-sort oracle over random operation sequences) covers what
enumerated vectors can't: that maintained index state keeps returning
exactly what `eval` defines.
