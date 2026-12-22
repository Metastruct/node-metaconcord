# node-metaconcord

## [Objective](https://hackmd.io/SwE_rpqESKSfV0LMvBd0Kw?both)

## Setup

Strip the file names of `*.example.json` from the `.example` bits, and configure all the fields as you wish.

Although, I doubt this can be useful for anyone other than Meta Construct as-is. It will probably work with some tuning but you're better off forking the project to make your own changes and additions.

Of course, you'll need the [gmod-metaconcord](https://github.com/Metastruct/gmod-metaconcord) add-on installed on your server to allow for communication with this service.

### Production

```bash
# Build the docker image
$ docker build -t node-metaconcord .

# Run it!
# (preferably in compose or something, with volumes and a restart policy)
$ docker run -d -t \
    -v ./instance/config:/app/config \
    -v ./instance/database:/app/database \
    -v ./instance/data:/app/data \
    -e METACONCORD_DB_PATH=database/metaconcord.db \
    node-metaconcord
```

### Development

```bash
# Install dependencies
$ npm install

# Go wacky
$ npm run build
$ npm run dev

# OPTIONAL: Install git pre-commit hooks
# for automatically checking for issues before committing
$ npm run dev:enable-git-hooks
```

## Database migrations

#### ⚠️ Don't change existing migrations and never edit the live database by hand, as those changes will be untracked and could conflict with future migrations that assume a wrong pre-existing schema.

This project uses `kysely` to interface the local SQLite database.  
The schema is defined using  migrations that can be applied one after the other in order to version-control changes and make every change up- and down-gradable.  
They are also used to auto-generate TypeScript definitions for proper type-checking (see `generate:db-types`).

On every boot of the app, every migration not yet applied to the database is executed automatically. This also applies to the production environment and is actually the only way database changes are applied in production.

Migrations are ordered alphanumerically, so when adding new migrations, make sure they come last or there will be conflicts reported.  
→ Prefix filenames with the creation date (`YYYY-MM-DD_migrationname.ts`). If you add multiple migrations on the same day, make sure each new filename sorts after any migration already pushed.

```bash
# Upgrade database by one step
npm run migrate:up

# Downgrade database by one step
npm run migrate:down

# Upgrade database all the way up (this is what the app does on start)
npm run migrate:latest

# Use the included template to create a new migration file with the given name.
npm run migrate:make "rename starboard column"
```

## Discord relay and crosschat

