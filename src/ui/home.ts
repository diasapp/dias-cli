// What the home screen looks like: the header (mark, name, account, map) and
// the input box. Pure functions of their input, so every width can be tested.
//
// Everything on the home screen keeps to two columns: markers (the prompt's `>`,
// a list's `›`, a star) sit in the first, and all text starts at the third.
import type { Style } from "../core/types.ts";
import { MARK_WIDTH, markLines } from "./mark.ts";
import { withCursor } from "./screen.ts";

export interface HomeInfo {
  version: string;
  signedIn: boolean;
  /** Null while the account is being looked up. */
  username: string | null;
  /** The map in focus. */
  map: { title: string; detail: string | null } | null;
}

/** Text that belongs under a marker: it starts where the text after `> ` does. */
export const INDENT = "  ";

/** Under this many columns the mark is left out. */
const TEXT_ONLY = 34;
const GAP = 3;

function textLines(style: Style, info: HomeInfo): [string, string, string] {
  const name = style.bold(`dias cli ${info.version}`);
  if (!info.signedIn) return [name, "Not signed in", style.dim("Add places to your Dias maps")];
  const account = info.username === null ? style.dim("…") : `@${style.clean(info.username)}`;
  const map = info.map
    ? [style.clean(info.map.title), info.map.detail].filter(Boolean).join(" · ")
    : "No map in focus";
  return [name, account, style.dim(map)];
}

/** The header: the mark with the text beside its middle rows, then an empty line. */
export function headerLines(style: Style, columns: number, info: HomeInfo): string[] {
  const text = textLines(style, info);
  if (columns < TEXT_ONLY) return [...text.map((line) => style.truncate(line, columns)), ""];
  const mark = markLines().map((row) => row.trimEnd());
  const left = MARK_WIDTH + GAP;
  const first = Math.floor((mark.length - text.length) / 2);
  const rows = mark.map((row, index) => {
    const line = text[index - first];
    return line === undefined ? row : style.padEnd(row, left) + style.truncate(line, columns - left);
  });
  return [...rows, ""];
}

export function rule(style: Style, columns: number): string {
  return style.dim("─".repeat(columns));
}

export interface BoxInput {
  /** The visible part of the typed text. */
  visible: string;
  cursorCol: number;
  /**
   * Dim text after what is typed: what to type when the line is empty, a command the
   * box offers, the rest of a command being typed. Shown only with the cursor at the end.
   */
  ghost: string;
  /** Lines under the box, each already laid out: a hint, a list of commands, a note. */
  below: string[];
}

/** The input box, its cursor drawn in the text. */
export function boxLines(style: Style, columns: number, input: BoxInput): string[] {
  const typed = style.width(input.visible);
  const room = columns - 2 - typed;
  const text =
    input.ghost !== "" && input.cursorCol >= typed && room > 1
      ? input.visible + withCursor(style.truncate(input.ghost, room), 0, style.dim)
      : withCursor(input.visible, input.cursorCol);
  return [rule(style, columns), `> ${text}`, rule(style, columns), ...input.below];
}

export interface MenuRow {
  name: string;
  summary: string;
}

/** The commands a typed `/` matches, the chosen one marked and in orange. At most `room` rows, which follow the chosen one. */
export function menuLines(style: Style, rows: MenuRow[], chosen: number, room: number): string[] {
  const size = Math.max(1, Math.min(rows.length, room));
  const top = Math.min(Math.max(0, chosen - size + 1), Math.max(0, rows.length - size));
  const names = rows.map((row) => `/${row.name}`);
  const width = Math.max(0, ...names.map((name) => style.width(name)));
  return rows.slice(top, top + size).map((row, index) => {
    const on = top + index === chosen;
    const name = style.padEnd(names[top + index] ?? "", width);
    return `${on ? style.accent("›") : " "} ${on ? style.accent(name) : name}   ${style.dim(row.summary)}`;
  });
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
    ["/", "See the commands, ↑↓ to pick one"],
    ["→", "Fill in what the box offers in grey"],
    ["/map", "Switch maps, or make a new one"],
    ["/show", "List the places on this map"],
    ["/open", "Open this map in your browser"],
    ["/help", "Every command, and each works here: /map list"],
    ["Esc", "Clear the line, or leave when it is empty"],
  ];
  return style.table(rows.map(([key, what]) => [`${INDENT}${key ?? ""}`, style.dim(what ?? "")]));
}
