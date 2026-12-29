# Ash Twin design language

This file states how Ash Twin looks, moves and speaks, and why.

Each rule has a number to cite it by. A rule says "should" when a good reason
can override it, and "never" when none can. The last section records the
decisions behind the rules.

## 1. What the app is for

Everyone writes on the same wall. Each person starts out only seeing their
own writing, and finds the writing of others by following links. Three facts
about that wall determine the design.

- A thought lasts a few seconds. The app has to be ready before it fades.
- A person only writes where they trust the page. One lost sentence ends that
  trust.
- The other people on the wall are present as what they wrote. The reward for
  looking around is a thread that someone else left.

Six commitments follow from those facts. Every rule below serves one of them.

1. **The writing is the interface.** The words people wrote are the largest
   and darkest thing on every screen. The app's controls are smaller and
   quieter than the writing they serve.
2. **Nothing waits.** Every key and every tap gets its result in the same
   frame. Motion never delays a result.
3. **The page keeps everything.** There is no save button and no mark for
   pending work. The app only speaks about its own state when the service is
   away.
4. **People arrive as writing.** A person is a hue and their words. The app
   has no avatars, no profile pages and no feed.
5. **The page is still.** Nothing moves, glows or counts unless a machine or
   a person is at work right now. A quiet mark may say that someone wrote
   something new. Nothing calls for attention.
6. **The reference stays out of sight.** The Nomai frame guides our choices.
   A user should never need to know it.

### What brings a person back

"Engaging" has one meaning here. A person comes back because the page was
ready, because their words look good on it, and because they found someone
else's thread. A badge that prompts them to come back is the opposite of that.

- **R1.** The app never shows an unread count, a streak or a prompt to
  return. A quiet mark may show that a note has new writing by someone else.
  The mark has no number and no motion, and it's in that author's hue.
- **R2.** Delight goes into three places: the speed of capture, the look of the
  words that people write, and the marks of other hands. Those marks are the
  crest, the author hues, and a link that resolves to someone else's page.
- **R3.** An empty screen should say what to write next, in one sentence, in
  the app's voice. It shouldn't show an illustration.

## 2. Two materials

The light theme is paper. The dark theme is the wall: stone, with writing
that glows faintly. Both themes follow every rule in this file. They only
differ in material.

- **R4.** Surfaces are opaque. Never use `backdrop-filter`, a translucent
  pane or a glossy gradient.
- **R5.** Depth is one sheet over another: a hairline edge and a shallow
  shadow in `--sheet-shadow`. R29 lists the four levels.
- **R6.** Paper folds, so a fold suits it. A tag has a folded corner. The
  gutter shows tabs. Prefer a fold or a tab to a borrowed digital control.
- **R7.** On the wall the ground is cool stone, and writing is the only
  light. The crest, a name and a link to another author's page glow in that
  author's hue. Body text and controls don't glow.
- **R8.** Colors come from the `light-dark()` tokens in `tokens.css`. Never
  write a `prefers-color-scheme` block for a color. Never write a hex value
  that a token covers.

## 3. Color is a register

A color states who or what is speaking. The test for a colored pixel is:
which register is this, and is it true here?

| Register | Tokens | Means | Limit |
|---|---|---|---|
| Paper and ink | `--ground --surface --ink --muted --hairline` | the page and what is written on it | most of every screen |
| Sage | `--sage` | yes: your own links, capture, a thing that resolved | one sage fill per surface |
| Brass | `--brass --brass-fill` | unfinished, or the way out: a draft, a dangling link, a live filter | never a reward |
| Electric | `--electric` | a machine at work right now, focus, and the part a problem report points at | nothing else |
| Author | `--author-rest --author-full --author-wash` | one person: their links, name, crest, caret and hand | never a state |
| Bad | `--bad` | destruction or failure | delete controls and failure notices only |

- **R9.** Electric marks a machine at work: an agent's presence, caret and
  run bar, a hint chip, and the mode chip while vim keys are on. It also
  marks focus (R44), and it outlines the part of the page that a problem
  report points at. If no machine is running and no report is open, focus is
  the only blue on the screen.
- **R10.** If it isn't a yes, it isn't sage. A neutral or destructive
  action isn't sage.
- **R11.** If it isn't unfinished and isn't a way out, it isn't brass.
- **R12.** An author's hue belongs to one person and means nothing else.
  It's low in saturation at rest. It's full on hover, while that person's
  hand shows, and for their live caret. Chrome should never use a hue from
  the author range.
- **R13.** A surface has at most one filled control. The fill is ink. The
  one exception is capture, which is sage.
- **R14.** `--muted` is the faintest color that text may use. Never lower
  the opacity of text to make it fainter. Text has a contrast of at least
  4.5 to 1 against its ground. A control's glyph and a focus mark have at
  least 3 to 1.
