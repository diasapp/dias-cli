// The terminal in raw mode: keys in, text out. One per Runtime, shared by the
// home screen and the prompts a command opens while the home screen is up.
import { StringDecoder } from "node:string_decoder";
import type { Runtime } from "../core/types.ts";
import { createKeyDecoder, type Key } from "./keys.ts";

export type KeyHandler = (key: Key) => void;

export interface Terminal {
  /** Enters raw mode on the first call. Every call is matched by a `release`. */
  acquire(): void;
  release(): void;
  /** The newest handler gets every key until the returned function removes it. */
  onKey(handler: KeyHandler): () => void;
  onResize(listener: () => void): () => void;
  write(text: string): void;
  columns(): number;
  rows(): number;
  /** Puts the terminal back at once, whatever is still held. For an abrupt exit. */
  restore(): void;
}

const PASTE_ON = "\u001b[?2004h";
const PASTE_OFF = "\u001b[?2004l";
const CURSOR_ON = "\u001b[?25h";
/** How long the terminal's size has to stay the same before the screen is drawn again. */
const RESIZE_REST_MS = 80;

type RawStream = NodeJS.ReadStream & { setRawMode?: (mode: boolean) => unknown };

function createTerminal(rt: Runtime): Terminal {
  const stdin = rt.stdin as RawStream;
  const stdout = rt.stdout;
  const handlers: KeyHandler[] = [];
  const utf8 = new StringDecoder("utf8");
  const keys = createKeyDecoder((key) => handlers[handlers.length - 1]?.(key));
  let held = 0;

  const onData = (chunk: Buffer | string) => keys.push(typeof chunk === "string" ? chunk : utf8.write(chunk));

  const enter = () => {
    if (typeof stdin.setRawMode === "function") stdin.setRawMode(true);
    stdin.on("data", onData);
    stdin.resume();
    stdout.write(PASTE_ON);
  };

  const leave = () => {
    keys.reset();
    stdin.off("data", onData);
    stdout.write(PASTE_OFF + CURSOR_ON);
    if (typeof stdin.setRawMode === "function") stdin.setRawMode(false);
    stdin.pause();
  };

  return {
    acquire() {
      held += 1;
      if (held === 1) enter();
    },
    release() {
      if (held === 0) return;
      held -= 1;
      if (held === 0) leave();
    },
    onKey(handler) {
      handlers.push(handler);
      return () => {
        const at = handlers.lastIndexOf(handler);
        if (at !== -1) handlers.splice(at, 1);
      };
    },
    onResize(listener) {
      // A dragged window or a panel sliding open changes size many times in a row.
      // Drawing at a width the terminal has already left wraps the lines and leaves
      // a stray one behind, so the listener runs once the size has come to rest.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onResize = () => {
        clearTimeout(timer);
        timer = setTimeout(listener, RESIZE_REST_MS);
      };
      stdout.on("resize", onResize);
      return () => {
        clearTimeout(timer);
        stdout.off("resize", onResize);
      };
    },
    write(text) {
      stdout.write(text);
    },
    columns: () => Math.max(20, stdout.columns || 80),
    rows: () => Math.max(8, stdout.rows || 24),
    restore() {
      if (held === 0) return;
      held = 0;
      leave();
    },
  };
}

const terminals = new WeakMap<Runtime, Terminal>();

export function terminalFor(rt: Runtime): Terminal {
  let terminal = terminals.get(rt);
  if (!terminal) {
    terminal = createTerminal(rt);
    terminals.set(rt, terminal);
  }
  return terminal;
}
