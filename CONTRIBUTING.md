# Contributing

Thank you for helping. Bug reports, fixes and small improvements are welcome; for anything larger,
open an issue first so we can agree on the approach before you spend time on it.

- **Security problems:** don't open a public issue. See [SECURITY.md](SECURITY.md).
- **Setting up, commands and tests:** [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).
- **How the system fits together:** [ARCHITECTURE.md](ARCHITECTURE.md).

## Pull requests

- Keep each pull request to one change, with tests. `pnpm typecheck` and `pnpm test` must pass;
  CI runs both.
- Don't add dependencies without discussing it first.
- Never include real personal data in code, tests or fixtures: use invented names, `example.test`
  addresses and made-up feeds.

## Sign-off (DCO)

Every commit must be signed off, certifying that you wrote it or otherwise have the right to submit
it under the project's licence, as described in the
[Developer Certificate of Origin](https://developercertificate.org/). Add the line with
`git commit -s`:

```
Signed-off-by: Your Name <you@example.com>
```

## Licence

Lightcone Forest is licensed under the [AGPL-3.0-or-later](LICENSE). By contributing, you agree
that your contributions are licensed under the same terms.

There is no contributor licence agreement, and there won't be one. Your sign-off is the only
paperwork. Nobody, the maintainers included, can relicense your contribution under other terms.
The hosted service the maintainers plan to run
([roadmap](https://github.com/508-dev/lightcone-forest/issues/42)) uses this same code, in this
repository, under this licence.
