# Release checklist (maintainer)

For v0.1.0. Each step is manual and is done once.

## 1. The name

- [x] **Trademark opinion: done, cleared.** "Lightcone Forest" may be used as the project name.
      Always use the full name; don't shorten it to "Lightcone".
- [ ] Keep "Formerly great-filter" in the README for one release, so old links and searches find
      it.

## 2. Licence

- [ ] `LICENSE` is the AGPL-3.0 text, unmodified. The README links it.
- [ ] Every dependency's licence is compatible with AGPL-3.0. Check with
      `pnpm licenses list --prod` (offline: it reads the installed packages) and look for
      anything other than MIT, ISC, BSD, Apache-2.0 or similar.
- [ ] No third-party code is vendored without its notice.
- [ ] Decide whether contributions need a DCO sign-off (recommended: yes, `Signed-off-by`).

## 3. Making the repository public

- [x] **Git history: resolved by starting a fresh public repository.** The development
      history stays private; this repository starts from the release tree as its first commit,
      after a privacy scan of that tree.
- [ ] `research/` and `var/` are ignored and absent from the tree.
- [ ] Replace `<owner>` placeholders in `docs/self-hosting.md`, `.env.example` and the README
      with the real GitHub path.
- [ ] Turn on private vulnerability reporting (Settings → Code security), which `SECURITY.md`
      points to.
- [ ] Set the repository description, topics and website.
- [ ] Protect `main`: require pull requests and the CI check.

## 4. Tagging v0.1.0

- [ ] All tests pass on `main`; the compose check in `docs/self-hosting.md` works on a clean
      machine (first start, setup link, an edition from a feed).
- [ ] In `CHANGELOG.md`, change "0.1.0 — unreleased" to the date.
- [ ] `package.json` and `packages/schema/src/version.ts` say `0.1.0`; the extension manifest
      has its own version.
- [ ] `git tag -s v0.1.0 -m "Lightcone Forest 0.1.0"` and push the tag.
- [ ] Create a GitHub release from the tag with the changelog entry.

## 5. Publishing the image

- [ ] Pushing the `v0.1.0` tag runs `.github/workflows/image.yml`, which publishes
      `ghcr.io/<owner>/lightcone-forest:0.1.0` and `:0.1`.
- [ ] Make the package public in GitHub's package settings and link it to the repository.
- [ ] Check it: on a clean machine, set `LF_IMAGE=ghcr.io/<owner>/lightcone-forest:0.1.0` in
      `.env` and run `docker compose up -d` without `--build`.

## 6. Listing the extension

- [ ] Change the add-on ID only if you must: `reddit-capture@great-filter.local` is kept so that
      existing installs keep their settings. A listed add-on can keep it.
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
- [ ] `ci.yml` runs on pull requests and by hand. Run it once by hand on `main` and check it
      passes (it needs no secrets).
- [ ] `image.yml` needs `packages: write`, which the workflow requests; no other secret.
- [ ] Add the CI check as required on `main`.
