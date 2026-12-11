# Prozen Remote Relay — Setup Guide (Cloudflare Workers or Self-Hosted)

Air-gapped collaborative editing host for Prozen. Collaborators edit prose, add anchored comments, view tree-structured change history, roll back non-destructively, and branch drafts—**without VPNs, without touching your local filesystem, and without any access to Quarto, Julia, R, or Python**.

You can host the relay in two ways from the **single `prozen` binary** (no cloned git repo required):
1. **Cloudflare Workers + SQLite Durable Objects + R2** (serverless, $0 free tier): run `prozen relay deploy cloudflare` (uses `wrangler`/`cf` under the hood and automatically saves `~/.config/prozen/relay.json`).
2. **Self-hosted on any Linux server, VPS, university machine, or Docker** (no Cloudflare lock-in): run `prozen relay serve` directly with persistent SQLite + either local disk storage or **any S3-compatible bucket** (AWS S3, Backblaze B2, Tigris, DigitalOcean Spaces, MinIO, Cloudflare R2), or export a ready-to-run Docker + Caddy bundle with `prozen relay export docker --out-dir ./relay-docker --domain prozen.yourdomain.com`.

---

## Fast Path (From the Standalone `prozen` Binary — No Repo Needed)

```bash
# 1. Authenticate Wrangler once
bunx wrangler login

# 2. Activate R2 once in the Cloudflare Dashboard (Storage & Databases -> R2 Object Storage)
# 3. Deploy the relay Worker, create the private R2 bucket, upload PROZEN_HOST_SECRET,
#    and save ~/.config/prozen/relay.json automatically:
prozen relay deploy cloudflare --host-email you@yourdomain.com

# 4. Verify & publish any Quarto document from any folder!
prozen relay status
prozen publish paper.qmd --with-tokens
```

Once you set up a custom domain + Cloudflare Zero Trust Access (Steps 5–6 below), re-run with your domain and Access tags to lock down `workers.dev` and enable OAuth/2FA verification:

```bash
prozen relay deploy cloudflare \
  --domain prozen.yourdomain.com \
  --no-workers-dev \
  --host-email you@yourdomain.com \
  --cf-team-domain myresearchlab.cloudflareaccess.com \
  --cf-aud <your-application-aud-tag> \
  --cf-client-id <service-token-client-id> \
  --cf-client-secret <service-token-client-secret>
```

*(Prefer to inspect or customize the generated `wrangler.toml` before deploying? Run `prozen relay export cloudflare --out-dir ./my-relay` instead.)*

---

## Detailed Manual Walkthrough (Cloudflare Workers from Scratch)

### Before You Start: Do I Use a Template or Connect a Git Repo?

**Neither is required.**

When you open the Cloudflare Dashboard under **Workers & Pages**, Cloudflare offers *"Start with a template"* or *"Import a repository (Connect to Git)"*. For Prozen, you do **not** need to click either of those:

