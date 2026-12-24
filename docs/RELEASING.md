# Releasing

One version tag starts two workflows:

| Workflow | Result |
|---|---|
| [release.yml](../.github/workflows/release.yml) | A GitHub Release with four standalone binaries, `checksums.txt` and `install.sh` |
| [publish.yml](../.github/workflows/publish.yml) | The npm package, staged. A maintainer approves it |

The install script and the Homebrew tap both download from the GitHub Release.

## Make a release

1. Set the new version in `package.json` (`npm version <version> --no-git-tag-version` also updates `package-lock.json`), `plugin.json`, `gemini-extension.json` and `.claude-plugin/plugin.json`. `node scripts/check-versions.mjs` compares them.
2. Add a `## <version>` section to `CHANGELOG.md`. It becomes the release notes.
3. Commit, push to `main` and wait for CI.
4. If the build or the signing changed, do a [dry run](#dry-run).
5. Push the tag:

   ```bash
   git tag v0.2.0
   git push origin v0.2.0
   ```

6. Wait for the Release workflow. It builds, signs, runs `install.sh` on four systems, and creates the release.
7. Approve the npm package after the release is there. The stage id is in the log of the Publish workflow. npm asks for your second factor:

   ```bash
   npm stage approve <id>
   ```

   The Staged Packages tab of the package on npmjs.com does the same.

8. Update the Homebrew tap. It checks for a release every six hours, or at once with:

   ```bash
   gh workflow run update.yml --repo julianbialowas/homebrew-tap
   ```

   GitHub turns that schedule off after 60 days without a commit in the tap. If the command says the workflow is disabled, run `gh workflow enable update.yml --repo julianbialowas/homebrew-tap` first.

A version with a hyphen, such as `0.2.0-beta.1`, becomes a prerelease. The install script and the tap ignore it, unless someone sets `DIAS_VERSION`. publish.yml is for normal versions only: it sets no npm tag for a prerelease, so do not approve one on npm.

If the Release workflow fails, nothing is public. Run the failed jobs again, or fix the cause and release the next version. Do not approve the npm package of a version that has no release.

## Dry run

```bash
gh workflow run release.yml --repo julianbialowas/dias-cli
```

This builds, signs and tests the same way, and creates no release. The archives are in the `release` artifact of the run for seven days.

On a Mac, the same steps are:

```bash
npm ci
npm run build:binaries
scripts/sign-macos.sh
scripts/package-binaries.sh
```

The results are in `release/archives/`.

## Signing for macOS

Without secrets, the workflow signs the Mac binaries ad hoc. They run when installed with Homebrew or the install script. The release notes say that they are not notarized.

With the five secrets below, it signs them with a Developer ID certificate and Apple notarizes them. If only some are set, the workflow stops.

### Set it up once

Only the Account Holder of the Apple Developer team can create this certificate. "Apple Distribution" and "Apple Development" certificates do not work here. Apple allows five Developer ID Application certificates.

1. **Make the request:**

   ```bash
   scripts/developer-id.sh request
   ```

   It makes a private key in `~/.secrets/dias` and puts `DiasDeveloperID.certSigningRequest` on your Desktop.

2. **Get the certificate.** In [Certificates, Identifiers & Profiles](https://developer.apple.com/account/resources/certificates/add), choose **Developer ID Application**, then G2 Sub-CA, and upload the request. Download `developerID_application.cer`.

3. **Store the secrets.** Give it the certificate and a team key from [App Store Connect](https://appstoreconnect.apple.com/access/integrations/api) (Users and Access, Integrations, Team Keys). The issuer ID is above the list of keys there. An individual key has no issuer ID.

   ```bash
   APPLE_API_ISSUER_ID=01234567-89ab-cdef-0123-456789abcdef scripts/developer-id.sh store ~/Downloads/developerID_application.cer path/to/AuthKey.p8
   ```

   It packs the certificate and the key into a `.p12` with a generated password, checks the certificate, checks the key with Apple, and only then stores the five secrets. Without `APPLE_API_ISSUER_ID` it asks for the issuer ID.

4. **Try it** with a dry run. The log of the signing step ends with `Accepted` and a notarization check for both binaries.

The key, the `.p12` and its password stay in `~/.secrets/dias`. Keep them: Apple has no copy of the private key.

A certificate made in Keychain Access works too. Export it with its private key as a `.p12` and run `scripts/set-release-secrets.sh <certificate.p12> <AuthKey.p8>`, which asks for the password.

| Secret | Value |
|---|---|
| `APPLE_CERTIFICATE_P12` | The `.p12` file, in base64 |
| `APPLE_CERTIFICATE_PASSWORD` | Its password |
| `APPLE_API_KEY_P8` | The contents of the `.p8` file |
| `APPLE_API_KEY_ID` | The key ID |
| `APPLE_API_ISSUER_ID` | The issuer ID |

### What macOS checks

Apple's notarization ticket can be attached to an app, a package or a disk image, but [not to a bare program](https://developer.apple.com/forums/thread/736973). The ticket stays on Apple's servers.

- **Homebrew and the install script:** the download is not marked as quarantined, because [curl and tar do not do that](https://developer.apple.com/forums/thread/706442). macOS does not show the first-run warning, signed or not.
- **A browser download:** the browser marks the archive as quarantined. macOS then looks the program up with Apple on its first run, so the Mac must be online. A program that is not notarized is blocked.

Signing with a Developer ID also keeps the keychain quiet. macOS remembers which program may read the stored sign-in. An ad hoc signature changes with every version, so macOS can ask again after an upgrade.

## The binaries

[build-binaries.mjs](../scripts/build-binaries.mjs) bundles `src/cli.ts` and compiles it with [Bun](https://bun.com/docs/compiler/executables). Bun is in the binary, so the user needs no Node.

| Target | Runs on |
|---|---|
| `darwin-arm64`, `darwin-x64` | macOS 13 or newer |
| `linux-arm64`, `linux-x64` | Linux with glibc 2.17 or newer |

Alpine and other musl systems, and Windows, use npm. The npm package is the Node bundle from `scripts/build.mjs`.

To move to another Bun version, change `bun` in `devDependencies` and do a dry run.

To check that a file came from this repository's workflow:

```bash
gh attestation verify dias-0.2.0-darwin-arm64.tar.gz --repo julianbialowas/dias-cli
```
