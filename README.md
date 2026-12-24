# dias

Search places and add them to your [Dias](https://dias.travel) maps from the terminal.

Dias is a free app to track, visualize and share your world: you make maps and add places to
them. `dias` is its command line, for you and for the AI agents that work for you.

This is 0.1.0, an early release. Commands and output can still change.

## Install

```sh
npm i -g @bialowas/dias-cli
```

It needs Node 22.18 or newer. To try it without installing: `npx @bialowas/dias-cli`.

0.1.0 is not on npm yet. Until it is, build it from this repo:

```sh
git clone https://github.com/julianbialowas/dias-cli.git
cd dias-cli
npm install
npm run build
npm link
```

## Start in a minute

Run `dias`. It opens the home screen:

```text
    █
  ▀▄█▄▀     dias cli 0.1.0
▀▀▀███▀▀▀   @maya
  ▀ █ ▀     Japan Trip · 12 places
    ▀

──────────────────────────────────────────────────────────────
> Search for a place to add to Japan Trip
──────────────────────────────────────────────────────────────
  ? for shortcuts
```

1. Press Enter to sign in. Your browser opens, and you approve this computer.
2. Pick a map, or make a new one.
3. Type a place, press Enter and pick the match. It is on your map.

`/map` switches maps, `/show` lists the places on this one, and `/open` opens it in your browser.
Every command below also works there with a slash, such as `/map list`: type `/` and pick one with
the arrow keys. When the box shows a command in grey, the right arrow fills it in. Esc leaves.

## The same from the shell

```console
$ dias login
✦ Signed in as @maya

$ dias map list
   Japan Trip      @maya/japan-trip      draft   12 places · 3 routes
   Coffee in Oslo  @maya/coffee-in-oslo  public  8 places

$ dias map use japan-trip
✦ Now adding to Japan Trip

$ dias search kyoto
Kyoto (京都市)  Japan  city/kyoto

$ dias add kyoto
✦ Kyoto added to Japan Trip

$ dias map show
✦  Japan Trip  @maya/japan-trip  draft  13 places · 3 routes

Kyoto (京都市)  city  city/kyoto
Nara            city  city/nara
```

The map you `use` is the map in focus, marked with a star in the list. `--map <map>` picks another
one for a single command.

A few more:

```sh
dias add "Kyoto" "Nara" --country JP             # several at once
dias add --file places.txt --continue-on-error   # one place per line
dias add city/hakone --dry-run                   # show what would happen
dias add spot "Ramen Muraji" --at 35.0037,135.7716 --category food_drink
dias search "Blue Bottle" --country US --include-external   # also look in open data
dias map create "Coffee in Oslo" --use
```

If a name fits several places, `dias` asks which one you mean. `dias help` lists every command, and
`dias help <command>` explains one.

## Scripts and JSON

In a pipe, or with `--json`, every command prints one line of JSON and nothing else on stdout:

```json
{"ok":true,"v":1,"command":"add","data":{},"message":"Kyoto added to Japan Trip"}
{"ok":false,"v":1,"command":"add","error":{"code":"not_signed_in","message":"Not signed in","hint":"Run: dias login"}}
```

`--format text` keeps the text in a pipe. `--format jsonl` prints one line per row for lists.

```sh
# The refs of every city on a map
dias map show japan-trip --type city --limit 500 --json | jq -r '.data.items[].ref'
```

| Exit code | Means |
|---|---|
| 0 | success |
| 1 | the request failed |
| 2 | wrong arguments |
| 3 | a choice is needed: a place or a map |
| 4 | not signed in, or the token no longer works |
| 5 | a delete needs confirming |
| 6 | too many requests, retry later |
| 7 | some items of a batch failed or were not sent (`ok` is still `true`) |
| 130 | interrupted |

Dias limits how fast an app can write: 25 places at once, then one every 30 seconds, up to 36 an
hour. When a long list hits the limit, `dias` says what was not sent and when to try again.

## AI agents

`dias` prints JSON when it detects an agent such as Claude Code, Codex, Cursor or Gemini CLI. You sign
in once with `dias login`, and the agent uses that sign-in.

- `dias help agents --format text` prints the guide for agents.
- `dias commands` prints every command, flag and exit code as JSON.
- The same guide is a skill in [`skills/dias`](./skills/dias/SKILL.md). For Claude Code, copy it
  from the installed package:

  ```sh
  mkdir -p ~/.claude/skills
  cp -R "$(npm root -g)/@bialowas/dias-cli/skills/dias" ~/.claude/skills/
  ```

For other agents, paste this into your `AGENTS.md`:

```md
## Dias maps
- Use the `dias` command to find places and add them to my Dias maps.
- Read `dias help agents --format text` before the first use.
- Run `dias status --json` first. If I am not signed in, ask me to run `dias login`.
- Pass `--map @owner/slug` on every command, and run `dias add` with `--dry-run` first.
- Ask me when a name fits several places, and before you delete or publish a map.
```

## Sign-in and privacy

- `dias login` opens your browser, where you approve this computer (OAuth with PKCE). The CLI never
  sees your password. On a machine without a browser, `dias login --no-browser` prints a link and asks
  for the code the page shows.
- The sign-in is kept in the system keychain. Without one, it goes in a file only you can read
  (mode 0600 on macOS and Linux) in the config folder, and `dias` says so.
- `dias logout` removes the sign-in and revokes it on the server. You can also revoke it in Dias
  Settings, Connected apps.
- For CI, set `DIAS_TOKEN` to a personal access token from Dias Settings. It is used before any stored
  sign-in.
- Beyond what a command needs to do its job, the CLI sends its version, your operating system and your
  processor type. Signing in also sends this computer's name, so you can recognise it in Connected
  apps. There are no analytics.

## Environment variables

| Variable | What it does |
|---|---|
| `DIAS_TOKEN` | A personal access token, used before any stored sign-in |
| `DIAS_API_URL` | Another Dias server (https, or http on localhost) |
| `DIAS_CONFIG_DIR` | Where the CLI keeps its files (default `~/.config/dias`, or `%APPDATA%\dias` on Windows) |
| `DIAS_NO_KEYCHAIN` | Set to `1` to keep the sign-in in a file, not the keychain |
| `NO_COLOR` | Print without colour |

## Development

```sh
npm install
npm run dev -- help     # run from source
npm test
npm run typecheck
npm run build           # writes dist/dias.js
```

The source is TypeScript that Node runs directly. The one runtime dependency is the keychain library.
[SECURITY.md](./SECURITY.md) says how to report a security problem.

## Licence

[MIT](./LICENSE)
