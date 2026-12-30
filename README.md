# Lightcone Forest

*Formerly great-filter.*

An information filter for the age of LLM slop. It collects what you choose to read
(feeds, newsletters, Hacker News, Bluesky and Mastodon, and the Reddit posts you scroll past), groups
it into stories, ranks it by rules you own and can inspect, and makes one finite edition a day.
Each edition also records what it left out, and why.

- **Finite:** one edition a day, with a word budget. When you've read it, you're done.
- **Inspectable:** every story's score is explained, and "What was left out" lists the rest with
  the reason. Like or Less like this from either place teaches the filter.
- **Yours:** runs on your machine with the models you choose, hosted or local. Your votes,
  interests, and mutes export to a portable filter file.
- **Signals, not more feeds:** posts from people you follow aren't listed on their own; they show
  which stories they shared and what they said.

![An edition: a lead story with its summary, discussion, and feedback buttons, then what people you follow are discussing](docs/images/edition.png)

![What was left out: each story considered and not shown, with the reason and Like / Less like this buttons](docs/images/left-out.png)

**Status:** 0.4.4 is the fourth release, with fixes. It runs end to end for one reader or a
small group, and it adds what a hosted service needs: signup and invitations, quotas, editions by
email, newsletter forwarding addresses, billing, consent records, and a deploy kit.

## Quick start

You need Docker with Compose, and a language model and an embedding model behind an
OpenAI-compatible API, hosted or local (see [docs/models.md](docs/models.md)).

```sh
git clone https://github.com/508-dev/lightcone-forest.git
cd lightcone-forest
cp .env.example .env      # fill in the required passwords and secrets
docker compose up -d --build
docker compose logs core  # open the one-time setup link printed here
```

The setup link creates your workspace and the instance admin, then Today walks you through
connecting a model and your sources and making your first edition. The core listens on
`127.0.0.1:47801`. To reach it from other devices, see
[docs/self-hosting.md](docs/self-hosting.md#exposing-it-safely).

## Documentation

- [Self-hosting](docs/self-hosting.md): requirements, compose, exposing it safely, backups,
  upgrades, the daily schedule, logs, health, metrics, and checks.
- [Operations runbook](docs/operations.md): hosted deploy, rollback, encrypted backups and restore,
  secret rotation, and incident handling.
- [Models](docs/models.md): hosted and local set-ups, the embedding prefix, changing models, what
  each feature costs.
- [Sources](docs/sources.md): feeds and OPML, Hacker News, newsletters, Bluesky, Mastodon, the
  Reddit extension.
- [Upgrading from great-filter](docs/upgrading.md).
- [Security](SECURITY.md): reporting a vulnerability, the threat model, what is stored encrypted.
- [Changelog](CHANGELOG.md).
- For contributors: [Contributing](CONTRIBUTING.md), [Development](docs/DEVELOPMENT.md), and
  [Architecture](ARCHITECTURE.md) (how the system fits together, and the main design decisions).

## License

[AGPL-3.0-or-later](LICENSE). There is no contributor licence agreement, and the hosted
beta the maintainers run uses this same code.

The pages are set in Newsreader (Production Type), served from the core and from `site/`. It is under the
[SIL Open Font License 1.1](apps/core/src/server/ui/fonts/OFL-Newsreader.txt); the authors are listed in
[`AUTHORS-Newsreader.txt`](apps/core/src/server/ui/fonts/AUTHORS-Newsreader.txt).
