// Draws a block of lines at the bottom of the terminal and redraws it in place.
// Nothing leaves the normal screen: what is committed stays in the scrollback.
import { displayWidth, truncateText } from "../output/style.ts";
import type { Terminal } from "./term.ts";

export interface Frame {
  lines: string[];
  /** Where the text cursor sits, counted from the frame's first line. Absent = hidden. */
  cursor?: { row: number; col: number };
}

const ESC = "\u001b[";
// Synchronized output: a terminal that knows it paints the frame in one go.
const SYNC_ON = `${ESC}?2026h`;
const SYNC_OFF = `${ESC}?2026l`;
const CURSOR_ON = `${ESC}?25h`;
const CURSOR_OFF = `${ESC}?25l`;
const CLEAR_DOWN = `${ESC}J`;

export class Screen {
  private readonly term: Terminal;
  /** The lines on screen, as drawn. */
  private drawn: string[] = [];
  /** The cursor's line inside the frame. */
  private cursorRow = 0;
  private columnsDrawn = 0;

  constructor(term: Terminal) {
    this.term = term;
  }

  /** The escape sequence that takes the cursor to the frame's first column. */
  private toTop(): string {
    let row = this.cursorRow;
    const columns = this.term.columns();
    if (this.columnsDrawn > columns) {
      // The terminal got narrower and rewrapped what was drawn: count the rows it takes now.
      row = 0;
      for (const line of this.drawn.slice(0, this.cursorRow))
        row += Math.max(1, Math.ceil(displayWidth(line) / columns));
    }
    return (row > 0 ? `${ESC}${row}A` : "") + "\r";
  }

  render(frame: Frame): void {
    const columns = this.term.columns();
    const lines = frame.lines.map((line) => truncateText(line, columns));
    let out = SYNC_ON + CURSOR_OFF + this.toTop() + CLEAR_DOWN + lines.join("\r\n");
    const last = Math.max(0, lines.length - 1);
    if (frame.cursor) {
      const row = Math.min(Math.max(0, frame.cursor.row), last);
      const col = Math.min(Math.max(0, frame.cursor.col), columns - 1);
      if (last > row) out += `${ESC}${last - row}A`;
      out += "\r" + (col > 0 ? `${ESC}${col}C` : "") + CURSOR_ON;
      this.cursorRow = row;
    } else {
      this.cursorRow = last;
    }
    this.drawn = lines;
    this.columnsDrawn = columns;
    this.term.write(out + SYNC_OFF);
  }

  /** Removes the frame. The cursor is left where the frame began. */
  clear(): void {
    if (this.drawn.length > 0) this.term.write(this.toTop() + CLEAR_DOWN + CURSOR_ON);
    this.drawn = [];
    this.cursorRow = 0;
  }

  /** Removes the frame and writes lines that stay. */
  commit(lines: string[]): void {
    this.clear();
    if (lines.length > 0) this.term.write(lines.join("\r\n") + "\r\n");
  }
}
