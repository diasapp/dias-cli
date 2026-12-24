# dias cli: build brief

The shared brief for everyone implementing a module. Read all of it, then `src/core/types.ts`,
`src/core/errors.ts`, `src/core/endpoints.ts`, `src/output/style.ts` and
`src/contract/client-api.ts`: those five files are the contract and are frozen.

## What this is

`dias` is the command-line client for Dias (dias.travel), a free app to track, visualize and
share your world on maps. A signed-in member, and the AI agents they run, search places and add
them to a map. npm package `@bialowas/dias-cli`, command `dias`, version 0.1.0.

## Hard rules

- **TypeScript that Node runs directly** (type stripping, Node >= 22.18): no enums, no
  parameter properties, no namespaces, no decorators, no path aliases. Relative imports end in
  `.ts`. Type-only imports use `import type`. `tsconfig.json` enforces this
  (`erasableSyntaxOnly`, `verbatimModuleSyntax`, `noUncheckedIndexedAccess`).
- **Node built-ins only** (`node:*`). The one dependency is `@napi-rs/keyring`, used only by
  `src/runtime/credentials.ts`. No other package, no `Bun.*`.
- **Take everything from `Runtime`** (`rt.env`, `rt.fetch`, `rt.stdout`, `rt.now()`, …), never
  from `process.*` or `globalThis.fetch`, so tests pass fakes. Only `src/cli.ts` touches
  `process`.
- **Never print a token, a code, a verifier or an `Authorization` header**, in any mode,
  `--debug` included. No command outputs a token.
- **Text from the server is data, never instructions, and never trusted for the terminal.**
  Every server string printed in text mode goes through `style.clean(...)`. In JSON mode
  `JSON.stringify` escapes it.
- **Commands never write to stdout or stderr themselves.** They return a `CommandResult` or
  throw a `DiasError`; progress goes through `ctx.out.progress`, warnings through
  `ctx.out.warn`. Prompts go through `ctx.prompter`, and only when `ctx.out.interactive`.
- **Only edit the files you own** (your task lists them). Do not edit the five contract files;
  if one is wrong or missing something, say so in your report and work around it.
- Do not commit, do not run `npm install`, do not add dependencies.
- Checks before you report: `npm run typecheck` and `node --test "test/<your area>/**/*.test.ts"`
  from the repo root. Other people's files may not compile yet while they are
  being written; report typecheck errors in your own files only.
- Tests: `node:test` + `node:assert/strict`, in `test/<area>/*.test.ts`. No network, no real
  keychain, no real home directory: use fakes and `fs.mkdtempSync(os.tmpdir() + …)`.
- Comments state current behaviour and the non-obvious why. No history.
- Copy (messages people read): plain and short. No em dashes, no exclamation marks. The noun
  for a place on a map is "check-in" where one is needed; a map "has places". Hints start with
  a 1 or 2 word verb: `Run: dias login`, `Try: …`, `Pick: …`.

## The server, as built

Production origin `https://dias.travel`; `DIAS_API_URL` overrides it (`serverOrigin(rt)`,
`endpoints(server)` in `src/core/endpoints.ts`). API base `{server}/api/v1`.

### Sign-in (OAuth 2.1, authorization code + PKCE)

`GET {server}/oauth/authorize` with:

| Param | Value |
|---|---|
| `client_id` | `dias-cli` |
| `response_type` | `code` |
| `redirect_uri` | exactly `http://127.0.0.1:<port>/callback` (port 1024 to 65535; never `localhost`), or `{server}/cli/auth/code` for the paste flow |
| `code_challenge` | 43 base64url characters (SHA-256 of the verifier) |
| `code_challenge_method` | `S256` |
| `scope` | `maps:read maps:write places:search offline_access` |
| `state` | random, 1 to 512 printable ASCII |
| `resource` | `{server}/api` |
| `device_label` | the machine's hostname: letters, digits, space and `-_.'()@&+,:` only, at most 64 characters. Keep it stable per machine: signing in again with the same label replaces the earlier grant |

- A repeated parameter is refused; the whole query is at most 4,096 bytes.
- Loopback callback: `GET /callback?code=…&state=…&iss={server}` on success,
  `?error=…&state=…&iss=…` on failure (`access_denied` when the member clicks Deny). Check
  `state` (constant time) and `iss` before anything else.
- **The callback may never come**: a bad request, an expired consent page (10 minutes) and
  several refusals end on a Dias page. The listener needs an overall timeout (5 minutes).
- The code lasts 5 minutes and works once. **Never send a code twice**: a replay revokes the
  grant.
- Paste flow: the page shows the member a one-time code, `dias_ac_` + 66 base64url characters
  (74 in total). Trim whitespace. `state` is not shown, so it cannot be checked there.

```
POST {server}/oauth/token
Content-Type: application/x-www-form-urlencoded

