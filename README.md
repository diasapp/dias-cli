# Dias CLI

The command-line interface for [Dias](https://dias.travel), for you and your favorite agent. From the desk of [Julian Bialowas](https://dias.travel/u/julian).

Use it to manage your travel maps.

## Install

macOS and Linux, with Homebrew:

```bash
brew install diasapp/tap/dias
```

macOS and Linux, with the install script:

```bash
curl -fsSL https://dias.travel/install.sh | sh
```

It checks the download and puts `dias` in `~/.local/bin`. Set `DIAS_INSTALL_DIR` for another folder, or `DIAS_VERSION` for another version.

Any system with Node.js 22.18 or later, including Windows and Alpine Linux:

```bash
npm install -g @bialowas/dias-cli
```

Use one of the three.

## Upgrade

```bash
brew upgrade dias                                # Homebrew
curl -fsSL https://dias.travel/install.sh | sh   # install script
npm update -g @bialowas/dias-cli                 # npm
```

## Authentication

```bash
dias login
```

Opens your browser to approve this computer via OAuth. The sign-in is stored in your system keychain and used for later commands. The CLI never sees your password.

```bash
dias logout
```

Removes the sign-in and revokes it on the server.

In scripts and CI, set `DIAS_TOKEN` to a personal access token from Dias Settings. Without a browser, `dias login --no-browser` prints a link and asks for the code the page shows.

## Usage

Running `dias` with no arguments opens the home screen. Pass a command for direct access.

```text
    █
  ▀▄█▄▀     dias cli 0.2.2
▀▀▀███▀▀▀   @maya
  ▀ █ ▀     Japan Trip · 12 places
    ▀

──────────────────────────────────────────────────────────────
> Search for a place to add to Japan Trip
──────────────────────────────────────────────────────────────
  ? for shortcuts
```

Type a place, press Enter and pick the match to add it to the map in focus. Type `/` to run any command below, such as `/map list`.

## Quick Start

```bash
dias login
dias whoami
dias map list
dias map use japan-trip
dias search kyoto
dias add kyoto
dias add "Nara" "Hakone" --country JP
dias map show
```

## Getting Help

- `dias --help` shows every command and global flag.
- `dias help <command>` shows command-specific help.
- `dias <command> --help` also shows command-specific help.
- `dias help agents` shows the guide for AI agents.

Examples:

```bash
dias help search
dias map --help
dias map create --help
```

## Global Flags

| Flag | Description |
| --- | --- |
| `--json` | Output as JSON |
| `--format <text\|json\|jsonl>` | Pick the output format (`jsonl` prints one line per item, then a summary line) |
| `--map <map>` | Use this map for one command |
| `-y`, `--yes` | Answer yes to every question |
| `--no-input` | Never ask, fail instead |
| `--no-color` | Print without colour |
| `-q`, `--quiet` | Hide progress |
| `-v`, `--verbose` | Print one line per request on stderr |
| `--debug` | Print requests and stacks on stderr |
| `-h`, `--help` | Show help |
| `--version` | Show the version |

A `<map>` is a slug (`japan-trip`), `@owner/slug`, an id or a map link. A place is a ref such as `city/kyoto`, or a name.

## Output & Errors

- `stdout`:
  - Successful command output.
  - In JSON mode, one JSON object per command, for a success or a failure, and nothing else.
  - With `--format jsonl`, a list prints one object per item, then one with `"summary": true` that has the rest, such as `data.next_cursor`.
- `stderr`:
  - Human-readable failures in text mode.
  - Progress, a notice when a new version is out, and requests with `--verbose` or `--debug`.
- JSON success shape:
  - `{"ok": true, "v": 1, "command": string, "data": object, "message": string}`
- JSON error shape:
  - `{"ok": false, "v": 1, "command": string, "error": {"code": string, "message": string, "hint"?: string}}`
  - When part of a batch fails, `data` is there too, with a status for each item.
  - Common `code` values include: `usage`, `not_signed_in`, `no_focused_map`, `no_match`, `ambiguous`, `not_found`, `confirmation_required`, `rate_limited`, `partial_batch`. `dias commands` lists them all.
- Exit codes:
  - `0` success
  - `1` the request failed
  - `2` wrong arguments, or an unknown command
  - `3` a choice is needed: a place or a map
  - `4` not signed in, or the token no longer works
  - `5` a delete needs confirming
  - `6` too many requests, retry later
  - `7` some items of a batch failed or were not sent (`ok` is `false`, and `data` says what happened to each)
  - `130` interrupted

### Non-Interactive Behavior

- The home screen only starts when **both** `stdin` and `stdout` are TTYs.
- When `stdout` is not a terminal (pipes, CI), output is JSON. `--format text` keeps the text.
- `--no-input` never asks a question: a command that needs a choice fails with exit code `3`.
- `add` and `resolve` read names from `stdin` with `-`, one per line.
- `map delete` deletes nothing without `--confirm <slug>`, and without a terminal it also needs `--yes`.
- Dias limits how fast an app can write: 25 places at once, then one every 30 seconds, up to 36 an hour. When a long list hits the limit, `dias` says what was not sent and when to try again.

## Command Reference

Examples are shown first, then options.

### Account

#### `login`

Sign in to Dias.

Examples:

```bash
dias login
dias login --no-browser
dias login --with-token < token.txt
```

Options:

- `--no-browser`: print a link and paste a code back
- `--with-token`: read a personal access token from stdin

#### `logout`

Sign out and revoke this computer's access.

Examples:

```bash
dias logout
```

Options:

- None

#### `whoami`

Show who is signed in, checked with the server.

Examples:

```bash
dias whoami
```

Options:

- None

#### `status`

Show the account, the map in focus and the version, and check the sign-in with the server. Works signed out and offline.

Examples:

```bash
dias status
dias status --json
```

Options:

- None

### Maps

#### `map`

Show the map in focus: the one `dias` adds to when a command names no map.

Examples:

```bash
dias map
```

Options:

- None

#### `map list`

List your maps.

Examples:

```bash
dias map list
dias map list --role owner
```

Options:

- `--role <owner|editor>`: only maps you own, or only maps you were invited to

#### `map use`

Choose the map to add to.

Examples:

```bash
dias map use japan-trip
dias map use @maya/japan-trip
```

Options:

- None

#### `map create`

Create a map.

Examples:

```bash
dias map create "Japan Trip" --use
dias map create "Coffee in Oslo" --visibility public
```

Options:

- `--visibility <draft|unlisted|public>`: who can see it (default `draft`)
- `--use`: put the new map in focus

#### `map rename`

Rename a map. A new title also changes the map's link and its `@owner/slug`.

Examples:

```bash
dias map rename japan-trip "Japan 2027"
```

Options:

- None

#### `map visibility`

Change who can see a map: `draft`, `unlisted` or `public`.

Examples:

```bash
dias map visibility japan-trip public
```

Options:

- None

#### `map duplicate`

Copy a map.

Examples:

```bash
dias map duplicate japan-trip
dias map duplicate japan-trip --title "Japan 2027" --use
```

Options:

- `--title <title>`: the copy's title
- `--use`: put the new map in focus

#### `map show`

List the places on a map. Without a map, it shows the map in focus.

Examples:

```bash
dias map show
dias map show japan-trip --type city
dias map show japan-trip --type city --limit 500 --json | jq -r '.data.items[].ref'
```

Options:

- `--type <type>`: only places of one type (`continent`, `country`, `state`, `region`, `city`, `park`, `poi`, `airport`, `station`, `spot`)
- `--limit <n>`: places per page, 1 to 500 (default 100)
- `--cursor <cursor>`: the next page, from the last answer

#### `map delete`

Delete a map and everything on it. Without `--confirm`, nothing is deleted: `dias` shows what would go.

Examples:

```bash
dias map delete japan-trip
dias map delete japan-trip --confirm japan-trip
```

Options:

- `--confirm <slug>`: the map's slug, to confirm the delete

### Places

#### `search`

Search places by name.

Examples:

```bash
dias search kyoto
dias search "Blue Bottle" --country US --include-external
```

Options:

- `--type <types>`: only these kinds of place, comma-separated (`continent`, `country`, `state`, `region`, `city`, `park`, `poi`, `airport`, `station`)
- `--country <code>`: only this country, as a two-letter code
- `--within <name>`: only places inside this one, by name or code
- `--near <lat,lng>`: prefer places close to this point
- `--include-external`: also look in open data
- `--limit <n>`: how many results, 1 to 10 (default 5)

#### `resolve`

Match a list of names to places. For each name it says whether one place matches, several do, or none. With `--map` or a map in focus, each place also says whether it is on that map.

Examples:

```bash
dias resolve "Kyoto" "Nara" --country JP
dias resolve --file places.txt
cat places.txt | dias resolve -
```

Options:

- `--file <file>`: read names from a file, one per line
- `--type <types>`, `--country <code>`, `--within <name>`, `--near <lat,lng>`, `--include-external`: as for `search`

#### `add`

Add places to a map, by ref, or by name when one place clearly matches. Goes to the map in focus, or to `--map`. If any name is unclear nothing is added, unless `--continue-on-error` is set.

Examples:

```bash
dias add kyoto
dias add "Kyoto" "Nara" --country JP
dias add city/hakone --dry-run
dias add --file places.txt --continue-on-error
dias add kyoto --map @maya/japan-trip
```

Options:

- `--dry-run`: show what would happen without changing the map
- `--allow-duplicate`: add places the map already has
- `--file <file>`: read places from a file, one per line
- `--continue-on-error`: add the clear ones and report the rest
- `--type <types>`, `--country <code>`, `--within <name>`, `--near <lat,lng>`, `--include-external`: as for `search`

#### `add spot`

Add your own spot to a map, for a place Dias does not have.

Examples:

```bash
dias add spot "Blue Bottle Shibuya" --at 35.6604,139.7005 --category food_drink
```

Options:

- `--at <lat,lng>` (required): where it is
- `--category <category>`: `park`, `campground`, `food_drink`, `lodging`, `trail`, `attraction`, `business` or `other`
- `--address <address>`: its address
- `--dry-run`: show what would happen without changing the map

#### `remove`

Remove places from a map, by ref or by check-in id.

Examples:

```bash
dias remove city/kyoto
dias remove city/kyoto city/nara --dry-run
```

Options:

- `--dry-run`: show what would happen without changing the map

### Other

#### `help`

Show help for a command, or the guide for AI agents.

Examples:

```bash
dias help map create
dias help agents
```

Options:

- None

#### `commands`

Print every command, flag, exit code and error code as JSON.

Examples:

```bash
dias commands
```

Options:

- None

#### `version`

Show the version, and whether the server supports it.

Examples:

```bash
dias version
```

Options:

- None

## AI Agents

`dias` prints JSON when it detects an agent such as Claude Code, Codex, Cursor or Gemini CLI. Install `dias` and sign in once with `dias login`. The agent uses that sign-in.

A skill teaches the agent how to look up places, when to ask you, and what never to do without a yes.

**Claude Code**

```
/plugin marketplace add diasapp/dias-cli
/plugin install dias@dias-cli
```

**Codex**

```bash
codex plugin marketplace add diasapp/dias-cli
```

**Gemini CLI**

```bash
gemini extensions install https://github.com/diasapp/dias-cli
```

**Antigravity**

```bash
agy plugin install https://github.com/diasapp/dias-cli
```

**Any tool that reads skills**

```bash
npx skills add diasapp/dias-cli
```

**Everything else:** paste this into your `AGENTS.md`:

```md
## Dias maps
- Use the `dias` command to find places and add them to my Dias maps.
- Read `dias help agents --format text` before the first use.
- Run `dias status --json` first. If I am not signed in, ask me to run `dias login`.
- Pass `--map @owner/slug` on every command. Look up all the names in one `dias resolve`.
- Run `dias add` with `--dry-run` first when there are more than 10 places.
- Ask me when a name fits several places. Never pick one for me.
- Never add `--yes` to a delete unless I agreed to that delete in this conversation.
```

- `dias help agents --format text` prints the full guide. It is the same text as the skill in [`skills/dias`](./skills/dias/SKILL.md).
- `dias commands` prints every command, flag and exit code as JSON.

## Environment Variables

| Variable | Description |
| --- | --- |
| `DIAS_TOKEN` | A personal access token, used before any stored sign-in |
| `DIAS_API_URL` | Another Dias server (https, or http on localhost) |
| `DIAS_CONFIG_DIR` | Where the CLI keeps its files (default `~/.config/dias`, or `%APPDATA%\dias` on Windows) |
| `DIAS_NO_KEYCHAIN` | Set to `1` to keep the sign-in in a file, not the keychain |
| `DIAS_NO_UPDATE_NOTIFIER` | Set to `1` to never look for a newer version |
| `NO_COLOR` | Print without colour |

## Privacy

- Without a system keychain, the sign-in goes in a file only you can read (mode 0600 on macOS and Linux) in the config folder, and `dias` says so.
- You can also revoke a sign-in in Dias Settings, Connected apps.
- Beyond what a command needs to do its job, the CLI sends its version, your operating system and your processor type. Signing in also sends this computer's name, so you can recognise it in Connected apps. On a terminal, it also asks GitHub for the latest release, at most once a day. There are no analytics.

## Development

```bash
git clone https://github.com/diasapp/dias-cli.git
cd dias-cli
npm install
npm run dev -- help     # Run from source
npm test                # Run tests
npm run typecheck
npm run build           # Writes dist/dias.js
```

The source is TypeScript that Node runs directly. The one runtime dependency is the keychain library. [SECURITY.md](./SECURITY.md) says how to report a security problem.

## Licence

[MIT](./LICENSE)
