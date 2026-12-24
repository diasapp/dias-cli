import type { Runtime, Style } from "../core/types.ts";

/** The success glyph: a four-point star, the compass at one character. */
export const STAR = "✦";

const ESC = "\u001b[";
const RESET = `${ESC}0m`;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
// C0 and C1 controls, plus the bidi overrides that can reorder a line.
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

export type ColorDepth = 0 | 4 | 8 | 24;

/**
 * How many colours the stream takes. Node's own answer misses terminals that
 * announce truecolor through COLORTERM (it reports 256 for Apple Terminal
 * before reading it), so COLORTERM is checked first.
 */
export function colorDepth(
  rt: Pick<Runtime, "env">,
  stream: { isTTY?: boolean; getColorDepth?: (env?: object) => number },
  noColorFlag = false,
): ColorDepth {
  const env = rt.env;
  if (noColorFlag) return 0;
  if (env.NO_COLOR) return 0;
  const force = env.FORCE_COLOR;
  const forced = force !== undefined && force !== "" && force !== "0" && force !== "false";
  if (force === "0" || force === "false") return 0;
  if (!forced && (!stream.isTTY || env.TERM === "dumb")) return 0;
  if (force === "3") return 24;
  if (force === "2") return 8;
  const colorterm = env.COLORTERM?.toLowerCase();
  if (colorterm === "truecolor" || colorterm === "24bit") return 24;
  const bits = stream.isTTY && typeof stream.getColorDepth === "function" ? stream.getColorDepth(env) : 4;
  if (bits >= 24) return 24;
  if (bits >= 8) return 8;
  return 4;
}

function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function graphemeWidth(grapheme: string): number {
  const cp = grapheme.codePointAt(0) ?? 0;
  if (cp === 0) return 0;
  // A lone combining mark or zero-width character.
  if ((cp >= 0x300 && cp <= 0x36f) || cp === 0x200b || cp === 0x200d || cp === 0xfeff) return 0;
  // An emoji presentation sequence is drawn wide.
  if (grapheme.includes("\ufe0f")) return 2;
  return isWide(cp) ? 2 : 1;
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

export function displayWidth(text: string): number {
  let width = 0;
  for (const { segment } of segmenter.segment(stripAnsi(text))) width += graphemeWidth(segment);
  return width;
}

/**
 * The terminal rows `text` takes at `columns`. A wide character that doesn't fit
 * the end of a row moves whole to the next one, so this can be more than the
 * width divided by the columns.
 */
export function wrappedRows(text: string, columns: number): number {
  const wide = Math.max(1, columns);
  let rows = 1;
  let column = 0;
  for (const { segment } of segmenter.segment(stripAnsi(text))) {
    const width = graphemeWidth(segment);
    if (column + width > wide && column > 0) {
      rows += 1;
      column = 0;
    }
    column += width;
  }
  return rows;
}

export function cleanText(text: string): string {
  return stripAnsi(text).replace(CONTROLS, " ").replace(/\s+/g, " ").trim();
}

/** Cuts plain or styled text to `columns`. Styling on a cut string is closed with a reset. */
export function truncateText(text: string, columns: number): string {
  if (columns <= 0) return "";
  if (displayWidth(text) <= columns) return text;
  const styled = text !== stripAnsi(text);
  let out = "";
  let width = 0;
  let index = 0;
  const limit = columns - 1;
  while (index < text.length) {
    ANSI.lastIndex = index;
    const match = ANSI.exec(text);
    const plainEnd = match ? match.index : text.length;
    for (const { segment } of segmenter.segment(text.slice(index, plainEnd))) {
      const w = graphemeWidth(segment);
      if (width + w > limit) return `${out}…${styled ? RESET : ""}`;
      out += segment;
      width += w;
    }
    if (!match) break;
    out += match[0];
    index = match.index + match[0].length;
  }
  return out;
}

export function createStyle(depth: ColorDepth): Style {
  const wrap = (open: string) => (text: string) => (depth === 0 || text === "" ? text : `${ESC}${open}m${text}${RESET}`);
  // 16-colour terminals have no orange: bold default text beats a red that reads as an error.
  const accent = wrap(depth === 24 ? "38;2;255;79;0" : depth === 8 ? "38;5;202" : "1");
  const bold = wrap("1");
  // A fixed mid grey holds 4.5:1 on white and on black; faint (SGR 2) is dropped by some terminals.
  const dim = wrap(depth >= 8 ? "38;5;243" : "2");
  const padEnd = (text: string, columns: number) => text + " ".repeat(Math.max(0, columns - displayWidth(text)));

  return {
    depth,
    accent,
    bold,
    dim,
    // Orange is kept for what is selected or in focus, so the star is plain.
    ok: (text) => `${STAR} ${text}`,
    clean: cleanText,
    width: displayWidth,
    truncate: truncateText,
    padEnd,
    table(rows) {
      const widths: number[] = [];
      for (const row of rows)
        row.forEach((cell, i) => {
          widths[i] = Math.max(widths[i] ?? 0, displayWidth(cell));
        });
      return rows.map((row) =>
        row
          .map((cell, i) => (i === row.length - 1 ? cell : padEnd(cell, widths[i] ?? 0)))
          .join("  ")
          .trimEnd(),
      );
    },
  };
}