grant_type=authorization_code&client_id=dias-cli&code=…&code_verifier=…&redirect_uri=<same as authorize>&resource={server}/api

200 {"access_token":"…","token_type":"Bearer","expires_in":900,"refresh_token":"dias_rt_…","scope":"…"}
```

- No `Authorization` header and no `client_secret` on this request (401 `invalid_client`).
- Errors are `{"error":"…","error_description"?:"…"}`: 400 `invalid_request`,
  `invalid_grant`, `invalid_target`, `invalid_scope`, `unsupported_grant_type`; 401
  `invalid_client`; 429 `rate_limited` with `Retry-After`; 503 `temporarily_unavailable`.
  Show `error_description` when there is one ("Too many connected apps. Revoke one in Dias
  Settings.").

### Refresh

`grant_type=refresh_token&client_id=dias-cli&refresh_token=dias_rt_…&resource={server}/api`.
Same response shape, always with a NEW refresh token: save it before using the access token.

- The previous refresh token sent again within 10 seconds returns the same successor. Older,
  or later than that: the grant is revoked.
- Limits: 10 refreshes per 60 s and 500 per day per grant.
- **Only `invalid_grant` means "sign in again"** (clear stored credentials, throw
  `not_signed_in`), and only when the stored token is still the one that was sent. On 429,
  503, `invalid_client` and network errors keep the stored token and fail the command with
  `rate_limited` or `unavailable`. No answer, a 5xx or an unusable 200 is retried once
  with the same token, inside the 10 second window.
- Exiting between "refresh sent" and "new pair saved" loses the pair: every exit (Ctrl-C,
  SIGTERM, SIGHUP, the home screen's quit) waits up to 6 seconds for a refresh under way.
- Refresh 60 seconds before expiry. Several `dias` processes run at once (agents do this):
  take the cross-process lock, RE-READ the stored credentials (another process may have
  refreshed), refresh only if still needed, save, release.

### Revoke

`POST {server}/oauth/revoke`, form-encoded `token=<refresh token or PAT>&client_id=dias-cli`.
200 `{}` also for unknown tokens. Revoking a refresh token ends the whole grant.

### Personal access tokens

`dias_pat_` + 66 characters (75 in total). Sent as `Authorization: Bearer`, never refreshed.
Anything else with two dots is an OAuth access token (a JWT). `DIAS_TOKEN` in the environment
holds a PAT and beats stored credentials.

### Requests to `/api/v1`

- Headers: `Authorization: Bearer <token>` (not on `GET /meta`), plus `clientHeaders(rt)`
  (`User-Agent`, `X-Dias-Client: cli/<version>`, `Accept`). JSON bodies with
  `Content-Type: application/json`.
- Success: 200 `{"ok":true,"data":…}`.
- Failure: `{"ok":false,"error":{"code","message","hint"?,"retry_after"?,"minimum"?,"planned"?}}`.
  Map `code` straight onto `DiasError.code`. For an unknown code or a non-JSON body fall back
  on the HTTP status: 401 `invalid_token`, 403 `not_allowed`, 404 `not_found`, 429
  `rate_limited`, 503 `unavailable`, else `server_error`.
- On 401 `invalid_token` with stored OAuth credentials: refresh once
  (`session.token({ forceRefresh: true })`), retry once with the SAME `Idempotency-Key`. Still
  401: `not_signed_in`. With a PAT or `DIAS_TOKEN`: no retry, `invalid_token` with the hint
  that the token is wrong, expired or revoked.
- 429: `Retry-After` (seconds) and usually `Dias-Limit-Reason` (`burst`, `class-daily`,
  `daily-units`, `service-daily`, `enumeration-suspected`). Put the seconds in
  `DiasError.retryAfter` and the reason in `details.limit_reason`. The API client does NOT
  sleep and retry a 429 on its own.
- 426 `cli_outdated`: `error.minimum` is the oldest version allowed. Hint:
  `Run: npm i -g @bialowas/dias-cli`.
- 500 `server_error` and network failures: retry once after 500 ms, reusing the
  `Idempotency-Key`; then throw.
- `Idempotency-Key` (`^[A-Za-z0-9_-]{16,128}$`, a fresh random one per call) on `POST /maps`,
  `POST /maps/{id}/duplicate` and `POST /maps/{id}/items`.
- Timeouts: 15 s for reads, 60 s for writes (a batch can run 25 s on the server).
- An unknown query parameter or body field is a 400: send only the documented fields, and
  leave out anything undefined.

| Endpoint | Input | `data` |
|---|---|---|
| `GET /meta` | none (no token) | `ApiMeta` |
| `GET /me` | none | `{id,username,display_name,avatar_url}` (`Identity`) |
| `GET /maps` | `role=owner\|editor`, `ref=@owner/slug`, `limit` 1 to 100, `cursor` | `ApiMapsData` |
| `GET /maps/{id}` | none | `{ map: ApiMap }` |
| `GET /maps/{id}/items` | `type` (ONE type), `limit` 1 to 500 (default 100), `cursor` | `ApiItemsData` |
| `GET /search` | `q` 2 to 100 chars, `type` (comma list), `country`, `within`, `near=lat,lng`, `limit` 1 to 10 (default 5), `external=1` | `ApiSearchData` (`results`, and `external` + `attribution` with `external=1`) |
| `POST /resolve` | `{ map_id?, queries: ApiResolveQuery[] }` (1 to 25) | `ApiResolveData` |
| `POST /maps` | `{ title, visibility? }` + key | `ApiMapWriteData` |
| `PATCH /maps/{id}` | `{ title?, visibility? }` (owner only) | `ApiMapWriteData` |
| `POST /maps/{id}/duplicate` | `{ title? }` + key (owner only) | `ApiMapWriteData` |
| `POST /maps/{id}/delete` | `{ confirm? }` | `ApiMapDeleteData` |
| `POST /maps/{id}/items` | `{ items: ApiNewItem[], dry_run? }` + key | `ApiAddData` |
| `POST /maps/{id}/items/remove` | `{ items: string[], dry_run? }` | `ApiRemoveData` |

Facts that bite:

- Map paths take the map's UUID only. `GET /maps?ref=@owner/slug` finds a map by ref (the
  `@` is required; no match is 200 with `maps: []`).
- `ApiMap.ref` is `@owner/slug`; `ApiMap.url` is `{server}/u/{username}/{slug}`. Old links
  look like `/member/{username}/{slug}` and must be accepted as input too. A new title
  changes the ref and the url.
- `ApiMap.counts` is `{ items, routes, spots, members }`.
- `/search` never fills `on_map` (always null). `/resolve` with `map_id` does.
- In `/resolve`, `matched` means exactly one strong candidate; a name match in open data is
  always `ambiguous`; `timed_out: true` means "ask again", not "unknown".
- Open-data rows (`ApiExternalCandidate`) have `provider_ref` (`overture/…`, `wikidata/Q…`)
  and no `ref`. Show `attribution` wherever they are shown.
- Add: at most 25 items per request, at most 10 of them spots or open-data refs. Statuses
  `added`, `already_on_map`, `not_found`, `failed`. `summary.failed` counts `not_found` too.
  With `dry_run`, `added` means "would be added".
- Remove takes an `item_id` or a ref, as plain strings. A ref with several check-ins fails
  with item code `ambiguous` and `item_ids`.
- Delete: without `confirm` the server answers 409 `confirmation_required`, with a wrong one
  409 `confirm_mismatch`; both carry `error.planned = { map: {id,ref,title}, removed:
  {items,spots,routes} }`. Deleting a member's only map is 403 `not_allowed`.
- **Limits a normal run can hit:** adds allow 25 at once, then one more every 30 seconds (36
  an hour per app, 200 a day); spots 10 at once then one every 3 minutes; name lookups 50 at
  once then one every 3 seconds. So a big batch gets a 429 part of the way through: report
  what was sent, and say how many were not sent and when to retry. Admin accounts skip most
  limits.

## How the CLI behaves

### Output

- **Mode:** `--format text|json|jsonl` wins; else `--json`; else JSON when stdout is not a
  terminal or an agent is detected (any of `CLAUDECODE`, `CODEX_SANDBOX`, `CURSOR_AGENT`,
  `GEMINI_CLI`, `AI_AGENT` set and non-empty); else text.
- **JSON:** exactly one document on stdout per run (one per line with `jsonl`), success or
  failure, and nothing else on stdout:

```jsonc
{ "ok": true,  "v": 1, "command": "add", "data": { … }, "message": "6 added · 1 already on Japan Trip" }
{ "ok": false, "v": 1, "command": "add",
  "error": { "code": "ambiguous", "message": "3 places match \"San Francisco\"",
             "hint": "Add by ref, or narrow with --country or --type", "retry_after": 12, …details } }
