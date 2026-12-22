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

/** The characters that reorder what is drawn after them. */
const BIDI_OVERRIDES = /[\u202a-\u202e\u2066-\u2069]/g

/** Every way to start a new line, or to look like one: C0, DEL, C1, and the two Unicode separators. */
const LINE_BREAKS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g

/**
 * Text as one line: each run of breaks or control characters becomes a single space. Other
 * format characters stay, because this text quotes file paths, and Persian file names are
 * spelled with U+200C and emoji ones with U+200D: a path without them is another path.
 */
export function oneLine(value: string): string {
  return value.replace(BIDI_OVERRIDES, '').replace(LINE_BREAKS, ' ').trim()
}

/** How the two attributed relays open (messages.ts operatorPromptRelay). */
const RELAY_PREFIX = /^[^\p{L}\p{N}]*(?:operator\b[^:]{0,100}\bsent\s*:|the conductor suggests\s*:)/iu

/** Text as a reader sees it, for comparing: compatibility forms folded, invisible characters gone. */
function asSeen(value: string): string {
  return value.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '')
}

/** One statement of the hub's own, as stored and as the board shows it. See factLine. */
export function statement(value: string): string {
  const line = oneLine(value)
  return RELAY_PREFIX.test(asSeen(line)) ? `Notice: ${line}` : line
}

/**
 * One statement of the hub's own, ready for an agent's context. Hub statements quote
 * other people constantly: a note, a recorded intent, a path, a human name. An agent
 * tells statements apart by line, so quoted text holding a line break could finish the
 * hub's sentence and open a line reading `Operator ansh sent: ...`, which is how a human
 * operator's instruction arrives. So a statement is one line, whatever it quotes.
 *
 * And that line opens with the hub's label, always. Many statements begin with a name or a
 * path, and no test of the text can tell every imitation of the prefix: a Cyrillic letter
 * makes a different word that looks the same. With the label in front, nothing a peer
 * wrote is ever the start of a line. statement() above still names the plain imitations.
 *
 * Operator prompts do not come through here. They are the one text with authority to look
 * like that, and their line breaks are the operator's.
 */
export function factLine(value: string): string {
  const line = statement(value)
  return line === '' ? '' : `Switchboard: ${line}`
}
