# NextGen Football platform

The platform is one Node.js/Express service that serves the public website, API, documentation, application form, status page, and protected admin/log pages. Railway deploys it from the repository's `/platform` root directory.

## Railway deployment

Create a Railway service from `SimplyUncool/NGF-Core` and set:

- Root Directory: `/platform`
- Start Command: `npm start`
- `PORT=3100`
- `DATABASE_URL`: the same Neon PostgreSQL connection string used by the bot
- `DISCORD_BOT_TOKEN`: bot token for live Discord roster and bot status checks
- `SL_DISCORD_GUILD_ID`: target Discord server ID
- `ROBLOX_VERIFY_UPSTREAM`: private Railway URL for the bot verification listener, e.g. `http://bot.railway.internal:3000` if the bot service is named `bot`

The server binds to `0.0.0.0:$PORT`. Attach `superleague.site` and `*.superleague.site` to this platform service, both targeting port `3100`. The wildcard routes all league subdomains to this service; requests to `verify.superleague.site` are proxied privately to the bot service.

## Neon persistence

At startup the platform creates its schema if it does not already exist. It does not depend on the bot starting first.

- `ngf_bot_state_files`: bot-managed JSON state, read by the platform for team and Roblox identity lookups.
- `ngf_platform_applications`: submitted applications.
- `ngf_platform_audit`: audit events and security-event ingestion.
- `ngf_platform_data`: matches, standings, and configured player JSON payloads.

On first startup, existing legacy local JSON/JSONL files are imported when the corresponding Neon table/key is empty. Once Neon is configured, new application and audit writes and matches/standings/player reads use PostgreSQL rather than the container filesystem.

The bot service must also have the same `DATABASE_URL` and `PORT=3000`. Its verification listener binds to `0.0.0.0:3000`; the platform forwards requests for `verify.superleague.site` to it over Railway private networking. The bot's Neon bridge creates and maintains `ngf_bot_state_files`; the platform creates that table defensively so startup order does not matter. Encrypted pending Roblox OAuth sessions are also stored in Neon.

## Environment variables

- `DATABASE_URL`: Neon connection string.
- `PORT`: Railway listener port; use `3100` for the platform and `3000` for the bot if setting fixed ports.
- `SL_DISCORD_GUILD_ID`, `DISCORD_BOT_TOKEN`: Discord roster integration.
- `ROBLOX_VERIFY_UPSTREAM`: private Railway URL for the bot verification listener.
- `SL_APPLICATION_WEBHOOK_URL`: optional Discord webhook for new applications.
- `SL_AUDIT_INGEST_SECRET`: random secret required by `POST /api/v1/audit`.
- `SL_PRIVATE_UI_ENABLED=true`, `SL_ADMIN_USERNAME`, `SL_ADMIN_PASSWORD`: enable Basic-auth protected admin and logs pages only after setting strong credentials.
- `SL_REDIRECTS_JSON`: JSON object mapping redirect keys to HTTPS URLs.
- `SL_MATCHES_FILE`, `SL_STANDINGS_FILE`, `SL_APPLICATIONS_PATH`, `SL_AUDIT_LOG_PATH`: optional legacy import paths; they are not the live store when Neon is configured.

## Routes

- `GET /health`
- `GET /api/v1/health`
- `GET /api/v1/teams`, `/players`, `/matches`, `/standings`
- `GET /api/v1/roblox/:id`, `/discord/:id`
- `POST /api/v1/applications`
- `GET /status.json`
- `POST /api/v1/audit` (requires `X-SL-Audit-Secret`)

The public API returns normalized records, never raw database contents.
