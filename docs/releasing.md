# Releasing Fluxmail

The `/release` skill is the normal release interface. It audits compatibility, selects a version, prepares the Common Changelog entry, asks for publication approval, validates the release, opens the release pull request, waits for CI, merges, publishes, resumes failures, and verifies every destination.

The scripts in `scripts/release.mjs` and `scripts/publish.mjs` enforce release invariants. The GitHub workflow performs live publication. This document covers one-time service setup and manual recovery.

## One-time setup

Run the automated checks first:

```bash
pnpm release doctor --json
```

Routine releases use npm trusted publishing through GitHub OIDC. The publish job needs no npm login, npm token, or authenticator code. The normal preflight above does not access private npm account settings.

### GitHub release environment

Create a GitHub environment named `release`. Restrict deployment branches to `main`.

The agent asks for explicit publication approval before it merges and dispatches a release, so the environment does not need required reviewers. Add a reviewer only if the project needs a second approval in the GitHub interface.

The workflow uses the environment name as part of its npm trusted-publisher identity. Do not rename it without updating the workflow and every npm package configuration.

### npm trusted publishers

Configure GitHub Actions as the trusted publisher for these packages:

- `@fluxmail/core`
- `@fluxmail/provider-gmail`
- `@fluxmail/provider-imap`
- `@fluxmail/provider-outlook`
- `fluxmail`

Use the same settings for each package:

- Repository: `fluxmailai/fluxmail`
- Workflow file: `publish-release.yml`
- Environment: `release`
- Permission: `npm publish`

The agent can configure them after setup approval. The equivalent bulk command is:

```bash
for package in \
  @fluxmail/core \
  @fluxmail/provider-gmail \
  @fluxmail/provider-imap \
  @fluxmail/provider-outlook \
  fluxmail
do
  npx --yes npm@11 trust github "$package" \
    --repo fluxmailai/fluxmail \
    --file publish-release.yml \
    --env release \
    --allow-publish \
    --yes
  sleep 2
done
```

The release flow does not audit these private npm settings before publishing. The protected workflow checks the trusted-publisher match through OIDC. If that workflow reports a trust mismatch, or you are changing the publisher settings, run `pnpm release doctor --json --npm-trust` as a separate setup audit. It may require an interactive npm login.

### GHCR Actions access

Connect the `fluxmail` container package to `fluxmailai/fluxmail`. A linked package inherits GitHub Actions access from that repository. The Dockerfile's `org.opencontainers.image.source` label keeps future images linked to the repository.

If preflight reports a mismatch, open the package settings and add `fluxmailai/fluxmail` under Manage Actions access with write permission.

### Repository transfer

The GitHub repository is now `fluxmailai/fluxmail`. npm package names remain `fluxmail` and `@fluxmail/*`. Each package's trusted publisher must name the new repository, with `publish-release.yml` and the `release` environment. Remove the old repository's trust entry after verifying the replacement.

Container releases use `ghcr.io/fluxmailai/fluxmail`. Existing release images were copied with their original tags and digests; the old images remain available for existing installations.

The next npm release carries the MCP Registry name `io.github.fluxmailai/fluxmail`. Publish the new registry listing only after that npm version is available: already-published npm versions still identify `io.github.churichard/fluxmail` and cannot be overwritten. Keep the old registry listing available for those releases. Do not resume a pre-transfer release using the new registry identity.

Release status and verification use the old registry identity through `0.12.0` and the new identity for later versions. Keep historical changelog comparison URLs unchanged so verification can match the published GitHub release notes.

## Agent-driven release flow

Invoke `/release` and let the agent continue until it presents the publication approval packet. The packet includes the selected version, compatibility reasoning, complete changelog entry, base commit, npm tag, Git tag, and destinations. It arrives before the slow checks run, so you can approve while the checks, the code review, and CI run.

Approval authorizes the agent to merge the release pull request and dispatch the protected workflow once every check passes and the release contents are unchanged. If a fix changes the version, changelog or shipped code, the agent asks again. The workflow publishes five npm packages, a multi-platform GHCR image, MCP Registry metadata, a Git tag, and a GitHub Release. It verifies all destinations before it succeeds.

The workflow runs these jobs:

1. `Build release packages` checks the inputs and release metadata, builds the packages, and saves the build output as an artifact.
2. Two `Validate release tree` jobs test that saved build output in parallel. One runs the server package tests. The other runs lint, formatting, typecheck, contract, and docs checks and the remaining tests.
3. `Build linux/amd64 image` and `Build linux/arm64 image` run during validation, each on a runner of that architecture. They copy the saved build output into the image so it runs the validated code. Each job pushes its image to GHCR by digest without a tag and saves the digest as an artifact. They reuse dependency layers from the GitHub Actions cache, which GitHub keeps for seven days after its last use.
4. `Publish approved release` starts after both validation jobs and both images succeed. It runs in the `release` environment, publishes npm, joins the two platform images under the version and channel tags with `docker buildx imagetools create`, and then publishes the MCP Registry metadata, Git tag, and GitHub Release.

