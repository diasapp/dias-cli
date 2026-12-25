# Changelog

## 0.2.4

- The agent guide has a new section, "Use Dias in good faith". An agent looks up only the
  places the person asked about. It never scrapes or copies the Dias catalog, and it stops
  when Dias limits searching.
- When Dias limits a request, `dias` shows the server's reason on the first line and how long
  to wait on the second. Before, every limit read "Too many requests".
- With `--json`, `error.message` is now the server's reason and `error.hint` is the wait.
  `error.code`, `error.retry_after`, `error.limit_reason` and the exit code are unchanged.
- A long wait reads in hours: "Try again in 9 h 30 min."

## 0.2.3

- The README has a new heading, "Dias CLI", and says who makes it.
- Dias is described as a free map making tool in the built-in agent guide and the plugin
  descriptions.

No change to any command or its output.

## 0.2.2

- The repository moved to the Dias organization on GitHub: `diasapp/dias-cli`. GitHub redirects
  the old address, so earlier versions keep working.
- Install with Homebrew: `brew install diasapp/tap/dias`. The old tap name still resolves.

No change to any command or its output.

## 0.2.1

- The macOS binaries are signed with a Developer ID certificate and notarized by Apple. An
  archive downloaded in a browser now runs without a warning, and macOS no longer asks for
  keychain access again after an upgrade.

No change to any command or its output.

## 0.2.0

New ways to install:

- Install with Homebrew: `brew install julianbialowas/tap/dias`.
- Install with a script on macOS and Linux: `curl -fsSL https://dias.travel/install.sh | sh`.
- Standalone binaries for macOS and Linux that need no Node.js, with checksums and build
  attestations.

For scripts and agents. Three of these change what a script reads:

- **`ok` now agrees with the exit code.** When part of a batch fails (exit 7), the answer has
  `"ok": false` and an `error` with the code `partial_batch`. `data` is still there, with a
  status for each item.
- **`--format jsonl` ends with a summary line.** It has `"summary": true` and everything the item
  lines leave out: the next cursor, what was not sent, how long to wait and the counts. `add`
  and `remove` now print one line per item too.
- **`map delete` no longer hands back a command with `--yes`.** `confirm_command` stops at
  `--confirm <slug>`, so whoever runs it has to ask first.
- **`dias status` checks the sign-in with the server**, for up to 3 seconds. `data.session` is
  `active`, `expired` or `unverified`.
- **`--verbose` prints one line per request** on stderr: method, path, status, time and request id.
- The agent skill installs as a plugin in Claude Code, Codex, Gemini CLI and Antigravity. The
  README has the command for each.

Everything else:

- **A notice when a new version is out**, at most once a day and only on a terminal. Set
  `DIAS_NO_UPDATE_NOTIFIER` to turn it off. dias never updates itself.
- The upgrade command matches how dias was installed: npm, Homebrew or the install script.
  `dias version --json` has it as `data.channel`.
- `dias login` clears its link from the terminal once you are signed in.

## 0.1.2

- A new README: install, upgrade, authentication, quick start, global flags, output and
  errors, and a reference for every command.
- A new package description.

No change to any command or its output. 0.1.1 was never published.

## 0.1.0

The first release. It is an early one: commands and output can still change.

- **Home screen.** `dias` on its own opens a prompt: type a place, pick the match, and it is on
  your map. Every command also works there with a slash, such as `/map list`; type `/` and
  pick one with the arrow keys. After a mistyped command the box offers the right one in
  grey, and the right arrow fills it in.
- **Sign-in.** `dias login` through the browser, `--no-browser` with a code to paste, or a
  personal access token (`--with-token`, `DIAS_TOKEN`). `dias logout` revokes the sign-in.
  `dias whoami` and `dias status` show the account.
- **Maps.** `dias map` with `list`, `use`, `create`, `rename`, `visibility`, `duplicate`, `show`
  and `delete`. A delete shows what would go first, and needs the map's slug.
- **Places.** `dias search` for one name and `dias resolve` for a list, with hints for the type,
  the country, the area and a point nearby. `--include-external` also looks in open data.
- **Adding and removing.** `dias add` takes refs, names, files and stdin. `dias add spot` adds a
  place of your own by its coordinates. `dias remove` takes places off. All three have
  `--dry-run`.
- **Scripts.** `--json` and `--format jsonl`, a code on every error, and an exit code for each
  kind of failure. `dias commands` prints the whole command tree as JSON.
- **AI agents.** A skill in `skills/dias`, a Claude Code plugin manifest, and the same guide from
  `dias help agents`.
