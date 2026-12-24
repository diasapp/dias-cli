// Turns the bytes a terminal sends in raw mode into keys.

export type KeyName =
  | "char"
  | "paste"
  | "enter"
  | "escape"
  | "backspace"
  | "delete"
  | "tab"
  | "shift-tab"
  | "up"
  | "down"
  | "left"
  | "right"
  | "home"
  | "end"
  | "word-left"
  | "word-right"
  | "ctrl-a"
  | "ctrl-c"
  | "ctrl-d"
  | "ctrl-e"
  | "ctrl-k"
  | "ctrl-l"
  | "ctrl-u"
  | "ctrl-w";

export interface Key {
  name: KeyName;
  /** The typed or pasted text for `char` and `paste`; empty otherwise. */
  text: string;
}

const ESC = "\u001b";
const PASTE_START = `${ESC}[200~`;
const PASTE_END = `${ESC}[201~`;
/** How long an unfinished paste is waited for before what has arrived is taken as the paste. */
const PASTE_WAIT_MS = 1000;
// eslint-disable-next-line no-control-regex
const CSI = /^\u001b\[([0-9;?]*)[ -/]*([@-~])/;
// eslint-disable-next-line no-control-regex
const CSI_PREFIX = /^\u001b\[[0-9;?]*[ -/]*$/;
// eslint-disable-next-line no-control-regex
const PRINTABLE = /^[^\u0000-\u001f\u007f]+/;

const CONTROL: Record<string, KeyName> = {
  "\r": "enter",
  "\n": "enter",
  "\t": "tab",
  "\u007f": "backspace",
  "\b": "backspace",
  "\u0001": "ctrl-a",
  "\u0003": "ctrl-c",
  "\u0004": "ctrl-d",
  "\u0005": "ctrl-e",
  "\u000b": "ctrl-k",
  "\u000c": "ctrl-l",
  "\u0015": "ctrl-u",
  "\u0017": "ctrl-w",
};

const ARROWS: Record<string, KeyName> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end" };
const TILDE: Record<string, KeyName> = { "1": "home", "7": "home", "4": "end", "8": "end", "3": "delete" };

function csiKey(params: string, final: string): KeyName | null {
  if (final === "~") return TILDE[params.split(";")[0] ?? ""] ?? null;
  if (final === "Z") return "shift-tab";
  const name = ARROWS[final];
  if (!name) return null;
  // A modifier (Ctrl or Option) on left and right moves by a word.
  const modified = params.includes(";");
  if (modified && name === "left") return "word-left";
  if (modified && name === "right") return "word-right";
  return name;
}

export interface KeyDecoder {
  push(text: string): void;
  /** Drops anything half-read and its timer. */
  reset(): void;
}

/**
 * A lone Escape and the start of an escape sequence are the same byte. The
 * decoder waits `escapeDelayMs` for the rest of a sequence before it calls the
 * byte an Escape key.
 */
export function createKeyDecoder(emit: (key: Key) => void, escapeDelayMs = 40): KeyDecoder {
  let buffer = "";
  let timer: ReturnType<typeof setTimeout> | undefined;

  const key = (name: KeyName, text = "") => emit({ name, text });

  const stopTimer = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };

  const timedOut = () => {
    timer = undefined;
    const pending = buffer;
    buffer = "";
    if (pending === ESC) key("escape");
    else if (pending.startsWith(PASTE_START)) key("paste", pending.slice(PASTE_START.length));
    // Any other half sequence is dropped.
  };

  const wait = (ms = escapeDelayMs) => {
    stopTimer();
    timer = setTimeout(timedOut, ms);
  };

  const drain = () => {
    while (buffer.length > 0) {
      const first = buffer[0] ?? "";
      if (first === ESC) {
        if (buffer.startsWith(PASTE_START)) {
          const end = buffer.indexOf(PASTE_END, PASTE_START.length);
          // A paste can arrive in pieces with pauses between them (a slow link): ending it early
          // would turn the rest, its line breaks included, into keys.
          if (end === -1) return wait(PASTE_WAIT_MS);
          key("paste", buffer.slice(PASTE_START.length, end));
          buffer = buffer.slice(end + PASTE_END.length);
          continue;
        }
        const csi = CSI.exec(buffer);
        if (csi) {
          buffer = buffer.slice(csi[0].length);
          const name = csiKey(csi[1] ?? "", csi[2] ?? "");
          if (name) key(name);
          continue;
        }
        if (buffer.length === 1 || CSI_PREFIX.test(buffer)) return wait();
        // A whole character: an emoji is two code units.
        const next = String.fromCodePoint(buffer.codePointAt(1) ?? 0);
        if (next === "O") {
          if (buffer.length < 3) return wait();
          const name = ARROWS[buffer[2] ?? ""];
          buffer = buffer.slice(3);
          if (name) key(name);
          continue;
        }
        if (next === ESC) {
          buffer = buffer.slice(1);
          key("escape");
          continue;
        }
        // Escape then a character is Option or Alt with that key.
        buffer = buffer.slice(1 + next.length);
        if (next === "b") key("word-left");
        else if (next === "f") key("word-right");
        else if (next === "\u007f" || next === "\b") key("ctrl-w");
        continue;
      }
      const control = CONTROL[first];
      if (control) {
        buffer = buffer.slice(1);
        key(control);
        continue;
      }
      const run = PRINTABLE.exec(buffer);
      if (run) {
        buffer = buffer.slice(run[0].length);
        key("char", run[0]);
        continue;
      }
      // An unmapped control character.
      buffer = buffer.slice(1);
    }
  };

  return {
    push(text) {
      stopTimer();
      buffer += text;
      drain();
    },
    reset() {
      stopTimer();
      buffer = "";
    },
  };
}
