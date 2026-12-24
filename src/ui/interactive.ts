// The home screen: what `dias` on its own opens on a terminal. A header, then a
// prompt. A place name is searched and added to the map in focus; a line that
// starts with a slash runs a dias command.
import { addToMap } from "../commands/items.ts";
import { parseArgv } from "../commands/parse.ts";
import { candidateRef, candidateRow, type Candidate } from "../commands/places.ts";
import { plural } from "../commands/shared.ts";
import { API_LIMITS, type ApiMap } from "../contract/client-api.ts";
import { DiasError, isDiasError } from "../core/errors.ts";
import type { CommandContext, FocusedMap, Identity, PickOption } from "../core/types.ts";
import { openBrowser } from "../runtime/oauth.ts";
import { boxLines, headerLines, HOME_COMMANDS, shortcutLines, type HomeInfo } from "./home.ts";
import { LineBuffer, splitWords } from "./line.ts";
import { Screen } from "./screen.ts";
import { terminalFor } from "./term.ts";
import { Interrupted, pickList, readLine, withStatus } from "./widgets.ts";

interface State {
  signedIn: boolean;
  identity: Identity | null;
  focus: FocusedMap | null;
  /** The map in focus as the server last gave it. */
  map: ApiMap | null;
  history: string[];
}

const SEARCH_RESULTS = 8;
const SUGGESTIONS = 6;
/** Config key: how many places the map in focus had when dias last saw it. */
const PLACES_KEY = "focus_places";
/** How long the first header waits for a place count it has never seen. */
const HEADER_WAIT_MS = 700;
const QUIT_WORDS = new Set(["quit", "exit", "/quit", "/exit", "/q"]);

/** Help and error text names shell commands; in here the same command starts with a slash. */
function inHome(text: string): string {
  return text.replace(/\b(Run|Try|More|Next): dias /g, "$1: /");
}