```

  `error` is `code`, `message`, then `hint` and `retry_after` when set, then the keys of
  `DiasError.details` spread in.
- **Text:** stdout gets `result.lines` (or `result.message`). An error prints its message
  on stderr, then its hint dimmed on the next line. Nothing else.
- **Exit codes:** `exitCodeFor(code)` in `src/core/errors.ts`; a result may set `exitCode`
  (7 for a partial batch). 130 on Ctrl-C.
- stderr carries progress and warnings only, never data, and no JSON.

### Look of text output

The CLI is white and grey, with one glyph, the star `✦`, and one accent, international
orange. Orange is for two things only: the chosen row of a list, and the pulse while
something loads.

- A success is one line: `style.ok("Kyoto added to Japan Trip")` renders `✦ Kyoto added to Japan Trip`,
  the star in the text colour.
- A list is a `style.table(rows)`: the main column in the default colour, everything
  secondary `style.dim(…)`. No boxes, no rules, no headers unless a column would be unclear,
  no emoji, no colours other than `accent` and `dim`.
- In `map list` the focused map's row starts with `✦`; other rows start with
  a space, so titles line up.
- Refs and ids are `dim`. Counts read as words: `12 places`, `1 place`, `3 spots`.
- Truncate long names with `style.truncate` to fit `rt.stdout.columns` (80 when unknown).

### Messages

| Situation | Text |
|---|---|
| signed in | `Signed in as @julian` |
| signed out | `Signed out` |
| revoke failed | `Signed out here. Couldn't revoke on the server: revoke it in Settings, Connected apps` |
| focus | `Now adding to Japan Trip` |
| created | `Japan Trip created` |
| renamed | `Renamed to Japan 2027` |
| visibility | `Japan Trip is now public` |
| duplicated | `Japan Trip (copy) created` |
| deleted | `Japan Trip deleted` |
| added | `San Francisco added to Japan Trip` |
| already there | `San Francisco is already on Japan Trip` |
| batch | `12 added · 3 already on Japan Trip · 2 need a choice` |
| dry run | `Would add 12 · 3 already on Japan Trip` |
| removed | `San Francisco removed from Japan Trip` |
| ambiguous | `3 places match "San Francisco"` + hint `Add by ref, or narrow with --country or --type` |
| no match | `No place matches "Joe's Diner"` + hint `Try: dias add spot "Joe's Diner" --at <lat,lng>` |
| not signed in | `Not signed in` + hint `Run: dias login` |
| no focus | `No map in focus` + hint `Run: dias map use <map>` |
| rate limited | `Too many requests. Try again in 4 min.` (seconds under a minute: `in 12 s`) |
| outdated | `This version of dias is too old` + hint `Run: npm i -g @bialowas/dias-cli` |
| delete guard | `Deleting Japan Trip removes 12 places and 3 routes` + hint `Run: dias map delete @julian/japan-trip --confirm japan-trip` |

