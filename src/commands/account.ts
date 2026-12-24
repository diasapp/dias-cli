import { DEFAULT_SERVER } from "../core/endpoints.ts";
import { DiasError } from "../core/errors.ts";
import type { CommandContext, CommandDef, CommandInput, CommandResult, Identity } from "../core/types.ts";
import { currentIdentity, forgetIdentity, joinDot } from "./shared.ts";

const META_TIMEOUT_MS = 3000;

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
  const user = withToken
    ? await session.signInWithToken(await readToken(ctx))
    : await session.signIn({
        noBrowser: input.flags["no-browser"] === true,
        onUrl(url, flow) {
          out.notice(
            flow === "loopback"
              ? "Opening your browser to sign in. If it doesn't open, go to:"
              : "Open this link, approve, then paste the code here:",
          );
          out.notice(url);
        },
        readCode: () => readCode(ctx),
      });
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

async function status(ctx: CommandContext): Promise<CommandResult> {
  const { session, rt } = ctx;
  const { style } = ctx.out;
  const source = await session.source();
  const user = source ? await currentIdentity(ctx) : null;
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

  return {
    data: {
      signed_in: source !== null,
      user: user && publicUser(user),
      token_source: source,
      focused_map: focused,
      server: session.server,
      cli_version: rt.version,
    },
    message: joinDot([account, focused ? focused.title : "no map in focus", `dias ${rt.version}`]),
    lines,
  };
}

/** Compares x.y.z numerically; anything after a dash or plus is ignored. */
export function isOlder(version: string, minimum: string): boolean {
  const parts = (text: string) => (text.split(/[-+]/)[0] ?? "").split(".").map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parts(version), parts(minimum)];
  for (let i = 0; i < 3; i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
}

/** The oldest version the server allows; undefined when it did not answer in time. */
async function serverMinimum(ctx: CommandContext, timeoutMs: number): Promise<string | null | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  try {
    return await Promise.race([ctx.api.meta().then((meta) => meta.clients.cli.minimum), timeout]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function runVersion(
  ctx: CommandContext,
  { node = process.versions.node, timeoutMs = META_TIMEOUT_MS }: { node?: string; timeoutMs?: number } = {},
): Promise<CommandResult> {
  const { rt, session } = ctx;
  const { style } = ctx.out;
  const minimum = await serverMinimum(ctx, timeoutMs);
  const supported = minimum === undefined ? null : minimum === null || !isOlder(rt.version, minimum);
  const message = `dias ${rt.version}`;
  const lines = [message, style.dim(rt.commit)];
  if (supported === false)
    lines.push("This version of dias is too old", style.dim("Run: npm i -g @bialowas/dias-cli"));
  return {
    data: {
      version: rt.version,
      commit: rt.commit,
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
  summary: "Show the version, and whether the server still supports it",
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
    auth: false,
    run: status,
  },
  versionCommand,
];
