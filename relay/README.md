# Prozen Remote Relay (Developer Notes)

End users do not need this directory or a git checkout—the compiled Worker bundle and self-hosted server are embedded directly inside the standalone `prozen` binary:

- **Terminal help:** `prozen relay --help` and `prozen help relay deploy`
- **User setup guides:** See the [Remote Relay overview](https://prozen-docs.callumarnold.com/relay/) (self-hosted/Docker, per-document commands, roles) and the [Cloudflare Workers & Zero Trust Access setup guide](https://prozen-docs.callumarnold.com/relay/cloudflare/).

## Developing & Deploying from Source

From the repository root (requires [Bun](https://bun.sh/) ≥ 1.2):

```bash
bun install
bun run build:client     # builds browser client + worker asset bundle
bun run build:worker     # bundles relay/dist/worker.mjs for embedding in the CLI
bun test                 # runs unit and relay integration tests
```

To deploy directly from this checkout with Wrangler (instead of `prozen relay deploy cloudflare`):

```bash
bun install && bun run build:client
cd relay && wrangler deploy
```

### Cloudflare Workers Builds (Git-connected deploys)

1. Connect this repository in **Cloudflare Dashboard → Workers & Pages → Create → Workers → Import a repository**.
2. Set **Build command** to `bun install && bun run build:client` and **Deploy command** to `npx wrangler deploy -c relay/wrangler.toml`.
3. Under **Settings → Variables and Secrets**, configure secret `PROZEN_HOST_SECRET` and variables `PROZEN_HOST_EMAIL`, `CF_ACCESS_TEAM_DOMAIN`, and `CF_ACCESS_AUD`, and ensure R2 bucket `prozen-relay-assets` exists.
