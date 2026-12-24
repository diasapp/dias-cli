import type { Prompter, Runtime, Style } from "../core/types.ts";

/** Prompts on the terminal. Call its methods only when `Output.interactive` is true. */
export function createPrompter(_rt: Runtime, _style: Style): Prompter {
  return {
    confirm: async () => false,
    pick: async () => null,
    input: async () => null,
  };
}