- **R15.** A color never states something alone. A second sign states it
  too: a word, a glyph or a position.

## 4. Type

### Three voices

A typeface states who is speaking, before the reader reads a word.

| Voice | Face | Speaks for | Examples |
|---|---|---|---|
| A person | the reader's serif (`--serif`) | words that a person wrote | note bodies, note titles, a person's name |
| The app | the interface font (`--sans`), IBM Plex Sans unless the reader picks another | the app's sentences | help, settings descriptions, empty screens, notices, sign-in |
| The machine | IBM Plex Mono (`--mono`) | readings and levers | times, counts, tags, queries, key names, buttons, menu items, rail labels |

- **R16.** A note's title is in the title font (`--serif-t`) where it's the
  title of the page: the pane header, the phone's read view, a gutter tab.
  Headings are in the heading font (`--serif-h`). Each is the reader's serif
  until the reader picks another. In a list row and a backlink, the reader
  chooses the face with the `List font` setting. The palette and the `[[`
  popup complete what the user is typing, so their rows are in sans.
- **R17.** A person's name is in serif italic with their wash behind it
  (`Who.svelte`). Nothing else is italic unless its writer typed it so.
- **R18.** A control's label is in mono. The app's sentences are in sans. If
  a string is a full sentence, it's in sans.

### Scale

- **R19.** Every sized rule multiplies by exactly one dial: `--note-scale`
  for note prose, `--heading-scale` for its headings, `--title-scale` for a
  note's title, `--list-scale` for a row of a note list and a backlink,
  `--ui-scale` for chrome type, `--box-scale` for boxes.
  `scripts/check-type-dials.mjs` enforces it.
- **R20.** A text field on the phone is at least 16px, so iOS doesn't zoom
  the page on focus.
- **R21.** Hover never changes a weight or a size, because the row would
  move.

### Measure

- **R22.** Prose should run 45 to 75 characters a line (`--measure`).
- **R23.** Justified text is the default. A phone line is about 32
  characters, so the phone's default adds hyphens, which closes most of the
  gaps between words.
- **R24.** A number that changes in place or aligns in a column uses
  tabular figures.

## 5. Space, shape and depth

- **R25.** Space comes from the `--space-*` scale, which has a 4px base and
  multiplies by `--box-scale`. Related things are close. Unrelated things
  are far apart. A divider line is the second choice after space.
- **R26.** A line is 1px of `--hairline`. A thicker line means focus.
- **R27.** Corners have four values. 0 for anything attached to an edge: a
  pane, a bar, a rail, a row. 3px (`--radius-sm`) for a slip, a button and a
  field. 6px (`--radius-md`) for a card that floats (a menu, the palette, a
  popup) and for the top of a folder in the gutter. 12px (`--radius-lg`) for
  the top of a phone sheet. A box inside a rounded box takes the outer radius
  minus the padding between them.
- **R28.** A circle is a person's dot or a knob that slides. Nothing else is
  round.
- **R29.** Depth has four levels. Flat: a hairline and no shadow, for panes,
  bars and rows. Slip: a tag, a gutter tab. Card: a menu, the palette, a
  popup. Sheet: the settings sheet and a phone sheet. Every shadow is drawn
  in `--sheet-shadow`. A closed sheet casts no shadow.
- **R30.** A card shouldn't contain a card. A list is rows with space or a
  hairline between them, and not a stack of boxes.
- **R31.** A touch target is at least 44px (`--tap-target`). A pointer
  target should be at least 24px. The drawn mark may be smaller than the
  target.
- **R32.** An icon is an outline in `currentColor`. A fill means "on".

## 6. Motion

- **R33.** A result never waits for motion. The state changes at once, and
  any motion follows the change.
- **R34.** An action from the keyboard shouldn't animate. The one exception
  is travel between panes, which takes 180ms because the motion shows where
  focus went.
- **R35.** A thing that follows a finger tracks it exactly, then settles
  with a spring from `$lib/motion`. Nothing else should use a spring.
- **R36.** Motion uses the `--duration-*` tokens and `--ease-out`. It
  shouldn't ease in, and it shouldn't use `transition: all`.
- **R37.** Motion should change `transform` and `opacity`. The pane's width
  tween is the one layout tween.
- **R38.** Nothing moves at rest. Two things may move without a user's
  action: a machine at work, in electric, and another person's live caret,
  in their hue.
- **R39.** Making a note may have one small rite: one pulse on the capture
  control, once.
- **R40.** A change of theme doesn't animate.
- **R41.** With reduced motion, a fade stays and a movement goes.
  `uiSpring()` and `base.css` apply this. New motion should use one of them.

## 7. State and feedback

- **R42.** The app doesn't show a mark for saving, syncing or pending work.
  It reports one condition: the service is away.
