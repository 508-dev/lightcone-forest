# Release checklist (maintainer)

For v0.1.0. Each step is manual and is done once. Later releases follow
[Releasing 0.2.0 and later](#releasing-020-and-later) at the end.

## 1. The name

- [x] **Trademark opinion: done, cleared.** "Lightcone Forest" may be used as the project name.
      Always use the full name; don't shorten it to "Lightcone".
- [x] Keep "Formerly great-filter" in the README for one release, so old links and searches find
      it.

## 2. Licence

- [x] `LICENSE` is the AGPL-3.0 text, unmodified. The README links it.
- [x] Every dependency's licence is compatible with AGPL-3.0. Check with
      `pnpm -r licenses list --prod` (offline: it reads the installed packages) and look for
      anything other than MIT, ISC, BSD, Apache-2.0 or similar. For 0.1.0: MIT, ISC, Apache-2.0,
      BSD-2/3-Clause, 0BSD, BlueOak-1.0.0, and Python-2.0 (`argparse`), which is GPL-compatible.
- [x] No third-party code is vendored without its notice.
- [x] Contributions need a DCO sign-off (`Signed-off-by`); see `CONTRIBUTING.md`.

## 3. Making the repository public

- [x] **Git history: resolved by starting a fresh public repository.** The development
      history stays private; this repository starts from the release tree as its first commit,
      after a privacy scan of that tree.
- [x] `research/` and `var/` are ignored and absent from the tree.
- [x] Replace `<owner>` placeholders in `docs/self-hosting.md`, `.env.example` and the README
      with the real GitHub path (`508-dev/lightcone-forest`).
- [x] Turn on private vulnerability reporting (Settings → Code security), which `SECURITY.md`
      points to.
- [x] Set the repository description and topics (no website yet).
- [x] Protect `main`: require pull requests and the CI check, linear history, no force pushes or
      deletion. Admins can still push a commit that passed CI on its pull request.

## 4. Tagging v0.1.0

- [ ] All tests pass on `main`; the compose check in `docs/self-hosting.md` works on a clean
      machine (first start, setup link, an edition from a feed).
- [x] In `CHANGELOG.md`, change "0.1.0 — unreleased" to the date.
- [x] `package.json` and `packages/schema/src/version.ts` say `0.1.0`; the extension manifest
      has its own version (0.6.0).
- [ ] `git tag -a v0.1.0 -m "Lightcone Forest 0.1.0"` and push the tag. 0.1.0 is an annotated,
      unsigned tag: no signing key is set up for the maintainer's commit identity yet. Set one
      up on GitHub and use `git tag -s` for later releases.
- [ ] Create a GitHub release from the tag with the changelog entry.

## 5. Publishing the image

- [ ] Pushing the `v0.1.0` tag runs `.github/workflows/image.yml`, which publishes
      `ghcr.io/508-dev/lightcone-forest:0.1.0` and `:0.1`.
- [ ] Make the package public in GitHub's package settings and link it to the repository.
- [ ] Check it: on a clean machine, set `LF_IMAGE=ghcr.io/508-dev/lightcone-forest:0.1.0` in
      `.env` and run `docker compose up -d` without `--build`.

## 6. Listing the extension

- [x] Change the add-on ID only if you must: `reddit-capture@great-filter.local` is kept so that
      existing installs keep their settings. A listed add-on can keep it.
- [x] The manifest declares its data collection (`data_collection_permissions`: website content
      and browsing activity), which addons.mozilla.org requires of new add-ons; Firefox 140+
      shows it as a consent prompt at install.
- [ ] Build the zip from `apps/browser-extension/` (only the files the manifest uses) and submit
      it to addons.mozilla.org, listed or self-distributed (signed, unlisted).
- [ ] Privacy policy for the listing: it sends what you see on reddit.com, without usernames,
      only to the server address you enter; nothing goes to us or anyone else.
- [ ] Update `docs/sources.md` with the install link once it is listed.

## 7. Turning on CI

- [x] **Pin every action** in `.github/workflows/*.yml` to a full commit SHA, with the release
      in a comment (`uses: actions/checkout@<40-character SHA> # v7.0.1`), looked up from each
      action's release. Tags can be moved; a SHA can't. To update an action, look up the new
      release's commit and change both the SHA and the comment.
- [x] In the repository's Actions settings, allow GitHub Actions.
- [x] `ci.yml` runs on pull requests and by hand, and needs no secrets. It first passed on the
      pull request that pinned the actions.
- [x] `image.yml` needs `packages: write`, which the workflow requests; no other secret.
- [x] Add the CI check (`test`) as required on `main`.

## Releasing 0.2.0 and later

1. In a pull request: change "Unreleased" in `CHANGELOG.md` to the version and date; set the
   version in `package.json` and `packages/schema/src/version.ts`; change the default image tag in
   `deploy/hosted/` (`compose.yaml`, `compose.inbound.yaml`, `env.example`, `sync-mx-cert.sh`),
   `.env.example`, `docs/operations.md` and `docs/self-hosting.md`; and update the version
   sentence on the site's home page (`site/index.html`). The extension keeps its own version.
2. After it merges with CI green: `git tag -a vX.Y.Z -m "Lightcone Forest X.Y.Z"` on that commit
   and push the tag. The tag is annotated and unsigned until a signing key is set up.
3. The tag runs `image.yml`, which publishes `:X.Y.Z` and `:X.Y`. Check that both tags pull.
4. Create a GitHub release from the tag with the changelog entry.
