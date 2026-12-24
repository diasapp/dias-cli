import {
  API_LIMITS,
  API_PLACE_TYPES,
  type ApiDeletePlan,
  type ApiItem,
  type ApiMap,
  type ApiMapWriteData,
  type ApiPlaceType,
  type ApiVisibility,
} from "../contract/client-api.ts";
import { DiasError, isDiasError } from "../core/errors.ts";
import type { ArgSpec, CommandContext, CommandDef, CommandInput, CommandResult, FlagSpec } from "../core/types.ts";
import { clearFocusIf, focusedMap, focusMap, mapLine, resolveMap, slugOf } from "./refs.ts";
import { joinDot, plural } from "./shared.ts";

const VISIBILITIES: readonly ApiVisibility[] = ["draft", "unlisted", "public"];
const ROLES = ["owner", "editor"] as const;
const ITEM_TYPES: readonly (ApiPlaceType | "spot")[] = [...API_PLACE_TYPES, "spot"];
const TITLE_MAX = 80;
/** A name is never cut shorter than this, even when the line then wraps. */
const NAME_MIN = 12;
// The API takes a title on one line only.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const MAP_ARG: ArgSpec = { name: "map", description: "A slug, @owner/slug, an id or a map link", required: true };
const TITLE_ARG: ArgSpec = {
  name: "title",
  description: `1 to ${TITLE_MAX} characters`,
  required: true,
  variadic: true,
};
const USE_FLAG: FlagSpec = { name: "use", type: "boolean", description: "Put the new map in focus" };

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

function requiredArg(input: CommandInput, index: number, name: string, usage: string): string {
  const value = input.args[index];
  if (value === undefined) throw new DiasError("usage", `Missing <${name}>`, { hint: `Run: ${usage}` });
  return value;
}

function stringFlag(input: CommandInput, name: string): string | undefined {
  const value = input.flags[name];
  return typeof value === "string" ? value : undefined;
}

function oneOf<T extends string>(ctx: CommandContext, value: string, choices: readonly T[], what: string): T {
  const found = choices.find((choice) => choice === value);
  if (found) return found;
  throw new DiasError("usage", `"${ctx.out.style.clean(value)}" is not a ${what}`, {
    hint: `Pick: ${choices.join(", ")}`,
  });
}