- **R43.** A message goes to the notice (`web/src/lib/app/notice.svelte.ts`):
  the modeline on the desktop, a chip at the foot of the page on the phone.
  A message shouldn't appear inside a menu, a card or a list, because it
  moves the rows that the user is about to press. A control keeps its size
  in every state.
- **R44.** Focus is electric. A focused pane has a 3px electric line on its
  left edge. A focused control should show an outline on `:focus-visible`.
- **R45.** A control should have a look for each state that it can reach:
  rest, hover, focus, pressed, disabled and failed. Hover changes a color or
  a ground. Disabled is `--muted` with no hover.
- **R46.** The selected row of a list has `--cursorbg` as its ground. A list
  has one selected row.
- **R47.** Prefer undo to a question. A confirm dialog is for an action that
  can't be undone.
- **R48.** State that more than one component needs is in the URL. The
  filter is `?f=`, so the rail can offer "clear" and a tag can link to it.

## 8. The parts

A new surface is built from these parts. A new kind of part requires a line
here first.

| Part | What it is | Rules |
|---|---|---|
| Pane | one note or one list, full height | square, flat, hairline edges, a bar of `--barh` at the top |
| Bar | title bar, modeline, the phone rail, the format bar | flat, attached to an edge, mono labels |
| Row | one line of a list | title in the face that the reader chose (R16), mono reading, no box |
| Slip | a tag | paper slip, mono, folded top right corner |
| Tab | a note in the gutter | serif title, `--ui-scale` |
| Card | menu, palette, popup, the meta card | `--radius-md`, opens from its trigger |
| Sheet | the settings sheet, a phone sheet | `--surface`, `--radius-lg` at the top on the phone |
| Button | `Btn.svelte` | mono, `--radius-sm`, hairline edge. `go` is the one primary. `danger` is `--bad`. |
| Field | a text input | no box at rest when it fills its surface, else a hairline |
| Name | a person (`Who.svelte`) | R17 |
| Dateline | when and who | mono, on clean paper, off the crest |
| Notice | the app's one place for messages | R43 |

- **R49.** The same thing should look the same on the desktop and on the
  phone. Backlinks, tags, names and datelines are one design. A surface
  shouldn't restyle what another surface already solved.
- **R50.** Capture is the one sage fill. On the phone it's the middle cell
  of the rail. When the user is already on the capture screen, the cell is
  plain paper.
- **R51.** A live filter is brass. The rail's home control offers "clear" in
  brass, as the way out of a subset.
- **R52.** A link to your own page is sage. A link to another author's page
  has an underline in that author's hue. A link with no page is brass and
  dotted. An external link is ink. Nothing else in a note is underlined.
- **R53.** The note menu opens from the title. Settings is one sheet. The
  format bar floats at the foot of the pane.
- **R54.** A control shows its state with a symbol and labels each choice
  with a word or two. A choice that needs a sentence needs a better control.

## 9. Words

- **R55.** The app speaks in short plain sentences and uses contractions.
  Each line is what a person would say aloud: "Click where the problem is",
  not "Click what is wrong". A thank-you may have an exclamation mark, and
  "please" may ask for a retry. The app doesn't use "oops" or a joke.
- **R56.** A control's name is a verb or a noun of one or two words. The
  same action has the same name on every surface.
- **R57.** An error says what happened and what the user can do, in one
  sentence. It shouldn't blame the user or show a code alone.
- **R58.** App text uses plain punctuation. An ellipsis is `…`. A
  placeholder is a word or two.
- **R59.** The app never mentions its reference. No string in the product
  says "Nomai" or calls the dark theme a wall.

## 10. The crest

Each note has faint, deterministic Nomai spiral writing behind its title
(`src/lib/nomai/`). It's a mark of identity. It's decorative and never
load-bearing. The crest shows nothing that the page doesn't also say, and a
paper fade keeps the title crisp over it.

**The writing is the note's record.** The author, the time the id was minted
and the title are spelled in base64, one glyph per character from a fixed
table of 33 glyphs. The crest is the record transcribed, and it decodes. The
glyphs run along a golden spiral, outward from a pole. Each sentence of the
body is a branch that forks off the record's fixed part (author and time) or
off an earlier branch and curls the other way. Threads never cross.

**The seed is the note's id.** It turns the spiral and salts the hand, and
it contains the mint time. The crest is fixed from the note's first instant:
the composer mints the id before the first character. A change to the
generator redraws every note's crest at once. That's a look changing, not
data moving, and it's only allowed because the crest is decorative.

**It draws in the author register.** The ink is the author's hue at the
paper's saturation and lightness, and sage for a note with no author. On
paper it's ink on the page. On the wall it glows (R7): the same strokes,
with a soft halo in the same hue. The glow is a property of the canvas and
costs nothing per keystroke.

