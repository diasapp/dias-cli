// Draws a block of lines at the bottom of the terminal and redraws it in place.
// Nothing leaves the normal screen: what is committed stays in the scrollback.
//
// The terminal's own cursor is hidden and always rests on an empty line under
// the frame. A terminal that is resized rewraps what is on it, and keeps track
// of the cursor reliably only when everything drawn is above it, as with a shell
// prompt: with a long line under the cursor, xterm.js moves the cursor a row too
// far and the next redraw leaves a stray line behind. A prompt draws its own
// cursor with `withCursor`.
import { displayWidth, stripAnsi, truncateText, wrappedRows } from "../output/style.ts";
import type { Terminal } from "./term.ts";

export interface Frame {
  lines: string[];
  /** Long lines run on to the next row instead of being cut: a link has to stay whole. */
  wrap?: boolean;
}

const ESC = "\u001b[";
// Synchronized output: a terminal that knows it paints the frame in one go.
const SYNC_ON = `${ESC}?2026h`;
const SYNC_OFF = `${ESC}?2026l`;
const CURSOR_OFF = `${ESC}?25l`;
const CLEAR_DOWN = `${ESC}J`;
const INVERSE_ON = `${ESC}7m`;
const INVERSE_OFF = `${ESC}27m`;

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Plain `text` with a drawn cursor on the character that starts at column `col`,
 * or after the text when there is none there. `tint` styles the rest (a placeholder is dim).
 */
export function withCursor(text: string, col: number, tint: (part: string) => string = (part) => part): string {
  let before = "";
  let at = 0;
  for (const { segment, index } of segmenter.segment(text)) {
    if (at >= col) {
      const after = text.slice(index + segment.length);
      return tint(before) + INVERSE_ON + segment + INVERSE_OFF + tint(after);
    }
    before += segment;
    at += displayWidth(segment);
  }
  return `${tint(text)}${INVERSE_ON} ${INVERSE_OFF}`;
}

/** The terminal rows a line takes at this width. */
export function rowsOf(line: string, columns: number): number {
  return wrappedRows(line, columns);
}

export class Screen {
  private readonly term: Terminal;
  /** Empty columns kept on both sides of everything drawn. */
  private readonly margin: number;
  /** The lines on screen, as drawn. The cursor rests on the line under the last of them. */
  private drawn: string[] = [];
  /** What has been committed since `mark`, without its margin, for as long as all of it is still on screen. */
  private kept: string[] | null = null;
  private blank = false;

  constructor(term: Terminal, options: { margin?: number } = {}) {
    this.term = term;
    this.margin = options.margin ?? 0;
  }

  /** The columns a line has to itself, inside the margins. */
  columns(): number {
    return Math.max(10, this.term.columns() - 2 * this.margin);
  }

  /** A line as it is written: behind the left margin. An empty line stays empty. */
  private put(line: string): string {
    return line === "" ? "" : " ".repeat(this.margin) + line;
  }

  /** The escape sequence that takes the cursor to the frame's first column. */
  private toTop(): string {
    // Counted at the width of now: a terminal that got narrower has rewrapped what was drawn.
    const columns = this.term.columns();
    let row = 0;
    for (const line of this.drawn) row += rowsOf(line, columns);
    return (row > 0 ? `${ESC}${row}A` : "") + "\r";
  }

  private keptRows(): number {
    const columns = this.term.columns();
    let rows = 0;
    for (const line of this.kept ?? []) rows += rowsOf(this.put(line), columns);
    return rows;
  }

  /** The mark is lost once it and what follows it no longer fit the window: its top has scrolled away. */
  private fits(rowsBelow: number): boolean {
    if (this.kept && this.keptRows() + rowsBelow > this.term.rows()) this.kept = null;
    return this.kept !== null;
  }

  render(frame: Frame): void {
    const columns = this.term.columns();
    const inner = this.columns();
    const lines = frame.lines.map((line) => this.put(frame.wrap ? line : truncateText(line, inner)));
    const out = SYNC_ON + CURSOR_OFF + this.toTop() + CLEAR_DOWN + lines.map((line) => `${line}\r\n`).join("");
    this.drawn = lines;
    this.fits(lines.reduce((rows, line) => rows + rowsOf(line, columns), 1));
    this.term.write(out + SYNC_OFF);
  }

  /** Removes the frame. The cursor is left where the frame began. */
  clear(): void {
    if (this.drawn.length > 0) this.term.write(this.toTop() + CLEAR_DOWN);
    this.drawn = [];
  }

  /** Removes the frame and writes lines that stay. */
  commit(lines: string[]): void {
    this.clear();
    const rows = lines.flatMap((line) => line.split(/\r?\n/));
    if (rows.length === 0) return;
    this.term.write(CURSOR_OFF + rows.map((row) => `${this.put(row)}\r\n`).join(""));
    this.blank = stripAnsi(rows.at(-1) ?? "").trim() === "";
    this.kept?.push(...rows);
    this.fits(1);
  }

  /** The last committed line is an empty one. */
  get endsBlank(): boolean {
    return this.blank;
  }

  /** From here on, what is committed is remembered, so `rewrite` can change it while it is on screen. */
  mark(): void {
    this.kept = [];
  }

  /** How many lines have been committed since the mark. Null = no mark, or it has scrolled away. */
  get marked(): number | null {
    return this.kept ? this.kept.length : null;
  }

  /**
   * Replaces everything committed since the mark, and removes the frame.
   * False, with nothing changed, when the mark has scrolled away.
   */
  rewrite(edit: (lines: string[]) => string[]): boolean {
    if (!this.kept || !this.fits(1)) return false;
    const up = this.keptRows();
    const rows = edit([...this.kept]).flatMap((line) => line.split(/\r?\n/));
    const frame = this.drawn.length > 0 ? this.toTop() : "\r";
    this.term.write(
      SYNC_ON + frame + (up > 0 ? `${ESC}${up}A` : "") + CLEAR_DOWN + rows.map((row) => `${this.put(row)}\r\n`).join("") + SYNC_OFF,
    );
    this.drawn = [];
    this.kept = rows;
    this.blank = stripAnsi(rows.at(-1) ?? "").trim() === "";
    this.fits(1);
    return true;
  }
}
