import type { CommandContext, Identity } from "../core/types.ts";

const identities = new WeakMap<CommandContext, Promise<Identity>>();

/** The signed-in member: from the stored credentials, else from the server (a token in the environment). */
export function currentIdentity(ctx: CommandContext): Promise<Identity> {
  const known = identities.get(ctx);
  if (known) return known;
  const identity = ctx.session.storedIdentity().then((stored) => stored ?? ctx.api.me());
  identities.set(ctx, identity);
  // A failed lookup is not remembered: the next command may succeed.
  identity.catch(() => identities.delete(ctx));
  return identity;
}

/** Signing in or out changes the member; the home screen runs both on one context. */
export function forgetIdentity(ctx: CommandContext): void {
  identities.delete(ctx);
}

/** "1 place", "12 places". */
export function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

export function joinDot(parts: string[]): string {
  return parts.filter((part) => part !== "").join(" · ");
}