**The pole is anchored to the left border,** 420px in, so a move between
panes of different widths doesn't move any writing. A band too narrow for
that keeps the pole 120px in from its right border. Nothing on the crest is
a percentage of the pane.

**Typing appends.** A glyph's place only depends on the glyphs before it,
and branches only fork from the fixed part. A title being typed extends the
thread and moves nothing already laid. A sentence only moves the sentences
after it. There is no reveal: an existing note shows its writing at rest, a
note being composed writes it as it's typed, and a capture screen with
nothing typed is bare paper.

**The fade is sized by the title, not by the pane.** The wash that keeps the
title legible is two boxes, and it ships with the crest. The plateau is
exactly as wide as the words, so every letter gets the same cover. The ramp
takes the rest and reaches nothing a third of the way from the last letter
to the right edge. Its curve is `1 - smoothstep`, which leaves the plateau
at zero slope and arrives at zero slope. A corner in the alpha profile shows
as a line across the band.

A hidden `sizer` snippet shapes the plateau. Pass `<Crest>` the same markup
and class as the visible title. Nothing measures anything. A title wider
than three quarters of the band clamps, and its tail is on the ramp with
less cover.

**Where the crest goes.** Behind a note's title, wherever that title is set
as a title: the phone's read view, the phone's composer and the desktop
pane's title bar. Not behind lists or chrome.

**The palette is the one query with a crest.** It creates the note that it
can't find, so its query is written as it's typed, as capture's title is.
Its seed is minted per open and is nobody's id. It draws at 0.7 intensity,
because nothing there is a note yet. A query box that can't create a note
doesn't get a crest.

- **R60.** Don't use the crest or a glow as the only sign of anything.
- **R61.** A title keystroke doesn't do any new work in the crest. Branch
  placement stays off the keystroke path (`scene.bench.ts` measures both).
- **R62.** The crest appears behind a title and the palette's query, and
  nowhere else.

## 11. Checks for a diff

Each of these is visible in a diff.

- Blue that isn't a running machine, focus or the outline of a problem
  report (R9).
- `backdrop-filter`, a translucent surface or a gradient used as gloss (R4).
- A second filled control on one surface, or a sage fill that isn't
  capture (R13).
- Sage on an action that isn't a yes, or brass as a reward (R10, R11).
- An author hue used for a state, or chrome in an author's hue (R12).
- Text with `opacity` under 1, or text fainter than `--muted` (R14).
- A hex value or a radius that a token covers (R8, R27).
- A `prefers-color-scheme` block that sets a color (R8).
- A sized rule with no dial, or with two (R19).
- A shadow in a color other than `--sheet-shadow`, or a closed sheet that
  casts one (R29).
- `transition: all` or an ease-in curve (R36).
- Motion at rest that is neither a machine nor a person (R38).
- A message inside a menu, a card or a list, or a control that changes
  size (R43).
- A mark for saving, syncing or pending work (R42).
- A count, a streak or a prompt to return (R1).
- A surface that restyles one of the parts (R49).
- A string that mentions the reference (R59).

## 12. Decisions

### Answered questions

| # | Question | Decision | Rules |
|---|---|---|---|
| D1 | The six commitments, and "engaging" without counts | Yes. A quiet mark for new writing is allowed. | the six commitments, R1 to R3 |
| D2 | Color of focus | Electric stays. Outlines on controls keep their present looks. | R9, R44 |
| D3 | Face of a title in a list row and a backlink | A setting. Each surface keeps its present default: sans on the desktop, serif on the phone. | R16 |
| D4 | The dark theme becomes the wall | Yes: cool stone, glowing writing. | R7, the crest |
| D5 | Default alignment on the phone | Justified with hyphens. | R23 |
| D6 | One scale each for type, corners, depth and motion | Corners only. Type sizes, shadows and durations keep their present values. The unused iOS tokens go. | R27 |
| D7 | A rule for letter case | None. | |
| D8 | Other attribution features | One decision per item, in the list after this table. | |

D8, one item each:

- The wall's glow: built with D4.
- The crest's branches per author: kept. They require each sentence's author
  in the scene, off the keystroke path.
- "New since your last visit": kept, as the quiet mark of R1.
- A colophon at the foot of the page: dropped. The meta card's `hands` row
  lists the hands.

### Other settled choices

- Two registers: paper and ink at rest, electric for live machinery.
- Authors are a register. Discovery is an underline in the author's hue,
  with no rite.
- Type is IBM Plex plus the reader's serif. Source Serif 4 is the default.
- The `[[` popup and the palette rows are sans.
- Justified text is the default alignment on the desktop.
- Panes are at least 560px wide. Travel between panes takes 180ms.
- The crest is Nomai spiral writing.
- The names of hands are in the meta card.
- Size dials multiply every sized rule (R19).
