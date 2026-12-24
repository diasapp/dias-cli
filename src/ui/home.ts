// What the home screen looks like: the header (mark, name, account, map) and
// the input box. Pure functions of their input, so every width can be tested.
import type { Style } from "../core/types.ts";
import { MARK_WIDTH, markLines } from "./mark.ts";

export interface HomeInfo {
  version: string;
  signedIn: boolean;
  /** Null while the account is being looked up. */
  username: string | null;
  /** The map in focus. */
  map: { title: string; detail: string | null } | null;
}

/** Under this the mark sits above the text; under `TEXT_ONLY` it is left out. */
const SIDE_BY_SIDE = 60;
const TEXT_ONLY = 40;
const GAP = 3;

function textLines(style: Style, info: HomeInfo): [string, string, string] {
  const name = style.accent(style.bold(`dias cli ${info.version}`));
  if (!info.signedIn) return [name, "Not signed in", style.dim("Add places to your Dias maps")];
  const account = info.username === null ? style.dim("…") : `@${style.clean(info.username)}`;
  const map = info.map
    ? [style.clean(info.map.title), info.map.detail].filter(Boolean).join(" · ")
    : "No map in focus";
  return [name, account, style.dim(map)];
}

/** The header, without the blank line that follows it. */
export function headerLines(style: Style, columns: number, info: HomeInfo): string[] {
  const text = textLines(style, info);
  if (columns < TEXT_ONLY) return text.map((line) => style.truncate(line, columns));
  // Without colour the shape still draws, in the terminal's own text colour.
  const mark = markLines().map((line) => ` ${style.accent(line)}`);
  if (columns < SIDE_BY_SIDE) return [...mark, "", ...text.map((line) => ` ${style.truncate(line, columns - 1)}`)];

  const left = 1 + MARK_WIDTH + GAP;
  // Three lines of text beside six rows of mark: they sit around its middle.
  const first = Math.floor((mark.length - text.length) / 2);
  return mark.map((row, index) => {
    const line = text[index - first];
    return line === undefined ? row : style.padEnd(row, left) + style.truncate(line, columns - left);
  });
}

export function rule(style: Style, columns: number): string {
  return style.dim("─".repeat(columns));
}

export interface BoxInput {
  /** The visible part of the typed text. */
  visible: string;
  cursorCol: number;
  /** Shown dim while nothing is typed. */
  placeholder: string;
  /** Lines under the box: a hint, a list of commands, a note. */
  below: string[];
}

/** The input box and the cursor's place in it, counted from the box's first line. */
export function boxLines(style: Style, columns: number, input: BoxInput): { lines: string[]; cursor: { row: number; col: number } } {
  const prompt = `${style.accent(style.bold(">"))} `;
  const text = input.visible === "" ? style.dim(style.truncate(input.placeholder, columns - 2)) : input.visible;
  return {
    lines: [rule(style, columns), prompt + text, rule(style, columns), ...input.below],
    cursor: { row: 1, col: 2 + input.cursorCol },
  };
}

export const HOME_COMMANDS: readonly { name: string; summary: string; when?: "in" | "out" }[] = [
  { name: "map", summary: "Switch maps, or make a new one", when: "in" },
  { name: "show", summary: "List the places on this map", when: "in" },
  { name: "open", summary: "Open this map in your browser", when: "in" },
  { name: "login", summary: "Sign in", when: "out" },
  { name: "logout", summary: "Sign out", when: "in" },
  { name: "help", summary: "Every command" },
  { name: "quit", summary: "Leave" },
];

export function shortcutLines(style: Style): string[] {
  const rows = [
    ["Kyoto", "Type a place, press Enter, pick the match"],
    ["/map", "Switch maps, or make a new one"],
    ["/show", "List the places on this map"],
    ["/open", "Open this map in your browser"],
    ["/help", "Every command, and each works here: /map list"],
    ["Esc", "Clear the line, or leave when it is empty"],
  ];
  return style.table(rows.map(([key, what]) => [`  ${key ?? ""}`, style.dim(what ?? "")]));
}
