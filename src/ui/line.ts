// One editable line of text: what the home prompt and the plain prompts share.
import { displayWidth } from "../output/style.ts";
import type { Key } from "./keys.ts";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g;

export class LineBuffer {
  text = "";
  /** A code-unit index that always sits between two graphemes. */
  cursor = 0;
  private readonly limit: number;

  constructor(limit = 300, initial = "") {
    this.limit = limit;
    this.insert(initial);
  }

  set(text: string): void {
    this.text = "";
    this.cursor = 0;
    this.insert(text);
  }

  /** Typed or pasted text. Line breaks and other control characters become spaces. */
  insert(raw: string): void {
    const room = this.limit - this.text.length;
    if (room <= 0) return;
    let text = raw.replace(CONTROLS, " ");
    if (text.length > room) {
      // Cut on a grapheme so half an emoji is never kept.
      let kept = "";
      for (const { segment } of segmenter.segment(text)) {
        if (kept.length + segment.length > room) break;
        kept += segment;
      }
      text = kept;
    }
    this.text = this.text.slice(0, this.cursor) + text + this.text.slice(this.cursor);
    this.cursor += text.length;
  }

  private before(): number {
    let last = 0;
    for (const { index } of segmenter.segment(this.text)) {
      if (index >= this.cursor) break;
      last = index;
    }
    return last;
  }

  private after(): number {
    for (const { index, segment } of segmenter.segment(this.text)) {
      if (index >= this.cursor) return index + segment.length;
    }
    return this.text.length;
  }

  private wordStart(): number {
    let at = this.cursor;
    while (at > 0 && this.text[at - 1] === " ") at -= 1;
    while (at > 0 && this.text[at - 1] !== " ") at -= 1;
    return at;
  }

  private wordEnd(): number {
    let at = this.cursor;
    while (at < this.text.length && this.text[at] === " ") at += 1;
    while (at < this.text.length && this.text[at] !== " ") at += 1;
    return at;
  }

  private cut(from: number, to: number): void {
    this.text = this.text.slice(0, from) + this.text.slice(to);
    this.cursor = from;
  }

  /** Applies an editing key. False when the key is not an editing key. */
  edit(key: Key): boolean {
    switch (key.name) {
      case "char":
      case "paste":
        this.insert(key.text);
        return true;
      case "backspace":
        if (this.cursor > 0) this.cut(this.before(), this.cursor);
        return true;
      case "delete":
        if (this.cursor < this.text.length) this.cut(this.cursor, this.after());
        return true;
      case "left":
        this.cursor = this.before();
        return true;
      case "right":
        this.cursor = this.after();
        return true;
      case "home":
      case "ctrl-a":
        this.cursor = 0;
        return true;
      case "end":
      case "ctrl-e":
        this.cursor = this.text.length;
        return true;
      case "word-left":
        this.cursor = this.wordStart();
        return true;
      case "word-right":
        this.cursor = this.wordEnd();
        return true;
      case "ctrl-u":
        this.cut(0, this.cursor);
        return true;
      case "ctrl-k":
        this.cut(this.cursor, this.text.length);
        return true;
      case "ctrl-w":
        this.cut(this.wordStart(), this.cursor);
        return true;
      default:
        return false;
    }
  }

  /**
   * The part of the line that fits `width` columns, scrolled sideways so the
   * cursor stays in view, and the cursor's column inside it.
   */
  view(width: number, mask?: string): { visible: string; cursorCol: number } {
    const shown = (text: string) => (mask ? mask.repeat([...segmenter.segment(text)].length) : text);
    const columns = Math.max(1, width);
    const before = shown(this.text.slice(0, this.cursor));
    const all = shown(this.text);
    if (displayWidth(all) < columns) return { visible: all, cursorCol: displayWidth(before) };

    const head = [...segmenter.segment(before)].map((part) => part.segment);
    let headWidth = displayWidth(before);
    let skip = 0;
    while (headWidth > columns - 1 && skip < head.length) {
      headWidth -= displayWidth(head[skip] ?? "");
      skip += 1;
    }
    let visible = head.slice(skip).join("");
    let used = headWidth;
    for (const { segment } of segmenter.segment(shown(this.text.slice(this.cursor)))) {
      const w = displayWidth(segment);
      if (used + w > columns) break;
      visible += segment;
      used += w;
    }
    return { visible, cursorCol: headWidth };
  }
}

/** Splits a typed command line into words. Quotes group, a backslash escapes. */
export function splitWords(line: string): string[] {
  const words: string[] = [];
  let word = "";
  let open = false;
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? "";
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < line.length) word += line[(i += 1)] ?? "";
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      open = true;
    } else if (ch === "\\" && i + 1 < line.length) {
      word += line[(i += 1)] ?? "";
      open = true;
    } else if (ch === " " || ch === "\t") {
      if (open || word) words.push(word);
      word = "";
      open = false;
    } else {
      word += ch;
    }
  }
  if (open || word) words.push(word);
  return words;
}
