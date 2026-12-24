# Security

## Report a problem

Please report security problems privately, not in a public issue. On
[the repository](https://github.com/julianbialowas/dias-cli), open the Security tab and choose
"Report a vulnerability". That opens a private report on GitHub that only the maintainers can
read.

Say which version you use (`dias version`), what happens, and how to repeat it. Never include a
real token. If one has leaked, revoke it first in Dias Settings.

## What is in scope

- How the sign-in is stored: the system keychain, and the file used when there is none.
- The sign-in flow: the browser approval, the local listener, the pasted code, token refresh and
  sign-out.
- A token, code or other secret that shows up in output, logs or error messages.
- Anything that could make the CLI act on a map without the member's say, such as text from the
  server that changes what a command does or what the terminal shows.

Problems with the Dias website or its API are welcome here too, if you found them through the CLI.

## Which versions get fixes

Only the latest release. Update with `npm i -g @bialowas/dias-cli`.