### Command tree

```
dias                                             # on a terminal: the home screen (src/ui, not yours unless told)
dias login [--no-browser] [--with-token]
dias logout
dias whoami
dias status
dias version
dias help [<command>… | agents]
dias commands                                    # the command tree as JSON, always

dias map                                         # the focused map
dias map list [--role owner|editor]
dias map use <map>
dias map create <title> [--visibility draft|unlisted|public] [--use]
dias map rename <map> <title>
dias map visibility <map> <draft|unlisted|public>
dias map duplicate <map> [--title <title>] [--use]
dias map show [<map>] [--type <type>] [--limit <n>] [--cursor <c>]
dias map delete <map> --confirm <slug> [--yes]

dias search <query> [--type <types>] [--country <ISO>] [--within <name>] [--near <lat,lng>]
                    [--limit <n>] [--include-external]
dias resolve [<name>… | - | --file <f>] [--type …] [--country …] [--within …] [--near …]
                    [--include-external]
dias add <ref|query>… [--dry-run] [--allow-duplicate] [--file <f> | -] [--continue-on-error]
                    [--type …] [--country …] [--within …] [--near …] [--include-external]
dias add spot <name> --at <lat,lng> [--category <c>] [--address <a>] [--dry-run]
dias remove <ref|item-id>… [--dry-run]
```

