// The prompts a command may open on a terminal. Each takes the terminal for as
// long as it is up and hands it back as it found it.
import type { Prompter, Runtime, Style } from "../core/types.ts";
import { Screen } from "./screen.ts";
import { terminalFor, type Terminal } from "./term.ts";
import { confirmLine, pickList, readLine } from "./widgets.ts";

/** A token or a sign-in code is a secret: it is never shown, on the line or in the scrollback. */
export function secretLabel(label: string): boolean {
  return /token|code/i.test(label);
}

export function createPrompter(rt: Runtime, style: Style): Prompter {
  const open = async <T>(ask: (term: Terminal, screen: Screen) => Promise<T>): Promise<T> => {
    const term = terminalFor(rt);
    const screen = new Screen(term);
    term.acquire();
    try {
      return await ask(term, screen);
    } finally {
      screen.clear();
      term.release();
    }
  };

  return {
    confirm: (question) => open((term, screen) => confirmLine(term, screen, style, question)),
    pick: (title, options) => open((term, screen) => pickList(term, screen, { title, options, style })),
    input: (label) => open((term, screen) => readLine(term, screen, style, label, { mask: secretLabel(label) })),
  };
}
