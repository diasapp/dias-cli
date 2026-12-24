// The home screen: what `dias` on its own opens on a terminal. A header, then a
// prompt. A place name is searched and added to the map in focus; a line that
// starts with a slash runs a dias command.
import { addToMap } from "../commands/items.ts";
import { parseArgv } from "../commands/parse.ts";
import { candidateRef, candidateRow, type Candidate } from "../commands/places.ts";
import { plural } from "../commands/shared.ts";
import { API_LIMITS, type ApiMap } from "../contract/client-api.ts";
import { DiasError, isDiasError } from "../core/errors.ts";
import type { CommandContext, FocusedMap, Identity, Output, PickOption, Prompter } from "../core/types.ts";
import { hideSecrets } from "../output/mode.ts";
import { openBrowser } from "../runtime/oauth.ts";
import { boxLines, headerLines, HOME_COMMANDS, INDENT, menuLines, shortcutLines, type HomeInfo, type MenuRow } from "./home.ts";
import { LineBuffer, splitWords } from "./line.ts";
import { secretLabel } from "./prompt.ts";
import { Screen } from "./screen.ts";
import { terminalFor } from "./term.ts";
import { confirmLine, Interrupted, pickList, readLine, withStatus } from "./widgets.ts";

interface State {
  signedIn: boolean;
  identity: Identity | null;
  focus: FocusedMap | null;
  /** The map in focus as the server last gave it. */
  map: ApiMap | null;
  history: string[];
}

const SEARCH_RESULTS = 8;
/** The most commands the `/` list shows at once. */
const MENU_ROWS = 8;
/** The empty columns on both sides of the home screen. */
const MARGIN = 2;
/** Config key: how many places the map in focus had when dias last saw it. */
const PLACES_KEY = "focus_places";
const QUIT_WORDS = new Set(["quit", "exit", "/quit", "/exit", "/q"]);

/** Help and error text names shell commands; in here the same command starts with a slash. */
function inHome(text: string): string {
  return text.replace(/\b(Run|Try|More|Next|Usage|Did you mean): dias /g, "$1: /");
}

/**
 * The command a hint names, as a line for the box: `Did you mean: dias help` is `/help`.
 * A hint with a blank to fill (`--at <lat,lng>`) stops before it. Null = the hint names no command.
 */
export function offered(hint: string): string | null {
  const named = /^(?:Run|Try|Usage|Did you mean): dias (\S.*)$/.exec(hint) ?? /^Type \/(\S.*)$/.exec(hint);
  if (!named) return null;
  const line = named[1] ?? "";
  // A blank starts a word outside quotes: a `<` or `[` inside a quoted name is part of the name.
  let quoted = false;
  let blank = -1;
  for (let index = 0; index < line.length && blank === -1; index += 1) {
    const char = line[index];
    if (char === '"') quoted = !quoted;
    else if (!quoted && (char === "<" || char === "[") && (index === 0 || line[index - 1] === " ")) blank = index;
  }
  return `/${blank === -1 ? line : line.slice(0, blank)}`;
}

