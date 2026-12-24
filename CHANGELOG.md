# Changelog

## 0.1.1

- The README follows the usual layout for a command line: install, upgrade, authentication,
  quick start, global flags, output and errors, and a reference for every command.
- The package description is "A command-line interface for Dias."

No change to any command or its output.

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
