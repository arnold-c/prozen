# Prozen Remote Relay (Cloudflare Workers + SQLite Durable Objects + R2)

Air-gapped collaborative editing host for Prozen. Collaborators edit prose, add anchored comments, view tree-structured change history, roll back non-destructively, and branch drafts—**without ever accessing your machine, repo, or Quarto/Julia/R/Python runtime**.

## 1. Deploy to Cloudflare

```bash
# Build the browser client bundle first
bun run build:client

# Create the R2 bucket for content-addressed Pass-1 HTML & figures
wrangler r2 bucket create prozen-relay-assets

# Generate and store a strong host admin secret (min 16 chars)
openssl rand -hex 32 | wrangler secret put PROZEN_HOST_SECRET

# Deploy Worker + SQLite Durable Object
cd relay
wrangler deploy
```

## 2. Put Cloudflare Zero Trust Access in front (OAuth + 2FA + Email OTP)

1. In Cloudflare Zero Trust Dashboard → **Access → Applications → Add an application → Self-hosted**:
   - **Domain**: e.g. `prozen.yourdomain.com`
   - **Identity Providers**: enable **GitHub OAuth** and/or **Google OAuth** (inherits their 2FA/passkeys) + **One-time PIN** (for allowlisted university/org emails).
   - **Collaborator Policy**: allow your collaborator emails / GitHub org.
   - **Host CLI Service Auth Policy**: create an **Access Service Token** (`CF-Access-Client-Id` + `CF-Access-Client-Secret`) with a **Service Auth** policy for `/admin/*`.
2. Copy the Application **AUD** tag and your team domain (`<team>.cloudflareaccess.com`) into `relay/wrangler.toml` under `[vars]` (`CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, `PROZEN_HOST_EMAIL`), and re-run `wrangler deploy`.

## 3. Publish, refresh, and pull from your local machine

```bash
export PROZEN_RELAY_URL="https://prozen.yourdomain.com"
export PROZEN_RELAY_TOKEN="<same value as PROZEN_HOST_SECRET>"
export CF_ACCESS_CLIENT_ID="<service-token-client-id>"
export CF_ACCESS_CLIENT_SECRET="<service-token-client-secret>"

# Initial publish (runs Pass 1 locally, uploads ONLY rendered HTML + referenced figures + .qmd text)
prozen publish paper.qmd --allow alice@uni.edu,bob@uni.edu --commenters reviewer@uni.edu

# Refresh figures/tables after updating local code (preserves all collaborator prose & branches!)
prozen publish paper.qmd --update

# Inspect remote revision tree & branches
prozen log paper.qmd

# Pull back safely (runs local prose-only verification + 3-way merge + diff preview)
prozen pull paper.qmd --dry-run
prozen pull paper.qmd --apply --jj

# Revoke when finished
prozen revoke paper.qmd
```