export async function runInteractive(ctx: CommandContext): Promise<number> {
  const { rt, session, api, config } = ctx;
  const style = ctx.out.style;
  const term = terminalFor(rt);
  const screen = new Screen(term);
  const state: State = { signedIn: false, identity: null, focus: null, map: null, history: [] };
  /** Redraws the prompt while it is up. */
  let redraw: (() => void) | null = null;

  // The header is printed once, before anything is fetched, so the number of
  // places on the map in focus comes from the last time dias saw it.
  const placesSeen = (): number | null => {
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

  const say = (lines: string[]) => screen.commit(lines);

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

  /** The account and the map as the server has them now. Never fails: the header just stays as it is. */
  const refresh = async () => {
    try {
      if (!state.signedIn) return;
      const me = await identity();
      state.focus ??= config.focus(session.server, me.id);
      if (!state.focus) return;
      const focus = state.focus;
      try {
        const map = await api.map(focus.map_id);
        if (state.focus?.map_id !== map.id) return;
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
      redraw?.();
    }
  };

  const setFocus = (me: Identity, map: ApiMap) => {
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

  const suggestions = (word: string): { name: string; summary: string }[] => {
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
    let at = state.history.length;
    let draft = "";

    const placeholder = () => {
      if (!state.signedIn) return "Press Enter to sign in";
      if (!state.focus) return "Press Enter to pick a map";
      return `Add a place to ${title()}`;
    };

    /** The command word being typed, when the line is still only that. */
    const commandWord = () => (/^\/\S*$/.test(buffer.text) ? buffer.text.slice(1) : null);

    const below = (): string[] => {
      const word = commandWord();
      if (word !== null) {
        const matches = suggestions(word).slice(0, SUGGESTIONS);
        if (matches.length === 0) return [style.dim("  No command starts with that")];
        return style.table(matches.map((command) => [`  /${command.name}`, style.dim(command.summary)]));
      }
      if (help) return shortcutLines(style);
      return [style.dim(note ?? "? for shortcuts")];
    };

    const draw = () => {
      const columns = term.columns();
      const { visible, cursorCol } = buffer.view(columns - 3);
      screen.render(boxLines(style, columns, { visible, cursorCol, placeholder: placeholder(), below: below() }));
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
            let text = buffer.text.trim();
            const word = commandWord();
            if (word !== null) {
              // `/sh` and Enter runs `/show`.
              const matches = suggestions(word);
              const first = matches[0];
              if (first && !matches.some((command) => command.name === word)) text = `/${first.name}`;
            }
            return finish(text);
          }
          case "tab": {
            const word = commandWord();
            const first = word === null ? undefined : suggestions(word)[0];
            if (first) buffer.set(`/${first.name} `);
            return draw();
          }
          case "escape":
            if (!empty) buffer.set("");
            else if (help) help = false;
            else return finish(null);
            note = null;
            return draw();
          case "ctrl-c":
            if (empty) return finish(null);
            buffer.set("");
            note = "Ctrl-C again to leave";
            return draw();
          case "ctrl-d":
            if (empty) return finish(null);
            return;
          case "up":
          case "down": {
            if (state.history.length === 0) return;
            if (at === state.history.length) draft = buffer.text;
            at = Math.min(state.history.length, Math.max(0, at + (key.name === "up" ? -1 : 1)));
            buffer.set(at === state.history.length ? draft : (state.history[at] ?? ""));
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
  const untilInterrupted = async <T>(work: Promise<T>): Promise<T> => {
    let interrupt: (error: Interrupted) => void = () => {};
    const interrupted = new Promise<never>((_, reject) => {
      interrupt = reject;
    });
    const offKey = term.onKey((key) => {
      if (key.name === "ctrl-c") interrupt(new Interrupted());
    });
    work.catch(() => {});
    try {
      return await Promise.race([work, interrupted]);
    } finally {
      offKey();
    }
  };

  const status = <T>(text: string, work: Promise<T>) => withStatus(term, screen, style, text, work);

  /** Runs a dias command line and prints what it returns. */
  const run = async (argv: string[]) => {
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
    // A context of its own: the command's `--map` and `--yes` end with it.
    const child: CommandContext = {
      ...ctx,
      globals: { ...ctx.globals, map: parsed.globals.map, yes: parsed.globals.yes },
    };
    const result = await untilInterrupted(def.run(child, input));
    return { def, result };
  };

  const print = (lines: string[]) => say(lines.map(inHome));

  const chooseMap = async () => {
    needSignIn();
    const me = await identity();
    const maps = await status("Loading your maps…", api.maps());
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
    say([style.ok(`Now adding to ${style.clean(map.title)}`)]);
  };

  const signIn = async () => {
    const done = await run(["login"]);
    if (done) say([style.ok(done.result.message)]);
    await loadLocal();
    if (state.signedIn && !state.focus) await chooseMap();
  };

  const openMap = async () => {
    needSignIn();
    if (!state.focus) throw new DiasError("no_focused_map", "No map in focus");
    const map = state.map ?? (await status("Opening…", api.map(state.focus.map_id)));
    openBrowser(rt, map.url);
    say([style.ok(`Opened ${style.clean(map.title)}`), style.dim(style.clean(map.url))]);
  };

  const command = async (line: string) => {
    const words = splitWords(line);
    if (words.length === 0) return;
    if (words.length === 1) {
      const word = words[0];
      if (word === "map") return chooseMap();
      if (word === "open") return openMap();
      if (word === "login") return signIn();
      if (word === "show") words.splice(0, 1, "map", "show");
    }
    const done = await run(words);
    if (done) print(done.result.lines ?? [done.result.message]);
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
      state.map = { ...map, counts: { ...map.counts, items: map.counts.items + 1 } };
      rememberPlaces(state.map);
      return say([style.ok(`${name} added to ${on}`)]);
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
      state.history.push(text);
      say([style.dim(">") + " " + style.clean(text)]);
      if (text.startsWith("/")) await command(text.slice(1));
      else await place(text);
    }
    say([""]);
    return true;
  };

  const report = (error: unknown) => {
    if (!isDiasError(error)) {
      ctx.out.debug(error instanceof Error ? (error.stack ?? error.message) : String(error));
      return say(["Something went wrong in dias", style.dim("Run dias with --debug and report it"), ""]);
    }
    const hint =
      error.code === "not_signed_in" ? "Type /login" : error.code === "no_focused_map" ? "Type /map" : error.hint;
    say([style.clean(error.message), ...(hint ? [style.dim(inHome(style.clean(hint)))] : []), ""]);
  };

  // -------------------------------------------------------------------------

  // An exit that skips the code below (a signal, a crash) still gives the terminal back.
  const restore = () => term.restore();
  process.once("exit", restore);
  term.acquire();
  try {
    await loadLocal();
    // A token from the environment names no account until the server is asked.
    if (state.signedIn && !state.identity) {
      await status("Checking your token…", identity()).catch((error: unknown) => {
        if (error instanceof Interrupted) throw error;
      });
      await loadLocal();
    }
    const fresh = refresh();
    // The first time a map is in focus there is no count to show yet: give the server a moment.
    if (state.focus && placesSeen() === null) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([fresh, new Promise((resolve) => (timer = setTimeout(resolve, HEADER_WAIT_MS)))]);
      clearTimeout(timer);
    }
    say([...headerLines(style, term.columns(), info()), ""]);
    for (;;) {
      const text = await prompt();
      if (text === null) break;
      screen.clear();
      try {
        if (!(await handle(text))) break;
      } catch (error) {
        if (error instanceof Interrupted) break;
        screen.clear();
        report(error);
      }
      await loadLocal();
    }
  } finally {
    screen.clear();
    term.release();
    process.off("exit", restore);
  }
  return 0;
}