- `prozen relay deploy cloudflare` (or running `bunx wrangler deploy` inside `relay/` from a repo checkout — never pass a `.qmd`/`.html` file!) **automatically creates** the Worker (`prozen-relay`), provisions the SQLite Durable Object (`ProzenSessionDO`), and attaches the private R2 bucket (`prozen-relay-assets`).
- *(Optional)* If you later want Cloudflare to auto-deploy whenever you push to GitHub/GitLab, see [Optional: Connecting a Git Repo Instead of CLI Deploys](#optional-connecting-a-git-repo-instead-of-cli-deploys) at the bottom.

### Cost & Prerequisites

Everything in this stack runs on **Cloudflare's Free tier** for typical academic / small-team usage:
- **Workers + SQLite Durable Objects (Free plan):** 100,000 requests/day and 13,000 GB-s/day.
- **R2 Object Storage (Free tier):** 10 GB/month storage, 1M writes/month, 10M reads/month, **$0 egress fees**. *(Cloudflare requires a payment method on file to activate R2 even when staying inside the $0 free tier.)*
- **Cloudflare Zero Trust Access (Free plan):** up to 50 users with GitHub/Google OAuth + 2FA + Email One-Time PIN.
- **Prerequisites on your machine:**
  - [Bun](https://bun.sh/) ≥ 1.2 (`bun --version`)
  - A Cloudflare account (and ideally a domain on Cloudflare DNS so you can host at e.g. `prozen.yourdomain.com` behind Zero Trust Access).
  - You do **not** need to install `wrangler` globally — we run it via `bunx wrangler` (or `npx wrangler`).

---

## Step 1: Authenticate Wrangler with Your Cloudflare Account

From anywhere in your terminal:

```bash
bunx wrangler login
```

This opens a browser tab asking you to authorize Wrangler with your Cloudflare account. Click **Allow**, then confirm your login in the terminal:

```bash
bunx wrangler whoami
```

---

## Step 2: Activate R2 and Create the Private Asset Bucket

1. **One-time Dashboard activation:** In the [Cloudflare Dashboard](https://dash.cloudflare.com/), go to **Storage & Databases → R2 Object Storage** and click **Purchase R2 Plan** (the free tier is $0/month up to 10 GB; Cloudflare just asks for a billing method on file).
2. **Create the bucket from your terminal** (matching `bucket_name = "prozen-relay-assets"` in `relay/wrangler.toml`):

```bash
cd relay
bunx wrangler r2 bucket create prozen-relay-assets
```

> **Security note:** Leave this bucket **100% private**. Do **not** enable public `r2.dev` access, do **not** attach a public custom domain to the R2 bucket, and do **not** create R2 S3 API keys. The Worker accesses the bucket privately via Cloudflare's native R2 Binding (`env.ASSETS_BUCKET`), enforcing per-user auth and instant revocation on every asset request.

---

## Step 3: Build the Browser Client & Deploy the Worker

From the **repository root**, build the browser runtime bundle (this generates `client/dist/worker-assets.ts`, which Wrangler bundles directly into the Worker):

```bash
bun install
bun run build:client
```

Now deploy the Worker + SQLite Durable Object from the `relay/` directory:

```bash
cd relay
bunx wrangler deploy
```

What `wrangler deploy` does automatically on this first run:
- Creates the Worker named `prozen-relay` in your Cloudflare account.
- Runs Durable Object migration `v1` (`new_sqlite_classes = ["ProzenSessionDO"]`), provisioning SQLite storage for each published document session.
- Binds your private R2 bucket (`prozen-relay-assets`) as `ASSETS_BUCKET`.
- Prints your Worker URL, e.g. `https://prozen-relay.<your-subdomain>.workers.dev`.

Verify that the Worker is live:

```bash
curl https://prozen-relay.<your-subdomain>.workers.dev/health
# Expected output:
# {"status":"ok","mode":"prozen-relay"}
```

---

## Step 4: Generate and Store Your Host Admin Secret

Your local `prozen publish` / `pull` / `log` / `revoke` commands authenticate against `/admin/*` using a dedicated host-only secret (`PROZEN_HOST_SECRET`, minimum 16 characters). Collaborator logins can **never** call `/admin/*`.

Generate a strong random secret, save it in your password manager (and shell environment as `PROZEN_RELAY_TOKEN`), and upload it to Cloudflare as an encrypted Worker secret:

```bash
# Generate a 64-character hex secret and print it so you can save it safely
PROZEN_RELAY_TOKEN="$(openssl rand -hex 32)"
echo "Save this as PROZEN_RELAY_TOKEN: $PROZEN_RELAY_TOKEN"

# Upload it to the Cloudflare Worker (must be run inside relay/)
cd relay
printf '%s' "$PROZEN_RELAY_TOKEN" | bunx wrangler secret put PROZEN_HOST_SECRET
```

*(Note: `wrangler secret put` encrypts the secret on Cloudflare; you never put `PROZEN_HOST_SECRET` in `wrangler.toml` or Git.)*

---

## Step 5: Attach a Custom Domain & Lock Down `*.workers.dev`

Using a subdomain on a domain you already manage in Cloudflare (for example, `prozen.yourdomain.com`) lets you put Cloudflare Zero Trust Access cleanly in front of the relay.

1. In the Cloudflare Dashboard, go to **Compute (Workers) → Workers & Pages → `prozen-relay`**.
2. Open **Settings → Domains & Routes**.
3. Click **Add → Custom Domain**, type `prozen.yourdomain.com`, and click **Add domain**.
   - Cloudflare automatically creates the DNS record and provisions an HTTPS certificate (usually takes 10–30 seconds).
   - *(Alternatively, you can add `routes = [{ pattern = "prozen.yourdomain.com", custom_domain = true }]` to `relay/wrangler.toml` and re-run `bunx wrangler deploy`.)*
4. Test the custom domain:
   ```bash
   curl https://prozen.yourdomain.com/health
   ```
5. **Important once Step 6 (Zero Trust Access) is active:** Back in **Settings → Domains & Routes**, click the `...` menu next to `prozen-relay.<your-subdomain>.workers.dev` and **Disable** the `workers.dev` route (or set `workers_dev = false` in `relay/wrangler.toml`). That ensures all traffic must pass through `prozen.yourdomain.com` and Cloudflare Zero Trust Access!

> **Want to quick-test without a custom domain or Zero Trust first?**
> You can skip Step 6 temporarily and publish directly to `https://prozen-relay.<your-subdomain>.workers.dev` using capability links (`prozen publish paper.qmd --with-tokens`). Come back to Step 6 before sharing sensitive manuscripts so collaborators authenticate with OAuth / 2FA.

---

## Step 6: Put Cloudflare Zero Trust Access in Front (OAuth + 2FA + Email OTP)

Zero Trust Access sits at Cloudflare's edge in front of `prozen.yourdomain.com` so unauthenticated visitors never even reach your Worker. Inside the Worker, Prozen **also** cryptographically verifies the signed RS256 Cloudflare Access JWT on every request (defense-in-depth).

### 6a. One-Time Zero Trust Onboarding

1. In the left sidebar of the Cloudflare Dashboard, click **Zero Trust** (which opens `one.dash.cloudflare.com`).
2. If it's your first time:
   - Choose a team name (e.g. `myresearchlab`) → your team domain becomes **`myresearchlab.cloudflareaccess.com`**.
   - Select the **Zero Trust Free** plan (up to 50 users, $0/month).

### 6b. Configure Login Methods (Identity Providers)

Go to **Settings → Authentication → Login methods**:

- **One-time PIN** is enabled by default — collaborators enter their email address and receive a 6-digit login code. This works for any university or company email with zero extra setup.
- *(Recommended)* Click **Add new** to also enable **GitHub** and/or **Google** OAuth so collaborators sign in using their existing accounts (automatically inheriting their GitHub/Google 2FA and passkeys). Cloudflare shows step-by-step instructions for creating the OAuth app in GitHub/Google.

### 6c. Create a Service Token for Your Local `prozen` CLI

Because Zero Trust Access puts a login screen in front of `prozen.yourdomain.com`, your terminal CLI (`prozen publish`, `pull`, `log`, `revoke`) needs a machine-to-machine **Service Token** to pass through Access cleanly:

1. In Zero Trust Dashboard, go to **Access → Service Auth → Service Tokens**.
2. Click **Create Service Token**, name it `prozen-host-cli`, pick a duration (e.g. 1 year), and click **Generate token**.
3. Copy **both** values immediately (the secret is only shown once!) into your password manager:
   - **Client ID** → `CF_ACCESS_CLIENT_ID`
   - **Client Secret** → `CF_ACCESS_CLIENT_SECRET`

### 6d. Create the Self-Hosted Access Application & Policies

1. Go to **Access → Applications → Add an application → Self-hosted**.
2. **Application Configuration:**
   - **Application name:** `Prozen Relay`
   - **Session Duration:** `24 hours` (or `7 days`)
   - **Public hostname:** Subdomain `prozen`, Domain `yourdomain.com` (leave **Path** blank so Access protects the entire relay, including `/s/*` and `/admin/*`).
3. **Policies — add TWO policies:**
   - **Policy 1 (Interactive browser login for you + collaborators):**
     - **Policy name:** `Collaborators`
     - **Action:** `Allow`
     - **Include rule:** Choose **Emails** (list your email and collaborator emails) and/or **Emails ending in** (e.g. `@university.edu`) or **GitHub Organizations**.
     - *(Tip: Even if you allow a broader domain like `@university.edu` at the Access layer, each published Prozen session still enforces its own exact per-paper `--editors` / `--commenters` / `--viewers` email allowlist inside the Worker!)*
   - **Policy 2 (Host CLI access via Service Token):**
     - **Policy name:** `Host CLI Service Auth`
     - **Action:** **`Service Auth`** *(important: choose **Service Auth**, NOT **Allow**, so CLI requests bypass the interactive login screen!)*
     - **Include rule:** Choose **Service Token** → select `prozen-host-cli`.
4. **Authentication / Login Methods:** Ensure **One-time PIN** (and GitHub/Google if configured) are enabled.
5. Save the application.
6. Open the newly created **Prozen Relay** application overview and copy its **Application Audience (AUD) Tag** (a long hex string).

### 6e. Wire Zero Trust Verification into `relay/wrangler.toml` & Re-deploy

Open `relay/wrangler.toml` and uncomment/fill in `[vars]` at the bottom:

```toml
# Optional: disable *.workers.dev once custom domain + Access are live
workers_dev = false

[vars]
PROZEN_HOST_EMAIL = "you@yourdomain.com"
CF_ACCESS_TEAM_DOMAIN = "myresearchlab.cloudflareaccess.com"
CF_ACCESS_AUD = "paste-your-application-audience-aud-tag-here"
```

Re-deploy so the Worker picks up those environment variables:

```bash
cd relay
bunx wrangler deploy
```

> **Note:** `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, and `PROZEN_HOST_EMAIL` are non-secret configuration values, while `PROZEN_HOST_SECRET` stays encrypted on Cloudflare via `wrangler secret put`. If you keep this repo public, avoid committing your personal `[vars]` (or deploy from a private fork / keep them in a local uncommitted override).

---

## Step 7: Configure Your Local Shell & Run Publish → Collaborate → Pull

Add these to your shell profile (`~/.zshrc` / `~/.bashrc`) or a local `.env` loader (never commit them to a repo!):

```bash
export PROZEN_RELAY_URL="https://prozen.yourdomain.com"
export PROZEN_RELAY_TOKEN="<same secret you uploaded as PROZEN_HOST_SECRET>"
export PROZEN_HOST_EMAIL="you@yourdomain.com"

# Required when Cloudflare Zero Trust Access is enabled:
export CF_ACCESS_CLIENT_ID="<service-token-client-id>"
export CF_ACCESS_CLIENT_SECRET="<service-token-client-secret>"
```

Now test the complete air-gapped workflow on any Quarto document:

```bash
# 1. Render Pass-1 locally and publish HTML + allowlisted figures + .qmd prose
prozen publish paper.qmd \
  --editors alice@uni.edu,bob@uni.edu \
  --commenters reviewer@uni.edu \
  --expires 7d
# -> Prints a shareable URL: https://prozen.yourdomain.com/s/<session-id>
#    Send that URL to Alice, Bob, and Reviewer!

# 2. Re-render computations/plots locally and refresh Pass-1 HTML on all branches
#    (preserves all collaborator prose edits, branches, and comments!)
prozen publish paper.qmd --update --render -m "Updated model figures"

# 3. Inspect remote revision tree, branches, verified authors, and diff stats
prozen log paper.qmd

# 4. Preview diffs safely before modifying local files
prozen pull paper.qmd --dry-run

# 5. Pull verified prose-only edits with 3-way merge into a fresh jj change
prozen pull paper.qmd --jj

#    Or pull a specific branch or historical revision:
prozen pull paper.qmd --branch alt-draft --dry-run
prozen pull paper.qmd --rev rev_a1b2c3d4 --dry-run

# 6. Revoke the session immediately when collaboration is done (all links return 410 Gone)
prozen revoke paper.qmd
```

---

## Optional: Connecting a Git Repo Instead of CLI Deploys

If you prefer Cloudflare's Git-integrated **Workers Builds** (auto-deploying on `git push`):

1. Fork or push this repo to your GitHub/GitLab account.
2. In Cloudflare Dashboard → **Compute (Workers) → Workers & Pages → Create → Workers → Import a repository** and select your repo.
3. Configure the build settings:
   - **Project name:** `prozen-relay`
   - **Build command:** `bun install && bun run build:client`
   - **Deploy command:** `npx wrangler deploy`
   - **Root directory (path):** `relay` *(or leave root directory blank and set Deploy command to `npx wrangler deploy -c relay/wrangler.toml`)*
4. In **Settings → Variables and Secrets**, add:
   - Secret: `PROZEN_HOST_SECRET`
   - Plaintext vars: `PROZEN_HOST_EMAIL`, `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`
5. Ensure the R2 bucket `prozen-relay-assets` exists (Step 2).

---

## Troubleshooting

| Symptom | Cause & Fix |
| --- | --- |
| `Could not resolve "../../client/dist/worker-assets.ts"` during `wrangler deploy` | Run `bun run build:client` from the repo root first so `client/dist/worker-assets.ts` is generated. |
| `prozen publish` gets redirected to a Cloudflare Access HTML login page (`302` or `403`) | Check that your Access application has a **`Service Auth`** policy (not `Allow`) including your `prozen-host-cli` Service Token, and that `CF_ACCESS_CLIENT_ID` & `CF_ACCESS_CLIENT_SECRET` are exported in your shell. |
| `401 Missing Cloudflare Access JWT` when opening `/s/<id>` in browser | You either accessed the unprotected `*.workers.dev` URL instead of `https://prozen.yourdomain.com`, or your Access application hostname doesn't match the URL you opened. Disable `*.workers.dev` and open the custom domain. |
| `403 Email ... is not authorized for this session` after passing Zero Trust login | Zero Trust let the user authenticate, but their email wasn't passed to `prozen publish --editors` / `--commenters` / `--viewers`. Re-run `prozen publish paper.qmd --update --editors ...` to update the session's allowlist. |
| `R2 bucket "prozen-relay-assets" not found` during `wrangler deploy` | Activate R2 in the Cloudflare Dashboard (Step 2) and run `bunx wrangler r2 bucket create prozen-relay-assets`. |
| Changes to `[vars]` in `relay/wrangler.toml` didn't take effect | Re-run `cd relay && bunx wrangler deploy` after editing `wrangler.toml`. |
