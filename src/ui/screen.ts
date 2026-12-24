// Draws a block of lines at the bottom of the terminal and redraws it in place.
// Nothing leaves the normal screen: what is committed stays in the scrollback.
import { stripAnsi, truncateText, wrappedRows } from "../output/style.ts";
import type { Terminal } from "./term.ts";

export interface Frame {
  lines: string[];
  /** Where the text cursor sits, counted from the frame's first line. Absent = hidden. */
  cursor?: { row: number; col: number };
  /** Long lines run on to the next row instead of being cut: a link has to stay whole. */
  wrap?: boolean;
}

const ESC = "\u001b[";
// Synchronized output: a terminal that knows it paints the frame in one go.
const SYNC_ON = `${ESC}?2026h`;
const SYNC_OFF = `${ESC}?2026l`;
const CURSOR_ON = `${ESC}?25h`;
const CURSOR_OFF = `${ESC}?25l`;
const CLEAR_DOWN = `${ESC}J`;

/** The terminal rows a line takes at this width. */
export function rowsOf(line: string, columns: number): number {
  return wrappedRows(line, columns);
}

export class Screen {
  private readonly term: Terminal;
  /** The lines on screen, as drawn. */
  private drawn: string[] = [];
  /** The cursor's line inside the frame. */
  private cursorRow = 0;
  /** No text cursor was placed: the terminal's cursor rests after the last character drawn. */
  private atEnd = false;
  /** What has been committed since `mark`, for as long as all of it is still on screen. */
  private kept: string[] | null = null;
  private blank = false;

  constructor(term: Terminal) {
    this.term = term;
  }

  /** The escape sequence that takes the cursor to the frame's first column. */
  private toTop(): string {
    // Counted at the width of now: a terminal that got narrower has rewrapped what was drawn.
    const columns = this.term.columns();
    let row = 0;
    for (const line of this.drawn.slice(0, this.cursorRow)) row += rowsOf(line, columns);
    if (this.atEnd) row += rowsOf(this.drawn[this.cursorRow] ?? "", columns) - 1;
    return (row > 0 ? `${ESC}${row}A` : "") + "\r";
  }

  private keptRows(): number {
    const columns = this.term.columns();
    let rows = 0;
    for (const line of this.kept ?? []) rows += rowsOf(line, columns);
    return rows;
  }

  /** The mark is lost once it and what follows it no longer fit the window: its top has scrolled away. */
  private fits(rowsBelow: number): boolean {
    if (this.kept && this.keptRows() + rowsBelow > this.term.rows()) this.kept = null;
    return this.kept !== null;
  }

  render(frame: Frame): void {
    const columns = this.term.columns();
    const lines = frame.wrap ? frame.lines : frame.lines.map((line) => truncateText(line, columns));
    let out = SYNC_ON + CURSOR_OFF + this.toTop() + CLEAR_DOWN + lines.join("\r\n");
    const last = Math.max(0, lines.length - 1);
    if (frame.cursor) {
      const row = Math.min(Math.max(0, frame.cursor.row), last);
      const col = Math.min(Math.max(0, frame.cursor.col), columns - 1);
      if (last > row) out += `${ESC}${last - row}A`;
      out += "\r" + (col > 0 ? `${ESC}${col}C` : "") + CURSOR_ON;
      this.cursorRow = row;
      this.atEnd = false;
    } else {
      this.cursorRow = last;
      this.atEnd = true;
    }
    this.drawn = lines;
    this.fits(lines.reduce((rows, line) => rows + rowsOf(line, columns), 0));
    this.term.write(out + SYNC_OFF);
  }

  /** Removes the frame. The cursor is left where the frame began. */
  clear(): void {
    if (this.drawn.length > 0) this.term.write(this.toTop() + CLEAR_DOWN + CURSOR_ON);
    this.drawn = [];
    this.cursorRow = 0;
    this.atEnd = false;
  }

  /** Removes the frame and writes lines that stay. */
  commit(lines: string[]): void {
    this.clear();
    const rows = lines.flatMap((line) => line.split(/\r?\n/));
    if (rows.length === 0) return;
    this.term.write(rows.join("\r\n") + "\r\n");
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
      SYNC_ON + frame + (up > 0 ? `${ESC}${up}A` : "") + CLEAR_DOWN + rows.map((row) => `${row}\r\n`).join("") + CURSOR_ON + SYNC_OFF,
    );
    this.drawn = [];
    this.cursorRow = 0;
    this.atEnd = false;
    this.kept = rows;
    this.blank = stripAnsi(rows.at(-1) ?? "").trim() === "";
    this.fits(1);
    return true;
  }
}
