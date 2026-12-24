// The pieces every prompt is made of: a list to pick from, a line to type on,
// a yes or no, and a status line for a wait. They keep to the home screen's two
// columns: a marker in the first, text from the third.
import type { PickOption, Style } from "../core/types.ts";
import { STAR } from "../output/style.ts";
import { INDENT } from "./home.ts";
import type { Key } from "./keys.ts";
import { LineBuffer } from "./line.ts";
import { withCursor, type Screen } from "./screen.ts";
import type { Terminal } from "./term.ts";

/** Ctrl-C during a wait. The home screen quits on it. */
export class Interrupted extends Error {
  constructor() {
    super("Interrupted");
    this.name = "Interrupted";
  }
}

export interface PickConfig {
  title: string;
  options: PickOption[];
  style: Style;
  /** The option the list opens on. */
  initial?: number;
  /** Replaces the key hint under the list. */
  hint?: string;
  /** A dim line between the list and the hint (an attribution). */
  footer?: string;
}

const LABEL_MAX = 44;

/** An arrow-key list. Null = cancelled with Esc or Ctrl-C. */
export function pickList(term: Terminal, screen: Screen, config: PickConfig): Promise<number | null> {
  const { style, options } = config;
  if (options.length === 0) return Promise.resolve(null);
  let selected = Math.min(Math.max(0, config.initial ?? 0), options.length - 1);
  let top = 0;

  const labels = options.map((option) => style.truncate(style.clean(option.label), LABEL_MAX));
  const labelWidth = Math.max(...labels.map((label) => style.width(label)));

  const draw = () => {
    const columns = screen.columns();
    const text = columns - INDENT.length;
    // A short window gets the list without the empty lines around it.
    const airy = term.rows() >= 14;
    // Around the options: the title and the hint, the empty line, the two "more" lines, the footer, the cursor's own line.
    const fixed = 2 + (airy ? 1 : 0) + 2 + (config.footer ? 1 : 0) + 1;
    const room = Math.max(1, Math.min(options.length, term.rows() - fixed, 10));
    if (selected < top) top = selected;
    if (selected >= top + room) top = selected - room + 1;
    const lines = [INDENT + style.bold(style.truncate(config.title, text))];
    if (top > 0) lines.push(INDENT + style.dim(`↑ ${top} more`));
    for (let i = top; i < Math.min(options.length, top + room); i += 1) {
      const label = labels[i] ?? "";
      const detail = options[i]?.detail ? style.clean(options[i]?.detail ?? "") : "";
      const on = i === selected;
      // Orange marks the chosen row.
      const marker = on ? style.accent("›") : " ";
      const name = style.padEnd(on ? style.accent(label) : label, labelWidth);
      const line = `${marker} ${name}${detail ? `   ${style.dim(detail)}` : ""}`;
      lines.push(style.truncate(line, columns));
    }
    const below = options.length - (top + room);
    if (below > 0) lines.push(INDENT + style.dim(`↓ ${below} more`));
    if (airy) lines.push("");
    if (config.footer) lines.push(INDENT + style.dim(style.truncate(style.clean(config.footer), text)));
    lines.push(INDENT + style.dim(style.truncate(config.hint ?? "↑↓ to move · Enter to choose · Esc to cancel", text)));
    screen.render({ lines });
  };

  return new Promise((resolve) => {
    const finish = (value: number | null) => {
      offKey();
      offResize();
      screen.clear();
      resolve(value);
    };
    const offResize = term.onResize(draw);
    const offKey = term.onKey((key) => {
      switch (key.name) {
        case "up":
        case "shift-tab":
          selected = (selected - 1 + options.length) % options.length;
          return draw();
        case "down":
        case "tab":
          selected = (selected + 1) % options.length;
          return draw();
        case "home":
          selected = 0;
          return draw();
        case "end":
          selected = options.length - 1;
          return draw();
        case "enter":
          return finish(selected);
        case "escape":
        case "ctrl-c":
        case "ctrl-d":
          return finish(null);
        case "char": {
          // A digit jumps to that row.
          const digit = Number(key.text);
          if (key.text.length === 1 && digit >= 1 && digit <= options.length) {
            selected = digit - 1;
            draw();
          }
          return;
        }
        default:
          return;
      }
    });
    draw();
  });
}

/** One plain line: `Label: text`. Null = cancelled. A masked line shows a dot per character. */
export function readLine(
  term: Terminal,
  screen: Screen,
  style: Style,
  label: string,
  options: { mask?: boolean } = {},
): Promise<string | null> {
  const buffer = new LineBuffer(4096);
  const prefix = `${label}: `;
  const mask = options.mask ? "•" : undefined;
  const start = INDENT.length + style.width(prefix);

  const draw = () => {
    const room = screen.columns() - start - 1;
    const { visible, cursorCol } = buffer.view(room, mask);
    screen.render({ lines: [INDENT + style.dim(prefix) + withCursor(visible, cursorCol)] });
  };

  return new Promise((resolve) => {
    const finish = (value: string | null) => {
      offKey();
      offResize();
      if (value === null) screen.clear();
      else screen.commit([INDENT + style.dim(prefix) + (mask ? mask.repeat(Math.min(8, value.length)) : style.clean(value))]);
      resolve(value);
    };
    const offResize = term.onResize(draw);
    const offKey = term.onKey((key: Key) => {
      if (key.name === "enter") return finish(buffer.text.trim());
      if (key.name === "escape" || key.name === "ctrl-c") return finish(null);
      if (key.name === "ctrl-d" && buffer.text === "") return finish(null);
      if (buffer.edit(key)) draw();
    });
    draw();
  });
}

/** `Question [y/N]`. Only `y` is a yes. */
export function confirmLine(term: Terminal, screen: Screen, style: Style, question: string): Promise<boolean> {
  const text = style.clean(question);
  const draw = () => {
    screen.render({ lines: [`${INDENT}${text} ${style.dim("[y/N]")} ${withCursor("", 0)}`] });
  };
  return new Promise((resolve) => {
    const offResize = term.onResize(draw);
    const offKey = term.onKey((key) => {
      // Arrow keys and the like are not an answer.
      if (!["char", "enter", "escape", "ctrl-c", "ctrl-d"].includes(key.name)) return;
      const yes = key.name === "char" && key.text.toLowerCase() === "y";
      offKey();
      offResize();
      screen.commit([`${INDENT}${text} ${style.dim(yes ? "yes" : "no")}`]);
      resolve(yes);
    });
    draw();
  });
}

const PULSE = ["✧", STAR, "✧", "·"];

/** Shows `text` with a pulsing star while `work` runs. Ctrl-C rejects with `Interrupted`. */
export async function withStatus<T>(
  term: Terminal,
  screen: Screen,
  style: Style,
  text: string,
  work: Promise<T>,
): Promise<T> {
  let frame = 0;
  const draw = () => screen.render({ lines: [`${style.accent(PULSE[frame % PULSE.length] ?? STAR)} ${style.dim(text)}`] });
  let interrupt: (error: Interrupted) => void = () => {};
  const interrupted = new Promise<never>((_, reject) => {
    interrupt = reject;
  });
  const offKey = term.onKey((key) => {
    if (key.name === "ctrl-c") interrupt(new Interrupted());
  });
  const timer = setInterval(() => {
    frame += 1;
    draw();
  }, 160);
  draw();
  // The work may settle after an interrupt: its outcome is no longer anyone's.
  work.catch(() => {});
  try {
    return await Promise.race([work, interrupted]);
  } finally {
    clearInterval(timer);
    offKey();
    screen.clear();
  }
}