The relay channel in Discord is server 9 on [crosschat](https://github.com/Metastruct/crosschat_mqtt), the MQTT chat between the game servers and the webchat (`app/services/crosschat`). Somebody who writes there joins right before their message, with the Steam account they linked, and leaves after 15 quiet minutes.

`config/crosschat.json` has the broker login; with an empty `mqtt.server` it is off. A game server that isn't on crosschat, or lost it, uses the relay in the gamebridge (`ChatPayload`) instead, decided for every message.

## Accounts and website auth (metastruct.net)

One account per person (`services/Accounts`, Postgres tables `accounts`, `account_links`, `link_codes`, created on start), with any number of linked platforms. Discord, Steam (OpenID), GitHub and GitLab log in and link through `/auth/<provider>`; Steam and Minecraft can also be linked from game chat: the profile page hands out a code and the player types `METACONCORD_LINK <code>` on any relayed server. The chat relays catch it before Discord sees it. The session is the `mcSession` cookie (30 days), resolved to the account on every request (`webapp/api/auth/session.ts`).

Roles are derived, never edited, and recomputed on login, on link changes, hourly while the site is used, and by an hourly sweep over every account (one member listing per GitHub team, cached Steam groups, so the cost does not grow with the account count). GitHub teams of `org` map to roles through `config/github.json` (`roles`, team slug to `administrator`, `developer` or `trial-developer`), and public Steam groups map to roles through `config/accounts.json` (`steamGroups`, group id64 to role: Metastruct Admins grants `developer`, Meta Construct Developers grants `administrator`). Only links proven by OAuth, OpenID or a code count; links imported from the old `discord_tokens` table are display only until re-verified. Linking a platform that belongs to another account merges that account into the current one when the platform is its only proven login (someone who signed up once per platform); otherwise the link is refused and they unlink it from the other account first.

- `administrator`: everything, including the dashboard
- `developer`: rocket, history editor, bans, private addon sources
- `trial-developer`, players: profile, linking, own ban appeal

GitHub uses two apps in `config/github.json`:

- An OAuth App under `oauth` for login: callback URL `<webapp.url>/auth/github/callback`, scopes in `oauth.scope` (`read:user user:email`, identity only). The token is kept encrypted on the GitHub link. The history editor additionally needs the `public_repo` write scope (enough because the history repo is public): when a token lacks it, a mutation answers `401 {"error":"github_reauth"}` and the site sends them to `/auth/github?editor=1`, which adds `public_repo` to the login scopes.
- A GitHub App (`appId`, `privateKey`, `installationId`) installed on the `Metastruct` org for webhooks, reading the history file and team lookups. Permissions: `Contents: read & write`, `Members: read` (the user token is the fallback).

GitLab needs an application on gitlab.com with the `read_user` scope and callback `<webapp.url>/auth/gitlab/callback`, in `config/gitlab.json` under `oauth`. Discord uses the existing Linked Roles application (`/discord/link` is both the login start and what the Linked Roles button points to).

Linked Roles metadata (`services/DiscordMetadata`, schema registered with Discord on start when it differs): `banned` (boolean), `dev` (integer, at least: 1 trial developer, 2 developer, 3 administrator, the highest role wins), `coins` and `time` (integers, at least). Cumulative linked roles: trial developer `dev >= 1`, developer `dev >= 2`, administrator `dev >= 3`, so an administrator holds all three. Metadata is pushed on Discord login, on role changes, on ban events and through `/discord/link/:id/refresh`.

`config/webapp.json` needs `siteUrl`, `allowedOrigins` (CORS with credentials) and `cookieDomain` (`.metastruct.net` so the session cookie is shared with the site).

## Admin dashboard (metaconcord.metastruct.net)

`GET /` serves an admin dashboard for administrators: live process output (stdout and stderr, captured in a 2000 line ring buffer), a REPL that runs JS inside the process (`MetaConcord` is a global) or bash inside the container, and an editor for `config/*.json`. Every REPL command and config edit is logged with the account name.

Config edits are written to the directory the process loaded its JSON from (`dist/config` in the image). Configs are imported at startup, so edits only apply after a restart. The Restart button exits the process and relies on the container restart policy.

Dashboard routes: `GET /dashboard/logs`, `GET /dashboard/config`, `PUT /dashboard/config/:name`, `POST /dashboard/restart`, websocket `/dashboard/ws`. The login flow is shared with the website, `/auth/github?target=self` lands back on this host instead of `siteUrl`.

Game servers read accounts with the gamebridge token in `X-Auth-Token`: `GET /accounts/staff?provider=steam|minecraft` (platform id, platform name, roles of every account with a role and a proven link there, trial developers included) and `GET /accounts/steam/:steamId64` or `/accounts/minecraft/:uuid` (name, roles, linked platforms, 404 `no account` without a proven link). aowl and the Minecraft mod rank from the first on boot and from the second on join.

Routes: `GET /auth/<provider>?redirect=/path` and `/auth/<provider>/callback` for `github`, `gitlab`, `steam`, `discord`, `GET /auth/me`, `POST /auth/logout`, `DELETE /auth/links/:provider`, `POST /auth/link-code`, `GET /history`, `POST /history/events`, `PUT /history/events/:id`, `DELETE /history/events/:id`, `GET /discord/guild/widget`, `GET /join/:label`, plus the `/discord`, `/github`, `/gitlab`... short links.
