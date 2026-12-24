import type { CommandContext } from "../core/types.ts";

/** Bare `dias` on a terminal: the home screen and its prompt. Resolves to the exit code. */
export async function runInteractive(_ctx: CommandContext): Promise<number> {
  return 0;
}
