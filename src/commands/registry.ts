import type { CommandDef } from "../core/types.ts";
import { accountCommands } from "./account.ts";
import { helpCommands } from "./help.ts";
import { itemCommands } from "./items.ts";
import { mapCommands } from "./maps.ts";
import { placeCommands } from "./places.ts";

export const COMMANDS: CommandDef[] = [
  ...accountCommands,
  ...mapCommands,
  ...placeCommands,
  ...itemCommands,
  ...helpCommands,
];
