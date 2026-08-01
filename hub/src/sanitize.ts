// One strip class, one place. Every string the hub accepts off the wire and later
// RENDERS — a session's human name on the graph, a transcript turn in the drawer, a tool
// target in a hover card — passes through here first.
//
// The class is wider than "control characters" for a reason an audit demonstrated: bidi
// and format characters are invisible and reorder what follows them, so a human name
// ending `safe.ts<U+202E>gnp.exe` renders as `safe.tsexe.png` in the drawer header, the
// graph label, the activity feed and the view-tier notifications panel. The last of those
// is the projector, so the spoof reaches a room from a body field. Zero-width characters
// do the complementary job: two sessions whose names differ only by a U+200B look
// identical to every reader.
//
// The hub is the authoritative boundary. The CLI caps and cleans first and the board
// escapes on the way out; neither is a reason for the hub to store a string it would not
// show, because the hub's copy is what reaches the WAL, the snapshot, the hook responses
// and every consumer written after this one.
//
//  U+0000-U+001F, U+007F  C0 controls and DEL (ANSI escapes, NUL)
//  U+061C                 Arabic letter mark
//  U+200B-U+200F          zero-width space / non-joiner / joiner, LRM, RLM
//  U+202A-U+202E          bidi embedding and OVERRIDE
//  U+2066-U+2069          bidi isolates
//  U+FEFF                 zero-width no-break space (BOM)

/** The invisible half of the class: format and bidi characters, at every entry point. */
const FORMAT = '\\u061c\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufeff'

/** Everything above except the three whitespace controls that carry meaning in prose. */
const TEXT_STRIP = new RegExp(`[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f${FORMAT}]`, 'g')

/** The same, plus tab, newline and carriage return: a label is one line by definition. */
const LABEL_STRIP = new RegExp(`[\\u0000-\\u001f\\u007f${FORMAT}]`, 'g')

/**
 * Multi-line prose — a transcript turn, a tool_result excerpt. Tabs and newlines survive:
 * they are what the text looked like, and the board renders it in a block that shows them.
 */
export function cleanText(value: string): string {
  return value.replace(TEXT_STRIP, '')
}

/**
 * A single-line label — a human name, a machine, a branch, a tool name or target. These
 * are rendered inline beside other text, so a newline in one fakes a second line of
 * hub-authored output as surely as an override fakes a filename.
 */
export function cleanLabel(value: string): string {
  return value.replace(LABEL_STRIP, '')
}