Nothing is tagged or published before validation passes. A run that fails after the image jobs leaves untagged platform images in the GHCR package. Release status ignores them, and you can delete them from the package settings.

The release state lives in GitHub and the registries. Running `/release` again resumes an open pull request, a failed workflow, or a partial publication without relying on a local progress file.

## Manual inspection and recovery

Inspect destination state without writing anything:

```bash
pnpm release status --version <version> --json
```

Verify a completed release:

```bash
pnpm release verify \
  --version <version> \
  --sha <release-sha> \
  --npm-tag <latest-or-next>
```

When a workflow publish job fails after validation, rerun only the failed job. It reuses the saved package build and image digests, skips existing immutable versions, and starts at the first missing destination. Those artifacts expire after one day. After that, rerun the whole workflow, which builds new platform images from the same commit.

For the active release, a retry repairs a missing or stale Docker `latest` or `next` tag without rebuilding the image. A historical retry leaves newer npm and Docker channel tags unchanged.

Stop instead of retrying when Docker exists before every npm package, an existing npm version has the wrong channel tag without a consistent newer release, a published GitHub Release has a missing destination, a Git tag points to the wrong commit, or a draft GitHub Release has uploaded assets.

## Local fallback

Use local publishing only when GitHub Actions is unavailable. It requires separate approval because it replaces the normal OIDC and workflow controls.

Local publishing cannot use GitHub Actions OIDC, so npm may require an authenticator code in this fallback.

Authenticate to npm and GitHub first. The GitHub CLI token needs `write:packages`:

```bash
npm whoami
gh auth refresh --hostname github.com --scopes write:packages
```

Then publish from a clean checkout of the approved commit:

```bash
pnpm release publish \
  --version <version> \
  --sha <release-sha> \
  --npm-tag <latest-or-next> \
  --resume
```

## Claude Code plugin

The plugin source lives in `integrations/claude-code` and serves Claude Code and Codex. Claude Code reads `.claude-plugin/plugin.json` and `.mcp.json`. Codex reads the Agent Plugins files `plugin.json` and `mcp.json`, which take precedence over the Claude Code manifest when both are present. `pnpm plugin:build` generates them from the Claude Code manifest, so they are not kept in the source. Codex rejects a server entry with fields outside the Agent Plugins schema, so the plugin cannot raise its 30-second startup timeout. The version in both manifests and the exact `runtime/package.json` dependency match the Fluxmail packages. `pnpm release prepare` updates both, and release validation and CI reject mismatches. The MCP configuration runs the bundled `launch.mjs` through Node.js. The launcher installs from `runtime/package-lock.json` into the plugin data directory (`CLAUDE_PLUGIN_DATA` in Claude Code, `PLUGIN_DATA` in Codex) with lifecycle scripts disabled. No install scripts are needed because `better-sqlite3` and `@node-rs/argon2` ship prebuilt Node-API binaries. Installation output goes to stderr to preserve the MCP stream.

After a successful stable release, Publish release builds the bundle and publishes it to the standalone `claude-code-plugin` branch. The repository's marketplace (`.claude-plugin/marketplace.json`) installs the plugin from that branch in both clients. Its entry uses a Git URL source because Codex skips GitHub sources. The Claude directory submission also uses the branch. `pnpm plugin:check` fails if the marketplace entry points elsewhere, pins a commit or version, or its name or description drifts. Prereleases do not update that branch. Historical release retries skip the refresh when npm latest points to another version.

For plugin configuration or API compatibility changes between releases, merge the bundle changes into main and run the Refresh Claude Code plugin workflow. Main must still match npm latest. If main contains an unreleased version, publish the stable release first. Both workflows serialize plugin updates, create ordinary commits, and push without force. Identical bundles produce no commit. Claude Code and Codex offer an update only when the plugin version changes, so a refresh at the same version reaches new installs but not existing ones until the next stable release.

Run `pnpm plugin:check` locally to validate the source. `pnpm plugin:sync` updates the manifest and runtime dependency versions from the packages. Once that version is available on npm, `pnpm plugin:build` writes a complete bundle to `.context/claude-code-plugin`, including its generated lockfile. The lockfile is generated after npm publication because it needs the released workspace packages. It is committed on the standalone plugin branch, not maintained in the source template.

Publication reuses the previous branch lockfile for the same Fluxmail version, so retries and wrapper updates retain the reviewed dependency versions. The build checks registry URLs, exact versions, integrity hashes, and the directory review limits of 512 files and 256 KiB per file. `pnpm plugin:publish` refreshes the submitted branch from the current checkout and requires the same stable version check. Anthropic controls directory approval; updating the source branch does not approve or resubmit the listing automatically.

## Antigravity plugin

`integrations/antigravity` is the plugin submitted to Google's Antigravity Marketplace. It only points Antigravity at Fluxmail Cloud's hosted MCP server, so releases don't update it and its version is separate from the Fluxmail packages. Raise the version in its `plugin.json` when you change the plugin, because installed copies detect updates from it. Before you merge a change, run `agy plugin validate --strict integrations/antigravity` with Google's Antigravity CLI.