function readTitle(text: string): string {
  const title = text.trim();
  if (title.length < 1 || title.length > TITLE_MAX || CONTROL.test(title)) {
    throw new DiasError("usage", `A title must be 1 to ${TITLE_MAX} characters, on one line`);
  }
  return title;
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

/** A table that fits the terminal: the name column is cut, nothing else. */
function fitTable(ctx: CommandContext, rows: string[][], nameColumn: number): string[] {
  const { style } = ctx.out;
  const lines = style.table(rows);
  const widest = (texts: string[]) => texts.reduce((max, text) => Math.max(max, style.width(text)), 0);
  const over = widest(lines) - (ctx.rt.stdout.columns || 80);
  if (over <= 0) return lines;
  const limit = Math.max(NAME_MIN, widest(rows.map((row) => row[nameColumn] ?? "")) - over);
  return style.table(rows.map((row) => row.map((cell, i) => (i === nameColumn ? style.truncate(cell, limit) : cell))));
}

function mapRows(ctx: CommandContext, maps: ApiMap[], focusedId: string | null): string[] {
  return fitTable(
    ctx,
    maps.map((map) => mapLine(ctx.out.style, map, focusedId)),
    1,
  );
}

const withFocus = (map: ApiMap, focused: boolean) => ({ ...map, focused });

function placesMessage(ctx: CommandContext, map: ApiMap): string {
  return joinDot([ctx.out.style.clean(map.title), plural(map.counts.items, "place")]);
}

/** "12 places, 1 spot and 3 routes", leaving out what there is none of. */
function contents(counts: { items: number; spots: number; routes: number }): string {
  const parts = [
    counts.items > 0 ? plural(counts.items, "place") : "",
    counts.spots > 0 ? plural(counts.spots, "spot") : "",
    counts.routes > 0 ? plural(counts.routes, "route") : "",
  ].filter(Boolean);
  const last = parts.pop() ?? "";
  return parts.length > 0 ? `${parts.join(", ")} and ${last}` : last;
}

/** What `create` and `duplicate` print, after focusing the new map if asked. */
async function madeResult(
  ctx: CommandContext,
  input: CommandInput,
  made: ApiMapWriteData,
  message: string,
): Promise<CommandResult> {
  const { style } = ctx.out;
  const use = input.flags.use === true;
  if (use) await focusMap(ctx, made.map);
  return {
    data: { ...made, map: withFocus(made.map, use) },
    message,
    lines: [
      style.ok(message),
      style.dim(style.clean(made.map.url)),
      ...(use ? [style.dim(`Now adding to ${style.clean(made.map.title)}`)] : []),
    ],
  };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function runMap(ctx: CommandContext): Promise<CommandResult> {
  const { style } = ctx.out;
  const map = await resolveMap(ctx);
  // `--map` can name a map that is not the one in focus.
  const focused = (await focusedMap(ctx))?.map_id === map.id;
  return {
    data: { map: withFocus(map, focused) },
    message: placesMessage(ctx, map),
    lines: [...mapRows(ctx, [map], focused ? map.id : null), style.dim(style.clean(map.url))],
  };
}

async function runList(ctx: CommandContext, input: CommandInput): Promise<CommandResult> {
  const { style } = ctx.out;
  const roleFlag = stringFlag(input, "role");
  const role = roleFlag === undefined ? undefined : oneOf(ctx, roleFlag, ROLES, "role");
  const maps = await ctx.api.maps(role ? { role } : {});
  const focusedId = (await focusedMap(ctx))?.map_id ?? null;
  const rows = maps.map((map) => withFocus(map, map.id === focusedId));
  const message = maps.length === 0 ? "No maps yet" : plural(maps.length, "map");
  return {
    data: { maps: rows },
    message,
    lines:
      maps.length === 0 ? [message, style.dim('Run: dias map create "<title>"')] : mapRows(ctx, maps, focusedId),
    lists: ["maps"],
  };
}

async function runUse(ctx: CommandContext, input: CommandInput): Promise<CommandResult> {
  const map = await resolveMap(ctx, requiredArg(input, 0, "map", "dias map use <map>"));
  await focusMap(ctx, map);
  const message = `Now adding to ${ctx.out.style.clean(map.title)}`;
  return { data: { map: withFocus(map, true) }, message, lines: [ctx.out.style.ok(message)] };
}

async function runCreate(ctx: CommandContext, input: CommandInput): Promise<CommandResult> {
  const title = readTitle(input.args.join(" "));
  const visibilityFlag = stringFlag(input, "visibility");
  const visibility =
    visibilityFlag === undefined ? undefined : oneOf(ctx, visibilityFlag, VISIBILITIES, "visibility");
  const made = await ctx.api.createMap({ title, ...(visibility ? { visibility } : {}) });
  const name = ctx.out.style.clean(made.map.title);
  const message = made.visibility_failed
    ? `${name} created as a draft. Couldn't make it ${visibility ?? "visible"}`
    : `${name} created`;
  return madeResult(ctx, input, made, message);
}

async function runRename(ctx: CommandContext, input: CommandInput): Promise<CommandResult> {
  const usage = "dias map rename <map> <title>";
  const mapArg = requiredArg(input, 0, "map", usage);
  requiredArg(input, 1, "title", usage);
  const title = readTitle(input.args.slice(1).join(" "));
  const { id } = await resolveMap(ctx, mapArg);
  const { map } = await ctx.api.updateMap(id, { title });
  const focused = (await focusedMap(ctx))?.map_id === map.id;
  // The ref changes with the title.
  if (focused) await focusMap(ctx, map);
  const message = `Renamed to ${ctx.out.style.clean(map.title)}`;
  return { data: { map: withFocus(map, focused) }, message, lines: [ctx.out.style.ok(message)] };
}

async function runVisibility(ctx: CommandContext, input: CommandInput): Promise<CommandResult> {
  const usage = "dias map visibility <map> <draft|unlisted|public>";
  const mapArg = requiredArg(input, 0, "map", usage);
  const visibility = oneOf(ctx, requiredArg(input, 1, "visibility", usage), VISIBILITIES, "visibility");
  const { id } = await resolveMap(ctx, mapArg);
  const { map } = await ctx.api.updateMap(id, { visibility });
  const focused = (await focusedMap(ctx))?.map_id === map.id;
  const { style } = ctx.out;
  const message = `${style.clean(map.title)} is now ${style.clean(map.visibility)}`;
  return { data: { map: withFocus(map, focused) }, message, lines: [style.ok(message)] };
}

async function runDuplicate(ctx: CommandContext, input: CommandInput): Promise<CommandResult> {
  const mapArg = requiredArg(input, 0, "map", "dias map duplicate <map>");
  const titleFlag = stringFlag(input, "title");
  const title = titleFlag === undefined ? undefined : readTitle(titleFlag);
  const { id } = await resolveMap(ctx, mapArg);
  const made = await ctx.api.duplicateMap(id, title === undefined ? {} : { title });
  return madeResult(ctx, input, made, `${ctx.out.style.clean(made.map.title)} created`);
}

function itemLine(ctx: CommandContext, item: ApiItem): string[] {
  const { style } = ctx.out;
  const name = style.clean(item.name);
  const local = item.name_local === null ? "" : style.clean(item.name_local);
  return [
    local !== "" && local !== name ? `${name} ${style.dim(`(${local})`)}` : name,
    style.dim(style.clean(item.type)),
    style.dim(style.clean(item.ref)),
  ];
}

function readLimit(ctx: CommandContext, text: string): number {
  const limit = /^\d{1,4}$/.test(text) ? Number(text) : 0;
  if (limit < 1 || limit > API_LIMITS.itemsPage) {
    throw new DiasError("usage", `"${ctx.out.style.clean(text)}" is not a limit`, {
      hint: `Use a number from 1 to ${API_LIMITS.itemsPage}`,
    });
  }
  return limit;
}

async function runShow(ctx: CommandContext, input: CommandInput): Promise<CommandResult> {
  const { style } = ctx.out;
  const typeFlag = stringFlag(input, "type");
  const type = typeFlag === undefined ? undefined : oneOf(ctx, typeFlag, ITEM_TYPES, "place type");
  const limitFlag = stringFlag(input, "limit");
  const limit = limitFlag === undefined ? undefined : readLimit(ctx, limitFlag);
  const cursor = stringFlag(input, "cursor");

  const map = await resolveMap(ctx, input.args[0]);
  const { items, next_cursor } = await ctx.api.items(map.id, {
    ...(type === undefined ? {} : { type }),
    ...(limit === undefined ? {} : { limit }),
    ...(cursor === undefined ? {} : { cursor }),
  });
  const focused = (await focusedMap(ctx))?.map_id === map.id;

  const lines = [...mapRows(ctx, [map], focused ? map.id : null), ""];
  if (items.length > 0) {
    lines.push(
      ...fitTable(
        ctx,
        items.map((item) => itemLine(ctx, item)),
        0,
      ),
    );
  } else {
    // A filter or a last page can be empty on a map that has places.
    lines.push(style.dim(type === undefined && cursor === undefined ? "No places yet" : "No places to show"));
  }
  if (next_cursor !== null) {
    // The cursor continues this listing, so the next page needs the same filter.
    const same = `${type === undefined ? "" : ` --type ${type}`}${limit === undefined ? "" : ` --limit ${limit}`}`;
    lines.push(style.dim(`More: dias map show ${style.clean(map.ref)}${same} --cursor ${style.clean(next_cursor)}`));
  }
  return {
    data: { map: withFocus(map, focused), items, next_cursor },
    message: placesMessage(ctx, map),
    lines,
    lists: ["items"],
  };
}

/** Asks the server what deleting the map would remove. It answers with a refusal that carries the plan. */
async function deletePlan(ctx: CommandContext, map: ApiMap): Promise<ApiDeletePlan> {
  try {
    await ctx.api.deleteMap(map.id);
  } catch (error) {
    if (!isDiasError(error) || error.code !== "confirmation_required") throw error;
    const planned = error.details?.planned as ApiDeletePlan | undefined;
    const { items, spots, routes } = map.counts;
    return planned ?? { map: { id: map.id, ref: map.ref, title: map.title }, removed: { items, spots, routes } };
  }
  throw new DiasError("internal", "The server deleted the map without a confirmation");
}

async function runDelete(ctx: CommandContext, input: CommandInput): Promise<CommandResult> {
  const { style } = ctx.out;
  const confirm = stringFlag(input, "confirm");
  const map = await resolveMap(ctx, requiredArg(input, 0, "map", "dias map delete <map> --confirm <slug>"));
  const slug = slugOf(map);
  const title = style.clean(map.title);
  const command = style.clean(`dias map delete ${map.ref} --confirm ${slug}`);

  if (confirm === undefined) {
    const planned = await deletePlan(ctx, map);
    const removes = contents(planned.removed);
    throw new DiasError(
      "confirmation_required",
      removes ? `Deleting ${title} removes ${removes}` : `Deleting ${title} can't be undone`,
      {
        // --yes is left for whoever asked the member: an agent can't delete by running what it was handed.
        hint: ctx.out.mode === "text" ? `Run: ${command}` : "Ask the member first. On a yes, run confirm_command with --yes",
        details: { planned, confirm_command: command },
      },
    );
  }
  if (confirm !== slug) {
    throw new DiasError("confirm_mismatch", `--confirm must be ${style.clean(slug)} to delete ${title}`);
  }
  if (!ctx.globals.yes) {
    if (!ctx.out.interactive) {
      throw new DiasError("confirmation_required", `Deleting ${title} needs --yes when there is no terminal`, {
        hint: "Add --yes once the member has agreed",
        details: { confirm_command: command },
      });
    }
    const holds = contents(map.counts);
    const agreed = await ctx.prompter.confirm(holds ? `Delete ${title} and its ${holds}?` : `Delete ${title}?`);
    if (!agreed) throw new DiasError("confirmation_required", "Nothing deleted");
  }

  const deleted = await ctx.api.deleteMap(map.id, slug);
  const focusCleared = await clearFocusIf(ctx, map.id);
  const message = `${title} deleted`;
  return {
    data: { deleted, focus_cleared: focusCleared },
    message,
    lines: [
      style.ok(message),
      ...(focusCleared ? [style.dim("No map in focus now. Run: dias map use <map>")] : []),
    ],
  };
}

export const mapCommands: CommandDef[] = [
  {
    path: ["map"],
    summary: "Show the map in focus",
    description: "The map in focus is the one dias adds to when a command names no map.",
    examples: ["dias map"],
    auth: true,
    run: runMap,
  },
  {
    path: ["map", "list"],
    summary: "List your maps",
    flags: [
      {
        name: "role",
        type: "string",
        description: "Only maps you own, or only maps you were invited to",
        choices: ROLES,
      },
    ],
    examples: ["dias map list", "dias map list --role owner"],
    auth: true,
    run: runList,
  },
  {
    path: ["map", "use"],
    summary: "Choose the map to add to",
    args: [MAP_ARG],
    examples: ["dias map use japan-trip", "dias map use @julian/japan-trip"],
    auth: true,
    run: runUse,
  },
  {
    path: ["map", "create"],
    summary: "Create a map",
    args: [TITLE_ARG],
    flags: [
      {
        name: "visibility",
        type: "string",
        description: "Who can see it (default: draft)",
        choices: VISIBILITIES,
      },
      USE_FLAG,
    ],
    examples: ['dias map create "Japan Trip" --use', 'dias map create "Coffee in Oslo" --visibility public'],
    auth: true,
    run: runCreate,
  },
  {
    path: ["map", "rename"],
    summary: "Rename a map",
    description: "A new title also changes the map's link and its @owner/slug.",
    args: [MAP_ARG, TITLE_ARG],
    examples: ['dias map rename japan-trip "Japan 2027"'],
    auth: true,
    run: runRename,
  },
  {
    path: ["map", "visibility"],
    summary: "Change who can see a map",
    args: [MAP_ARG, { name: "visibility", description: "draft, unlisted or public", required: true }],
    examples: ["dias map visibility japan-trip public"],
    auth: true,
    run: runVisibility,
  },
  {
    path: ["map", "duplicate"],
    summary: "Copy a map",
    args: [MAP_ARG],
    flags: [{ name: "title", type: "string", value: "<title>", description: "The copy's title" }, USE_FLAG],
    examples: ["dias map duplicate japan-trip", 'dias map duplicate japan-trip --title "Japan 2027" --use'],
    auth: true,
    run: runDuplicate,
  },
  {
    path: ["map", "show"],
    summary: "List the places on a map",
    args: [{ name: "map", description: "The map to show (default: the map in focus)" }],
    flags: [
      {
        name: "type",
        type: "string",
        value: "<type>",
        description: "Only places of one type",
        choices: ITEM_TYPES,
      },
      {
        name: "limit",
        type: "string",
        value: "<n>",
        description: `Places per page, 1 to ${API_LIMITS.itemsPage} (default: ${API_LIMITS.itemsPageDefault})`,
      },
      { name: "cursor", type: "string", value: "<cursor>", description: "The next page, from the last answer" },
    ],
    examples: ["dias map show", "dias map show japan-trip --type city"],
    auth: true,
    run: runShow,
  },
  {
    path: ["map", "delete"],
    summary: "Delete a map and everything on it",
    description:
      "Without --confirm, nothing is deleted: dias shows what would go. --confirm takes the map's slug. dias then asks once more, or needs --yes when there is no terminal.",
    args: [MAP_ARG],
    flags: [
      { name: "confirm", type: "string", value: "<slug>", description: "The map's slug, to confirm the delete" },
    ],
    examples: ["dias map delete japan-trip", "dias map delete japan-trip --confirm japan-trip"],
    auth: true,
    run: runDelete,
  },
];