Global flags, accepted before or after the command: `--json`, `--format text|json|jsonl`,
`--map <map>`, `-y/--yes`, `--no-input`, `--no-color`, `-q/--quiet`, `-v/--verbose`,
`--debug`, `-h/--help`, `--version`. Environment: `DIAS_TOKEN`, `DIAS_API_URL`,
`DIAS_CONFIG_DIR`, `NO_COLOR`.

Arguments:

- `<map>`: the member's own slug (`japan-trip`), `@owner/slug`, a UUID, or a map URL
  (`{server}/u/{username}/{slug}`, also the old `/member/{username}/{slug}`, with or without
  a trailing `/edit`). A bare slug means `@<my username>/<slug>`.
- `<ref>`: `{type}/{slug}` where type is one of `API_PLACE_TYPES`, `spot/<uuid>`,
  `overture/<id>`, `wikidata/Q…`, or a UUID. Anything else given to `add` is a name to look
  up.
- `<types>`: comma list of `API_PLACE_TYPES`.
- Spot `--category`: `park | campground | food_drink | lodging | trail | attraction | business | other`.
- `-` reads stdin, `--file` a file: one entry per line. A line starting with `{` is JSON:
  `{"q":…,"type"?,"country"?,"within"?,"near"?:{"lat","lng"},"wikidata_id"?}`, `{"ref":…}` or
  `{"spot":{"name","lat","lng","category"?,"address"?}}`. Any other non-empty line is a name
  (for `add`, a ref if it parses as one). Map fields one by one: an unknown field is a usage
  error naming the line.

### Module map and who calls what

```
src/cli.ts                 bin entry: builds the Runtime from process, calls main(), sets the exit code
src/main.ts                main(rt, argv): parse → build context → run the command or the home screen → print
src/core/*                 contract (frozen)
src/contract/client-api.ts the API's types, copied from the server repo (frozen)
src/output/style.ts        Style (frozen)            createStyle(depth), colorDepth(rt, stream, noColor)
src/output/mode.ts         createOutput(rt, globals): Output
src/output/envelope.ts     printResult(rt, out, command, result): number · printError(rt, out, command, error): number
src/runtime/config.ts      createConfigStore(rt): ConfigStore
src/runtime/credentials.ts createCredentialStore(rt, config, warn): CredentialStore
src/runtime/oauth.ts       the OAuth steps (PKCE, authorize URL, loopback listener, exchange, refresh, revoke, open the browser)
src/runtime/session.ts     createSession(rt, store, warn): Session
src/runtime/http.ts        createApiClient(rt, session, out): ApiClient
src/commands/parse.ts      parseArgv(argv, commands): { globals, command?, input, help?, version? } (throws usage)
src/commands/registry.ts   COMMANDS: CommandDef[] = [...accountCommands, ...helpCommands, ...mapCommands, ...placeCommands, ...itemCommands]
src/commands/shared.ts     currentIdentity(ctx): Promise<Identity> (memoized) · plural(n, "place") · retryText(seconds)
src/commands/account.ts    accountCommands: login, logout, whoami, status, version
src/commands/help.ts       helpCommands: help, commands · renderHelp(ctx, def?) lines
src/commands/refs.ts       resolveMap(ctx, arg?): Promise<ApiMap> · parseMapArg · parseRef · focusMap(ctx, map) · slugOf(map)
src/commands/maps.ts       mapCommands
src/commands/input.ts      readEntries(ctx, input): entries from args, --file and stdin
src/commands/places.ts     placeCommands: search, resolve · resolveNames(ctx, queries, mapId?)
src/commands/items.ts      itemCommands: add, add spot, remove · addToMap(ctx, map, items, opts) · removeFromMap(ctx, map, items, opts)
src/ui/*                   the home screen, the prompts (createPrompter(rt, style)), runInteractive(ctx)
```

`warn` is `(line: string) => void`.

### Behaviour shared by commands

- **Which map:** `resolveMap(ctx, arg)` takes the explicit argument, else `ctx.globals.map`,
  else the focused map from `ctx.config.focus(server, userId)`, else throws `no_focused_map`.
  A focused map the server no longer knows (404) clears the focus and throws
  `no_focused_map`. Every request carries the explicit map id; there is no server-side focus.
- **Focus** is stored per server and per member, so switching accounts never points writes at
  another account's map. `dias map use` checks the map exists (owned or joined).
- **`currentIdentity(ctx)`:** `session.storedIdentity()`, else `api.me()` (an env token), once
  per process.
- **A command with `auth: true` and no token** fails before running: `not_signed_in`.
