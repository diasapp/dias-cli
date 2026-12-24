import { DEFAULT_SERVER } from "../core/endpoints.ts";
import { DiasError, isDiasError } from "../core/errors.ts";
import type { CommandContext, CommandDef, CommandInput, CommandResult, Identity } from "../core/types.ts";
import { installChannel, upgradeHint } from "../runtime/channel.ts";
import { isOlder } from "../runtime/update.ts";
import { currentIdentity, forgetIdentity, joinDot } from "./shared.ts";

/** `status` and `version` answer without the server when it takes longer than this. */
const SERVER_TIMEOUT_MS = 3000;

/** What `work` gives, or undefined when it takes longer than `limitMs`. */
async function within<T>(limitMs: number, work: Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), limitMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function publicUser(user: Identity) {
  return { id: user.id, username: user.username, display_name: user.display_name };
}

async function readAll(stream: NodeJS.ReadStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function readToken(ctx: CommandContext): Promise<string> {
  let token = "";
  if (!ctx.rt.stdin.isTTY) token = await readAll(ctx.rt.stdin);
  else if (ctx.out.interactive) {
    const typed = await ctx.prompter.input("Personal access token");
    if (typed === null) throw new DiasError("not_signed_in", "Sign-in cancelled");
    token = typed.trim();
  }
  if (!token) throw new DiasError("usage", "No token on stdin", { hint: "Run: dias login --with-token < token.txt" });
  return token;
}

async function readCode(ctx: CommandContext): Promise<string | null> {
  if (ctx.out.interactive) return ctx.prompter.input("Code");
  throw new DiasError("not_signed_in", "This sign-in needs a terminal", {
    hint: "Set DIAS_TOKEN to a personal access token instead",
  });
}

async function login(ctx: CommandContext, input: CommandInput): Promise<CommandResult> {
  const { session, out } = ctx;
  const withToken = input.flags["with-token"] === true;
  let takeBack: ReturnType<typeof out.hold> = () => {};
  const user = withToken
    ? await session.signInWithToken(await readToken(ctx))
    : await session.signIn({
        noBrowser: input.flags["no-browser"] === true,
        onUrl(url, flow) {
          takeBack = out.hold([
            flow === "loopback"
              ? "Opening your browser to sign in. If it doesn't open, go to:"
              : "Open this link, approve, then paste the code here:",
            url,
          ]);
        },
        async readCode() {
          const code = await readCode(ctx);
          // The prompt leaves one row, with the code masked.
          if (code !== null) takeBack(1);
          return code;
        },
      });
  takeBack();
  forgetIdentity(ctx);
  if ((await session.source()) === "env") out.warn("DIAS_TOKEN is set, so commands use it instead of this sign-in");

  const lines = [out.style.ok(`Signed in as @${out.style.clean(user.username)}`)];
  if (!ctx.config.focus(session.server, user.id)) lines.push(out.style.dim("Next: dias map list"));
  return {
    data: { user: publicUser(user), token_source: withToken ? "pat" : "oauth" },
    message: `Signed in as @${user.username}`,
    lines,
  };
}

async function logout(ctx: CommandContext): Promise<CommandResult> {
  const { cleared, revoked, envTokenRemains } = await ctx.session.signOut();
  forgetIdentity(ctx);
  const { style } = ctx.out;
  const lines: string[] = [];
  let message: string;
  if (revoked === false) {
    message = "Signed out here. Couldn't revoke on the server: revoke it in Settings, Connected apps";
    lines.push(message);
  } else if (!cleared && !envTokenRemains) {
    message = "Not signed in";
    lines.push(message);
  } else {
    message = "Signed out";
    lines.push(style.ok(message));
  }
  if (envTokenRemains) {
    const note = "DIAS_TOKEN is still set: revoke that token in Dias Settings to end it";
    message = joinDot([message, note]);
    lines.push(note);
  }
  return { data: { cleared, revoked, env_token_remains: envTokenRemains }, message, lines };
}

async function whoami(ctx: CommandContext): Promise<CommandResult> {
  const user = await ctx.api.me();
  const { style } = ctx.out;
  const name = user.display_name ? style.clean(user.display_name) : "";
  const handle = style.bold(`@${style.clean(user.username)}`);
  return {
    data: { user },
    message: `@${user.username}`,
    lines: [name ? `${handle} ${style.dim(name)}` : handle],
  };
}

const SIGN_IN_EXPIRED = "Sign-in expired. Run: dias login";

type SessionState = "active" | "expired" | "unverified";

/** Asks the server whether the stored sign-in still works, which refreshes it when it is due. */
async function checkSignIn(ctx: CommandContext, limitMs: number): Promise<{ session: SessionState; user?: Identity }> {
  try {
    const user = await within(limitMs, ctx.api.me());
    return user ? { session: "active", user } : { session: "unverified" };
  } catch (error) {
    const refused = isDiasError(error) && (error.code === "not_signed_in" || error.code === "invalid_token");
    return { session: refused ? "expired" : "unverified" };
  }
}

export async function runStatus(
  ctx: CommandContext,
  { timeoutMs = SERVER_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<CommandResult> {
  const { session, rt } = ctx;
  const { style } = ctx.out;
  // Read before the check: a refused refresh removes the sign-in, and with it whose it was.
  const source = await session.source();
  let user = source ? await currentIdentity(ctx) : null;
  let state: SessionState | undefined;
  if (source === "env") state = "active";
  else if (source) {
    const checked = await checkSignIn(ctx, timeoutMs);
    state = checked.session;
    user = checked.user ?? user;
    if (state === "expired") forgetIdentity(ctx);
  }
  const expired = state === "expired";
  const focused = user ? ctx.config.focus(session.server, user.id) : null;
  const account = user ? `@${user.username}` : "Not signed in";

  const rows = [
    [style.dim("Account"), style.clean(account)],
    [style.dim("Map"), focused ? style.clean(focused.title) : "No map in focus"],
  ];
  if (session.server !== DEFAULT_SERVER) rows.push([style.dim("Server"), session.server]);
  rows.push([style.dim("Version"), rt.version]);
  const lines = style.table(rows);
  if (!source) lines.push(style.dim("Run: dias login"));
  if (expired) lines.push(SIGN_IN_EXPIRED);
  if (state === "unverified") lines.push(style.dim("Couldn't check the sign-in with the server"));

  return {
    data: {
      signed_in: source !== null && !expired,
      ...(state ? { session: state } : {}),
      user: user && publicUser(user),
      token_source: source,
      focused_map: focused,
      server: session.server,
      cli_version: rt.version,
    },
    message: expired
      ? SIGN_IN_EXPIRED
      : joinDot([account, focused ? focused.title : "no map in focus", `dias ${rt.version}`]),
    lines,
  };
}

export async function runVersion(
  ctx: CommandContext,
  { node = process.versions.node, timeoutMs = SERVER_TIMEOUT_MS }: { node?: string; timeoutMs?: number } = {},
): Promise<CommandResult> {
  const { rt, session } = ctx;
  const { style } = ctx.out;
  // Undefined when the server did not answer.
  const minimum = await within(timeoutMs, ctx.api.meta().then((meta) => meta.clients.cli.minimum)).catch(() => undefined);
  const channel = installChannel();
  const supported = minimum === undefined ? null : minimum === null || !isOlder(rt.version, minimum);
  const message = `dias ${rt.version}`;
  const lines = [message, style.dim(rt.commit)];
  if (supported === false)
    lines.push("This version of dias is too old", style.dim(upgradeHint(channel)));
  return {
    data: {
      version: rt.version,
      commit: rt.commit,
      channel,
      api: "v1",
      node,
      server: session.server,
      minimum: minimum ?? null,
      supported,
    },
    message,
    lines,
  };
}

export const versionCommand: CommandDef = {
  path: ["version"],
  summary: "Show the version, and whether the server supports it",
  auth: false,
  run: (ctx) => runVersion(ctx),
};

export const accountCommands: CommandDef[] = [
  {
    path: ["login"],
    summary: "Sign in to Dias",
    description:
      "Opens your browser to approve this computer. Without a browser here, use --no-browser: it prints a link to open anywhere and asks for the code the page shows. In scripts, set DIAS_TOKEN to a personal access token, or store one with --with-token.",
    flags: [
      { name: "no-browser", type: "boolean", description: "Print a link and paste a code back" },
      { name: "with-token", type: "boolean", description: "Read a personal access token from stdin" },
    ],
    examples: ["dias login", "dias login --no-browser", "dias login --with-token < token.txt"],
    auth: false,
    run: login,
  },
  {
    path: ["logout"],
    summary: "Sign out and revoke this computer's access",
    auth: false,
    run: logout,
  },
  {
    path: ["whoami"],
    summary: "Show who is signed in, checked with the server",
    auth: true,
    run: whoami,
  },
  {
    path: ["status"],
    summary: "Show the account, the map in focus and the version",
    description:
      "Asks the server for up to 3 seconds whether the sign-in still works. With --json, data.session is active, expired or unverified (no answer from the server). The exit code is 0 for all three.",
    auth: false,
    run: (ctx) => runStatus(ctx),
  },
  versionCommand,
];