export async function runInteractive(ctx: CommandContext): Promise<number> {
  const { rt, session, api, config } = ctx;
  const style = ctx.out.style;
  const term = terminalFor(rt);
  const screen = new Screen(term, { margin: MARGIN });
  const state: State = { signedIn: false, identity: null, focus: null, map: null, history: [] };
  /** Redraws the prompt while it is up. */
  let redraw: (() => void) | null = null;
  /** A command line the box offers in grey after an error named it: Right or Tab fills it in. */
  let offer: string | null = null;

  // The header is printed before anything is fetched, so the number of places
  // on the map in focus comes from the last time dias saw it.
  const placesSeen =(): number | null => {
    if (state.map) return state.map.counts.items;
    const seen = config.get<{ map_id?: unknown; places?: unknown }>(PLACES_KEY);
    return seen && seen.map_id === state.focus?.map_id && typeof seen.places === "number" ? seen.places : null;
  };
  const rememberPlaces = (map: ApiMap) => {
    const seen = config.get<{ map_id?: unknown; places?: unknown }>(PLACES_KEY);
    if (seen?.map_id === map.id && seen.places === map.counts.items) return;
    config.set(PLACES_KEY, { map_id: map.id, places: map.counts.items });
  };

  const info = (): HomeInfo => {
    const places = placesSeen();
    return {
      version: rt.version,
      signedIn: state.signedIn,
      username: state.identity?.username ?? null,
      map: state.focus
        ? { title: state.map?.title ?? state.focus.title, detail: places === null ? null : plural(places, "place") }
        : null,
    };
  };

  const title = () => style.clean(state.map?.title ?? state.focus?.title ?? "");

  /** Lines that stay, as text: under the marker column. */
  const say = (lines: string[]) =>
    screen.commit(lines.flatMap((line) => line.split(/\r?\n/)).map((line) => (line === "" ? "" : INDENT + line)));
  /** A line that stays with a star in the marker column: something was done. */
  const done = (text: string) => screen.commit([style.ok(text)]);
  /** One empty line between one turn and the next, never two. */
  const gap = () => {
    if (!screen.endsBlank) screen.commit([""]);
  };

  // -------------------------------------------------------------------------
  // The header. It stays where it was printed, and is rewritten there for as
  // long as it is still on screen, so it always names the account and the map.
  // -------------------------------------------------------------------------

  let headerCount = 0;
  let shown = "";
  let shownAccount = "";
  /** A finished sign-in's lines (its link, its code), as places in what the screen remembers: [from, to). */
  let transcript: [number, number] | null = null;

  const headerKey = () => JSON.stringify(info());
  const accountKey = () => `${state.signedIn}:${state.identity?.id ?? ""}`;
  const header = () => headerLines(style, screen.columns(), info());

  const printHeader = () => {
    gap();
    // --debug writes past the screen, so what is above can't be found again.
    if (!ctx.globals.debug) screen.mark();
    const lines = header();
    headerCount = lines.length;
    shown = headerKey();
    shownAccount = accountKey();
    screen.commit(lines);
  };

  /** Brings the header up to date: where it stands while it is on screen, as a new one when the account changed. */
  const syncHeader = () => {
    const drop = transcript;
    transcript = null;
    if (headerKey() === shown && !drop) return;
    const lines = header();
    const count = headerCount;
    const rewritten = screen.rewrite((kept) => {
      const rest = drop ? [...kept.slice(count, drop[0]), ...kept.slice(drop[1])] : kept.slice(count);
      return [...lines, ...rest];
    });
    if (rewritten) {
      headerCount = lines.length;
      shown = headerKey();
      shownAccount = accountKey();
    } else if (accountKey() !== shownAccount) printHeader();
  };

  /** What is known without the network: the account and the map in focus. */
  const loadLocal = async () => {
    try {
      state.signedIn = (await session.source()) !== null;
      const stored = state.signedIn ? await session.storedIdentity() : null;
      // A token from the environment has no stored account: keep the one already looked up.
      if (!state.signedIn || stored) state.identity = stored;
    } catch {
      // An unusable DIAS_TOKEN: the first request will say so.
      state.signedIn = true;
    }
    state.focus = state.identity ? config.focus(session.server, state.identity.id) : null;
    if (state.map && state.map.id !== state.focus?.map_id) state.map = null;
  };

  const identity = async (): Promise<Identity> => {
    state.identity ??= await api.me();
    return state.identity;
  };

  /** Counts what this screen did to the map in focus (an add, a command, a switch). */
  let mapChanges = 0;

  /** The account and the map as the server has them now. Never fails: the header just stays as it is. */
  // It may land at any time, so the header is only brought up to date while the prompt is up.
  const refresh = async () => {
    try {
      if (!state.signedIn) return;
      const me = await identity();
      state.focus ??= config.focus(session.server, me.id);
      if (!state.focus) return;
      const focus = state.focus;
      const asked = mapChanges;
      try {
        const map = await api.map(focus.map_id);
        // An answer that was on its way while the map changed here is older than what is shown.
        if (state.focus?.map_id !== map.id || asked !== mapChanges) return;
        state.map = map;
        rememberPlaces(map);
        if (map.title !== focus.title || map.ref !== focus.ref) setFocus(me, map);
      } catch (error) {
        if (isDiasError(error) && error.code === "not_found" && state.focus?.map_id === focus.map_id) {
          config.clearFocus(session.server, me.id);
          state.focus = null;
          state.map = null;
        }
      }
    } catch {
      // Offline, or the sign-in has ended: the next thing the member does reports it.
    } finally {
      if (redraw) {
        syncHeader();
        redraw();
      }
    }
  };

  const setFocus = (me: Identity, map: ApiMap) => {
    mapChanges += 1;
    state.focus = { map_id: map.id, ref: map.ref, title: map.title };
    state.map = map;
    config.setFocus(session.server, me.id, state.focus);
    rememberPlaces(map);
  };

  const needSignIn = () => {
    if (!state.signedIn) throw new DiasError("not_signed_in", "Not signed in");
  };

  // -------------------------------------------------------------------------
  // The prompt
  // -------------------------------------------------------------------------

  const suggestions = (word: string): MenuRow[] => {
    const home = HOME_COMMANDS.filter((command) => !command.when || (command.when === "in") === state.signedIn);
    const seen = new Set([...HOME_COMMANDS.map((command) => command.name)]);
    const rest = ctx.commands
      .filter((def) => !def.hidden && def.path.length === 1 && !seen.has(def.path[0] ?? ""))
      .map((def) => ({ name: def.path[0] ?? "", summary: def.summary }));
    return [...home, ...rest].filter((command) => command.name.startsWith(word.toLowerCase()));
  };

  /** A typed line, trimmed. Null = leave. */
  const prompt = (): Promise<string | null> => {
    const buffer = new LineBuffer(300);
    let note: string | null = null;
    let help = false;
    /** The row of the `/` list that Enter runs. */
    let chosen = 0;
    let at = state.history.length;
    let draft = "";

    const placeholder = () => {
      if (!state.signedIn) return "Press Enter to sign in";
      if (!state.focus) return "Press Enter to pick a map";
      return `Search for a place to add to ${title()}`;
    };

    /** What Right or Tab would make of the line: the offered command, or the chosen row of the `/` list. Null = nothing. */
    const filled = (): string | null => {
      if (buffer.text === "") return offer;
      if (buffer.cursor < buffer.text.length) return null;
      const pick = menu()?.[chosen];
      if (!pick) return null;
      const whole = `/${pick.name}`;
      // Typed capitals stay as typed until the line is filled in.
      return whole.length > buffer.text.length ? whole : null;
    };

    /** The grey text after what is typed. */
    const ghost = (): string => {
      const whole = filled();
      if (whole !== null) return whole.slice(buffer.text.length);
      return buffer.text === "" ? placeholder() : "";
    };

    const fill = (): boolean => {
      const whole = filled();
      if (whole === null) return false;
      // An offered line is ready to run or to finish; a command word gets the space its arguments follow.
      buffer.set(buffer.text === "" ? whole : `${whole} `);
      offer = null;
      note = null;
      chosen = 0;
      return true;
    };

    /** The command word being typed, when the line is still only that. */
    const commandWord = () => (/^\/\S*$/.test(buffer.text) ? buffer.text.slice(1) : null);

    /** The commands the typed word matches. Null = the line is not a command word. */
    const menu = (): MenuRow[] | null => {
      const word = commandWord();
      return word === null ? null : suggestions(word);
    };

    /** A changed word starts the list over: on the command it names, or on the first. */
    const resetChosen = () => {
      const word = commandWord();
      chosen = word === null ? 0 : Math.max(0, suggestions(word).findIndex((command) => command.name === word.toLowerCase()));
    };

    const below = (room: number): string[] => {
      const matches = menu();
      if (matches !== null) {
        if (matches.length === 0) return [INDENT + style.dim("No command starts with that")];
        return menuLines(style, matches, chosen, Math.min(MENU_ROWS, room));
      }
      if (help) return shortcutLines(style).slice(0, room);
      const hint = buffer.text === "" && offer !== null ? "→ to fill it in" : "? for shortcuts";
      return [INDENT + style.dim(note ?? hint)].slice(0, room);
    };

    const draw = () => {
      const columns = screen.columns();
      const { visible, cursorCol } = buffer.view(columns - 3);
      // A frame taller than the window scrolls and can't be repainted from its top.
      const under = below(Math.max(0, term.rows() - 4));
      screen.render({ lines: boxLines(style, columns, { visible, cursorCol, ghost: ghost(), below: under }) });
    };

    return new Promise((resolve) => {
      const finish = (value: string | null) => {
        offKey();
        offResize();
        redraw = null;
        resolve(value);
      };
      const offResize = term.onResize(draw);
      const offKey = term.onKey((key) => {
        const empty = buffer.text === "";
        switch (key.name) {
          case "enter": {
            // `/sh` and Enter runs `/show`: the chosen row of the list.
            const pick = menu()?.[chosen];
            return finish(pick ? `/${pick.name}` : buffer.text.trim());
          }
          case "tab": {
            if (fill()) return draw();
            const pick = menu()?.[chosen];
            if (pick) buffer.set(`/${pick.name} `);
            chosen = 0;
            return draw();
          }
          case "right":
            if (fill()) return draw();
            if (buffer.edit(key)) draw();
            return;
          case "escape":
            if (!empty) buffer.set("");
            else if (offer !== null) offer = null;
            else if (help) help = false;
            else return finish(null);
            note = null;
            chosen = 0;
            at = state.history.length;
            return draw();
          case "ctrl-c":
            if (empty) return finish(null);
            buffer.set("");
            note = "Ctrl-C again to leave";
            chosen = 0;
            at = state.history.length;
            return draw();
          case "ctrl-d":
            if (empty) return finish(null);
            return;
          case "up":
          case "down": {
            // In the `/` list the arrows move through the commands, unless the line came from the history.
            const matches = at === state.history.length ? menu() : null;
            if (matches !== null) {
              if (matches.length === 0) return;
              chosen = (chosen + (key.name === "up" ? -1 : 1) + matches.length) % matches.length;
              return draw();
            }
            if (state.history.length === 0) return;
            if (at === state.history.length) draft = buffer.text;
            at = Math.min(state.history.length, Math.max(0, at + (key.name === "up" ? -1 : 1)));
            buffer.set(at === state.history.length ? draft : (state.history[at] ?? ""));
            resetChosen();
            return draw();
          }
          default:
            if (key.name === "char" && key.text === "?" && empty) {
              help = !help;
              return draw();
            }
            if (buffer.edit(key)) {
              note = null;
              help = false;
              // Typing something else turns the offer down.
              if (buffer.text !== "") offer = null;
              // A recalled line that is changed is a typed line again.
              if (key.name === "char" || key.name === "paste" || key.name === "backspace" || key.name === "delete") {
                at = state.history.length;
              }
              resetChosen();
              draw();
            }
        }
      });
      redraw = draw;
      draw();
    });
  };

  // -------------------------------------------------------------------------
  // What a line does
  // -------------------------------------------------------------------------

  /** Ctrl-C while a command runs leaves the home screen. */
  const untilInterrupted = async <T>(start: () => Promise<T>): Promise<T> => {
    let interrupt: (error: Interrupted) => void = () => {};
    const interrupted = new Promise<never>((_, reject) => {
      interrupt = reject;
    });
    // Listening before the command starts: a prompt it opens straight away must end up above this.
    const offKey = term.onKey((key) => {
      if (key.name === "ctrl-c") interrupt(new Interrupted());
    });
    interrupted.catch(() => {});
    let work: Promise<T>;
    try {
      work = start();
    } catch (error) {
      offKey();
      throw error;
    }
    work.catch(() => {});
    try {
      return await Promise.race([work, interrupted]);
    } finally {
      offKey();
    }
  };

  const status = <T>(text: string, work: Promise<T>) => withStatus(term, screen, style, text, work);

  // While the home screen is up, everything that is said or asked goes through its
  // one screen, the runtime's own warnings included (they reach `ctx.out` by name),
  // so the screen always knows what is on it.
  const plainOut = { progress: ctx.out.progress, warn: ctx.out.warn, notice: ctx.out.notice, hold: ctx.out.hold };
  const routeOut = () =>
    Object.assign(ctx.out, {
      progress: (line: string) => say([style.dim(line)]),
      warn: (line: string) => say([line]),
      notice: (line: string) => say([line]),
      hold: (lines: string[]) => {
        say(lines);
        return () => {};
      },
    } satisfies Pick<Output, "progress" | "warn" | "notice" | "hold">);
  const homePrompter: Prompter = {
    confirm: (question) => confirmLine(term, screen, style, question),
    pick: (pickTitle, options) => pickList(term, screen, { title: pickTitle, options, style }),
    input: (label) => readLine(term, screen, style, label, { mask: secretLabel(label) }),
  };

  /** Runs a dias command line and returns what it gives back. */
  const run = async (argv: string[], through: { out?: Output; prompter?: Prompter } = {}) => {
    const parsed = parseArgv(argv, ctx.commands);
    let def = parsed.command;
    let input = parsed.input;
    if (parsed.version) def = ctx.commands.find((command) => command.path.join(" ") === "version") ?? null;
    if (parsed.help || !def) {
      input = { args: [...(parsed.command?.path ?? [])], flags: {} };
      def = ctx.commands.find((command) => command.path.join(" ") === "help") ?? null;
    }
    if (!def) return;
    if (def.auth) needSignIn();
    // A context of its own: the command's `--map` and `--yes` end with it. Its lines
    // are printed inside the margin and the marker column, so it has that much less room.
    const stdout: typeof rt.stdout = Object.create(rt.stdout, {
      columns: { get: () => screen.columns() - INDENT.length },
    });
    const child: CommandContext = {
      ...ctx,
      rt: { ...rt, stdout },
      out: through.out ?? ctx.out,
      prompter: through.prompter ?? homePrompter,
      globals: { ...ctx.globals, map: parsed.globals.map, yes: parsed.globals.yes },
    };
    const chosen = def;
    const result = await untilInterrupted(() => chosen.run(child, input));
    return { def, result };
  };

  const print = (lines: string[]) => say(lines.map(inHome));

  const chooseMap = async () => {
    needSignIn();
    const [me, maps] = await status("Loading your maps…", Promise.all([identity(), api.maps()]));
    const options: PickOption[] = maps.map((map) => ({
      label: map.title,
      detail: [map.role === "owner" ? "" : `@${map.owner.username}`, plural(map.counts.items, "place"), map.visibility]
        .filter(Boolean)
        .join(" · "),
    }));
    options.push({ label: "New map…" });
    const current = maps.findIndex((map) => map.id === state.focus?.map_id);
    const choice = await pickList(term, screen, {
      title: "Add places to",
      options,
      style,
      initial: Math.max(0, current),
    });
    if (choice === null) return;
    let map = maps[choice];
    if (!map) {
      const name = await readLine(term, screen, style, "Map title");
      if (!name) return;
      map = (await status("Making the map…", api.createMap({ title: name }))).map;
    }
    setFocus(me, map);
    done(`Now adding to ${style.clean(map.title)}`);
  };

  const signIn = async () => {
    // The sign-in link is on screen only while it may be needed: once the browser has answered it goes.
    let link: string[] = [];
    const pasted: { lines: [number, number] | null } = { lines: null };
    const showLink = () => {
      if (link.length > 0) screen.render({ lines: link.map((line) => (line === "" ? "" : INDENT + line)), wrap: true });
    };
    const out: Output = {
      ...ctx.out,
      hold: (lines) => {
        link = lines;
        showLink();
        return () => {};
      },
    };
    // A code has to be pasted next to its link, so there the link stays until the sign-in is done.
    const prompter: Prompter = {
      ...homePrompter,
      input: async (label) => {
        const lines = link;
        link = [];
        const at = screen.marked;
        if (lines.length > 0) say([...lines, ""]);
        const value = await homePrompter.input(label);
        const end = screen.marked;
        if (at !== null && end !== null) pasted.lines = [at, end];
        return value;
      },
    };
    const offResize = term.onResize(showLink);
    let signedIn: Awaited<ReturnType<typeof run>>;
    try {
      signedIn = await run(["login"], { out, prompter });
    } finally {
      offResize();
      link = [];
      screen.clear();
    }
    const to = screen.marked;
    await loadLocal();
    if (!signedIn || !state.signedIn) return;
    // The old header has scrolled away: a new one, which the map picked next fills in.
    if (to === null) printHeader();
    else transcript = pasted.lines;
    done(style.clean(signedIn.result.message));
    // Before the map list: a long one would push the header and the link out of reach.
    syncHeader();
    if (!state.focus) await chooseMap();
  };

  const openMap = async () => {
    needSignIn();
    if (!state.focus) throw new DiasError("no_focused_map", "No map in focus");
    const map = state.map ?? (await status("Opening…", api.map(state.focus.map_id)));
    openBrowser(rt, map.url);
    done(`Opened ${style.clean(map.title)}`);
    say([style.dim(style.clean(map.url))]);
  };

  const command = async (line: string) => {
    const words = splitWords(line);
    if (words.length === 0) return;
    if (words.length === 1) {
      const word = words[0];
      if (word === "map") return chooseMap();
      if (word === "open") return openMap();
      if (word === "login") return signIn();
    }
    if (words[0] === "show") words.splice(0, 1, "map", "show");
    // The terminal is the home screen's: a command reading stdin would wait on it for ever.
    if (words.includes("-")) throw new DiasError("usage", "There is no stdin to read in here", { hint: "Use --file <file>" });
    try {
      const ran = await run(words);
      if (ran) print(ran.result.lines ?? [style.clean(ran.result.message)]);
    } finally {
      // The command may have renamed, switched or removed the map: ask again.
      mapChanges += 1;
      state.map = null;
    }
  };

  const place = async (query: string) => {
    needSignIn();
    if (!state.focus) await chooseMap();
    const focus = state.focus;
    if (!focus) return;
    if (query.length < API_LIMITS.queryMinLength) return say([style.dim("Type at least 2 characters")]);
    if (query.length > API_LIMITS.queryMaxLength) return say([style.dim("That is too long for a place name")]);
    const shown = style.clean(query);

    const found = await status("Searching…", api.search({ q: query, limit: SEARCH_RESULTS }));
    let candidates: Candidate[] = found.results;
    let external = false;
    let attribution: string | undefined;
    const searchMore = async () => {
      const more = await status("Searching more places…", api.search({ q: query, limit: SEARCH_RESULTS, external: true }));
      candidates = more.external ?? [];
      attribution = more.attribution;
      external = true;
    };
    if (candidates.length === 0) await searchMore();

    let picked: Candidate | undefined;
    while (!picked) {
      if (candidates.length === 0) return say([`No place matches "${shown}"`]);
      const options: PickOption[] = candidates.map((candidate) => {
        const row = candidateRow(style, candidate);
        return { label: row.label, detail: row.detail };
      });
      if (!external) options.push({ label: "More places…", detail: "Look beyond the Dias catalog" });
      const choice = await pickList(term, screen, {
        title: `Add to ${title()}`,
        options,
        style,
        hint: "↑↓ to move · Enter to add · Esc to cancel",
        ...(attribution ? { footer: attribution } : {}),
      });
      if (choice === null) return say([style.dim("Nothing added")]);
      picked = candidates[choice];
      if (!picked) await searchMore();
    }

    const name = candidateRow(style, picked).label;
    const map = state.map ?? (await status(`Adding ${name}…`, api.map(focus.map_id)));
    const outcome = await status(`Adding ${name}…`, addToMap(ctx, map, [{ ref: candidateRef(picked) }]));
    const item = outcome.data.items[0];
    const on = style.clean(map.title);
    if (item?.status === "added") {
      mapChanges += 1;
      state.map = { ...map, counts: { ...map.counts, items: map.counts.items + 1 } };
      rememberPlaces(state.map);
      return done(`${name} added to ${on}`);
    }
    if (item?.status === "already_on_map") return say([`${name} is already on ${on}`]);
    if (item?.status === "not_found") return say([`Dias can't find ${name} any more`]);
    say([style.clean(item?.error?.message ?? `${name} was not added`)]);
  };

  /** False = leave. */
  const handle = async (text: string): Promise<boolean> => {
    if (text === "") {
      if (!state.signedIn) await signIn();
      else if (!state.focus) await chooseMap();
      else return true;
    } else if (QUIT_WORDS.has(text.toLowerCase())) {
      return false;
    } else {
      // A token typed here by mistake is not repeated, on screen or in the history.
      const typed = hideSecrets(text);
      state.history.push(typed);
      // What was typed, then room before what it leads to.
      screen.commit([style.dim(">") + " " + style.clean(typed), ""]);
      if (text.startsWith("/")) await command(text.slice(1));
      // A token is not a place: it is not sent as a search.
      else if (typed !== text) say(["That looks like a token, so it was not searched for"]);
      else await place(text);
    }
    gap();
    return true;
  };

  const report = (error: unknown) => {
    if (!isDiasError(error)) {
      ctx.out.debug(error instanceof Error ? (error.stack ?? error.message) : String(error));
      say(["Something went wrong in dias", style.dim("Run dias with --debug and report it")]);
      return gap();
    }
    const hint =
      error.code === "not_signed_in" ? "Type /login" : error.code === "no_focused_map" ? "Type /map" : error.hint;
    const safe = hint ? style.clean(hideSecrets(hint)) : "";
    // A hint that names a command goes into the box, ready to fill in; any other is a line of its own.
    offer = offered(safe);
    say([style.clean(hideSecrets(error.message)), ...(safe && offer === null ? [style.dim(inHome(safe))] : [])]);
    gap();
  };

  // -------------------------------------------------------------------------

  // An exit that skips the code below (a signal, a crash) still gives the terminal back.
  const restore = () => term.restore();
  process.once("exit", restore);
  term.acquire();
  routeOut();
  try {
    await loadLocal();
    // A token from the environment names no account until the server is asked.
    if (state.signedIn && !state.identity) {
      await status("Checking your token…", identity()).catch((error: unknown) => {
        if (error instanceof Interrupted) throw error;
      });
      await loadLocal();
    }
    printHeader();
    // What the server says now reaches the header when it lands.
    void refresh();
    for (;;) {
      const text = await prompt();
      if (text === null) break;
      offer = null;
      screen.clear();
      try {
        if (!(await handle(text))) break;
      } catch (error) {
        if (error instanceof Interrupted) break;
        screen.clear();
        report(error);
      }
      await loadLocal();
      syncHeader();
      if (state.signedIn && state.focus && !state.map) void refresh();
    }
  } catch (error) {
    // Ctrl-C during a wait before the prompt is up.
    if (!(error instanceof Interrupted)) throw error;
  } finally {
    Object.assign(ctx.out, plainOut);
    screen.clear();
    term.release();
    process.off("exit", restore);
  }
  return 0;
}
