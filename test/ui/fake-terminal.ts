// A Terminal without a terminal: it records what is written and hands keys to
// the newest handler, as the real one does.
import type { KeyName } from "../../src/ui/keys.ts";
import type { KeyHandler, Terminal } from "../../src/ui/term.ts";
import { displayWidth, stripAnsi } from "../../src/output/style.ts";

export interface FakeTerminal extends Terminal {
  /** Everything written so far. */
  written(): string;
  /** The writes, one entry per call. */
  writes: string[];
  press(name: KeyName, text?: string): void;
  /** Settable: call `resize` to also tell the listeners. */
  size: { columns: number; rows: number };
  resize(columns: number, rows?: number): void;
  keyHandlers(): number;
  resizeListeners(): number;
}

export function fakeTerminal(columns = 80, rows = 24): FakeTerminal {
  const handlers: KeyHandler[] = [];
  const listeners: (() => void)[] = [];
  const writes: string[] = [];
  const size = { columns, rows };
  const remove = <T>(list: T[], entry: T) => {
    const at = list.lastIndexOf(entry);
    if (at !== -1) list.splice(at, 1);
  };
  return {
    writes,
    size,
    written: () => writes.join(""),
    press(name, text = "") {
      handlers.at(-1)?.({ name, text });
    },
    resize(nextColumns, nextRows = size.rows) {
      size.columns = nextColumns;
      size.rows = nextRows;
      for (const listener of [...listeners]) listener();
    },
    keyHandlers: () => handlers.length,
    resizeListeners: () => listeners.length,
    acquire() {},
    release() {},
    restore() {},
    onKey(handler) {
      handlers.push(handler);
      return () => remove(handlers, handler);
    },
    onResize(listener) {
      listeners.push(listener);
      return () => remove(listeners, listener);
    },
    write: (text) => void writes.push(text),
    columns: () => size.columns,
    rows: () => size.rows,
  };
}

const FRAME_START = "\u001b[?2026h";
const FRAME_END = "\u001b[?2026l";

/** The lines of every frame a Screen drew, without styling. */
export function frames(written: string): string[][] {
  return written
    .split(FRAME_START)
    .slice(1)
    .map((part) =>
      stripAnsi(part.split(FRAME_END)[0] ?? "")
        .split("\r\n")
        .map((line) => line.replaceAll("\r", "")),
    );
}

export function lastFrame(written: string): string[] {
  return frames(written).at(-1) ?? [];
}

/**
 * Just enough of a terminal to say what the written bytes look like. It throws
 * on anything it does not know. Rows above the window are the scrollback: they
 * stay in `rows()`, and no cursor movement reaches them.
 */
export class Vt {
  width: number;
  readonly height: number;
  row = 0;
  col = 0;
  cursorShown = true;
  /** A line ran past the right edge. */
  wrapped = false;
  /** The window's first row. */
  private top = 0;
  private cells: string[][] = [[]];
  /** Rows that carry on the row above. */
  private soft = new Set<number>();

  constructor(width: number, height = 24) {
    this.width = width;
    this.height = height;
  }

  /** The scrollback and the window, without trailing spaces and trailing empty rows. */
  rows(): string[] {
    const rows = this.cells.map((row) => Array.from(row, (cell) => cell ?? " ").join("").trimEnd());
    while (rows.length > 0 && rows.at(-1) === "") rows.pop();
    return rows;
  }

  private down(): void {
    this.row += 1;
    while (this.cells.length <= this.row) this.cells.push([]);
    this.top = Math.max(this.top, this.row - this.height + 1);
  }

  private put(grapheme: string): void {
    const width = displayWidth(grapheme);
    // A full row only wraps when one more character comes.
    if (this.col + width > this.width) {
      this.wrapped = true;
      this.col = 0;
      this.down();
      this.soft.add(this.row);
    }
    const row = this.cells[this.row] ?? [];
    row[this.col] = grapheme;
    if (width === 2) row[this.col + 1] = "";
    this.col += width;
  }

  private csi(params: string, final: string): void {
    const n = Number(params) || 1;
    if (final === "A") this.row = Math.max(this.top, this.row - n);
    else if (final === "C") this.col = Math.min(this.width - 1, this.col + n);
    else if (final === "J" && params === "") {
      this.cells.length = this.row + 1;
      const row = this.cells[this.row];
      if (row) row.length = Math.min(row.length, this.col);
      for (const at of this.soft) if (at > this.row || (at === this.row && this.col === 0)) this.soft.delete(at);
    } else if (params.startsWith("?") && (final === "h" || final === "l")) {
      if (params === "?25") this.cursorShown = final === "h";
    } else if (final !== "m") throw new Error(`Unknown sequence ESC[${params}${final}`);
  }

  write(bytes: string): void {
    // eslint-disable-next-line no-control-regex
    for (const [token, params, final] of bytes.matchAll(/\u001b\[([0-9;?]*)([@-~])|[\r\n]|[^\u0000-\u001f]+|[^]/g)) {
      if (final !== undefined) this.csi(params ?? "", final);
      else if (token === "\r") this.col = 0;
      else if (token === "\n") this.down();
      else if (token < " ") throw new Error(`Unknown control ${JSON.stringify(token)}`);
      else for (const { segment } of new Intl.Segmenter().segment(token)) this.put(segment);
    }
  }

  /** Another width: every line is wrapped again, and the cursor stays on its character. */
  reflow(width: number): void {
    const cells: string[][] = [];
    const soft = new Set<number>();
    let [cursorRow, cursorCol] = [0, 0];
    for (let from = 0; from < this.cells.length; ) {
      let to = from + 1;
      while (this.soft.has(to)) to += 1;
      const line: string[] = [];
      const start = cells.length;
      for (let row = from; row < to; row += 1) {
        if (row === this.row) {
          const offset = line.length + this.col;
          const full = offset > 0 && offset % width === 0 ? 1 : 0;
          cursorRow = start + Math.floor(offset / width) - full;
          cursorCol = full ? width : offset % width;
        }
        line.push(...(this.cells[row] ?? []));
      }
      for (let at = 0; at === 0 || at < line.length; at += width) {
        if (at > 0) soft.add(cells.length);
        cells.push(line.slice(at, at + width));
      }
      from = to;
    }
    this.cells = cells;
    this.soft = soft;
    this.row = cursorRow;
    this.col = cursorCol;
    this.width = width;
    this.top = Math.max(0, cells.length - this.height);
  }
}
