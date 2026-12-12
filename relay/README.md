# Prozen Remote Relay — Setup Guide

Air-gapped collaborative editing host for Prozen. Collaborators edit prose, add anchored comments, inspect tree-structured change history, roll back non-destructively, and branch drafts—**without VPNs, without exposing your local filesystem, and without any access to Quarto, Julia, R, or Python**.

Everything runs from the **single `prozen` binary** (no cloned git repo required):
1. **Cloudflare Workers + SQLite Durable Objects + R2 + Zero Trust Access** *(recommended serverless setup, $0 free tier)*: `prozen relay deploy cloudflare` provisions the Worker, Durable Object, private R2 bucket, and encrypted host secret, and saves `~/.config/prozen/relay.json` automatically.
2. **Self-hosted on any Linux server, VPS, university machine, or Docker** *(zero Cloudflare lock-in)*: `prozen relay serve` runs directly with persistent SQLite + local disk or **any S3-compatible bucket** (AWS S3, Backblaze B2, Tigris, DigitalOcean Spaces, MinIO, R2), or generate a ready-to-run Docker + Caddy bundle with `prozen relay export docker`.

---

## Security Models

| Mode | How collaborators authenticate | Best for |
| --- | --- | --- |
| **Cloudflare Zero Trust Access** *(recommended)* | Email One-Time PIN, GitHub OAuth, or Google OAuth (with 2FA/passkeys). Edge blocks unauthenticated traffic **and** the Worker cryptographically verifies the RS256 Cloudflare Access JWT + per-paper `--editors` / `--commenters` / `--viewers` allowlist. Verified emails are cryptographically locked (collaborators can customize their display-name label without affecting access control). | Sharing manuscripts securely with collaborators. |
| **Zero Trust Access + Invite Token** (`--editors ... --with-tokens --require-token`) | Requires **both** a verified OAuth/OTP login on the allowlist **and** the per-session capability token. | Extra defense-in-depth for sensitive drafts. |
| **Token-Only Mode** (`--with-tokens`, no Zero Trust) | Unlisted secret URL (`?token=...`). **Not** tied to any Cloudflare login—anyone who has the link can open it and pick a display name per tab. | Quick smoke tests before setting up Zero Trust. |
| **Self-Hosted OIDC / Proxy Auth** (`prozen relay serve`) | Generic OIDC RS256 JWKS (Auth0, Keycloak, Authentik, Okta) or trusted reverse-proxy headers (Authelia, OAuth2-Proxy, Tailscale). | Teams running their own infrastructure. |

---

## Before You Start

### Do I Use a Cloudflare Template or Connect a Git Repo?

**Neither is required.**

In the Cloudflare Dashboard under **Workers & Pages**, you do **not** need to click *"Start with a template"* or *"Import a repository"*. Running `prozen relay deploy cloudflare` invokes `wrangler` under the hood and automatically creates the Worker (`prozen-relay`), provisions the SQLite Durable Object (`ProzenSessionDO`), and binds the private R2 bucket (`prozen-relay-assets`).

> **Common pitfall:** Never run `wrangler deploy paper.html` or `wrangler deploy paper.qmd`. You deploy the **relay Worker** once with `prozen relay deploy cloudflare`, then publish individual Quarto documents with `prozen publish paper.qmd`.

### Cost (Cloudflare Free Tier)

Typical academic and small-team usage fits inside Cloudflare's **$0 Free tier**:
- **Workers + SQLite Durable Objects (Free plan):** 100,000 requests/day and 13,000 GB-s/day.
- **R2 Object Storage (Free tier):** 10 GB storage, 1M writes/month, 10M reads/month, **$0 egress fees**. *(Cloudflare requires a payment method on file to activate R2 even when staying inside the $0 free tier.)*
- **Cloudflare Zero Trust Access (Free plan):** up to 50 users with Email One-Time PIN + GitHub/Google OAuth + 2FA.

### Prerequisites

- The `prozen` binary installed (`prozen --version`).
- Cloudflare's [`wrangler`](https://developers.cloudflare.com/workers/wrangler/install-and-update/) CLI on your `PATH` (e.g., `brew install cloudflare-wrangler` or `npm i -g wrangler`, or `npx wrangler` if you already have Node.js).
- A Cloudflare account and a domain managed on Cloudflare DNS (for example `yourdomain.com`, so you can host the relay at `prozen.yourdomain.com`).
  - *(No custom domain? You can still follow this guide using `prozen-relay.<your-subdomain>.workers.dev` — see the callouts in Steps 3–5.)*

---

## From-Scratch Setup: Cloudflare Workers + R2 + Zero Trust Access

> **One-time infrastructure setup vs. everyday sharing:**
>
> | Phase | Steps | Frequency |
> | --- | --- | --- |
> | **Infrastructure setup** | **Steps 1–5** (`wrangler login`, activate R2, `prozen relay deploy cloudflare`, Zero Trust Access) | **Once per relay** *(never repeat per paper; only re-run `prozen relay deploy cloudflare --skip-bucket --skip-secret` when upgrading the `prozen` binary)* |
> | **Sharing documents** | **Step 6** (`prozen publish`, `prozen pull`, `prozen log`, `prozen revoke`, `prozen restore`) | **Per document / project** *(run from any `.qmd` directory whenever you share or refresh a manuscript)* |

### Step 1 (One-Time): Authenticate Wrangler Once

From any directory in your terminal:

```bash
wrangler login
# (or: npx wrangler login)
```

Approve the authorization prompt in your browser, then verify:

```bash
wrangler whoami
# (or: npx wrangler whoami)
```

> **Note:** `wrangler login` only authorizes your local machine to deploy Cloudflare resources. It does **not** authenticate browser visitors—Zero Trust Access (Step 4) handles collaborator login.

---

### Step 2 (One-Time): Activate R2 Once in the Cloudflare Dashboard

1. Open the [Cloudflare Dashboard](https://dash.cloudflare.com/).
2. Go to **Storage & Databases → R2 Object Storage** and click **Purchase R2 Plan** (the free tier is $0/month up to 10 GB; Cloudflare just requires a billing method on file).
3. Stop there—you do **not** need to create the bucket manually in the Dashboard; Step 3 creates it automatically.

> **Security note:** Leave your R2 bucket **100% private**. Do **not** enable public `r2.dev` access, do **not** attach a public custom domain to the R2 bucket, and do **not** create R2 S3 API keys. The Worker reads and writes assets privately via Cloudflare's native R2 Binding (`ASSETS_BUCKET`), enforcing per-user authentication and instant revocation on every request.

---

### Step 3 (One-Time): Deploy the Relay Worker & Custom Domain

Run this command from any directory, replacing `prozen.yourdomain.com` with your desired subdomain and `you@yourdomain.com` with the email you want to sign in with:

```bash
prozen relay deploy cloudflare \
  --domain prozen.yourdomain.com \
  --host-email you@yourdomain.com
```

- **`--host-email`** is the email you will use when signing into the browser UI and that appears next to your edits/comments in revision history. It does **not** need to match your Cloudflare account billing email.
- **What this command does automatically:**
  1. Creates the private R2 bucket `prozen-relay-assets` (idempotent).
  2. Deploys the Worker `prozen-relay` and initializes the SQLite Durable Object (`ProzenSessionDO`).
  3. Attaches the Custom Domain `prozen.yourdomain.com` (Cloudflare automatically creates the DNS record and TLS certificate—usually ready in 15–30 seconds).
  4. Generates a strong 64-character random `PROZEN_HOST_SECRET` and uploads it as an encrypted Cloudflare Worker secret.
  5. Saves your relay URL, host secret, host email, and deploy settings in `~/.config/prozen/relay.json` (`0600` permissions)—no manual shell `export`s needed.

Verify the relay and custom domain are live before adding Zero Trust Access:

```bash
prozen relay status
# Expected:
#   Relay URL:     https://prozen.yourdomain.com
#   Health:        OK (prozen-relay)
#   Host Token:    configured
```

> **No custom domain on Cloudflare DNS?** Omit `--domain`:
> ```bash
> prozen relay deploy cloudflare --host-email you@yourdomain.com
> ```
> This deploys to `https://prozen-relay.<your-subdomain>.workers.dev`. You can quick-test with `prozen publish paper.qmd --with-tokens`, or protect the `workers.dev` route with Zero Trust Access in Step 4.

---

### Step 4 (One-Time): Configure Cloudflare Zero Trust Access (OAuth + 2FA + Email OTP)

Zero Trust Access sits at Cloudflare's edge in front of `prozen.yourdomain.com` so unauthenticated visitors never even reach your Worker. Inside the Worker, Prozen **also** cryptographically verifies the signed RS256 Access JWT on every HTTP and WebSocket request (defense-in-depth).

#### 4a. One-Time Zero Trust Onboarding

1. In the left sidebar of the Cloudflare Dashboard, click **Zero Trust** (opens `one.dash.cloudflare.com`).
2. If this is your first time:
   - Choose a team name (for example `myresearchlab`) → your team domain becomes **`myresearchlab.cloudflareaccess.com`**.
   - Select the **Zero Trust Free** plan ($0/month, up to 50 users).

#### 4b. Configure External OAuth Login Methods *(Optional — skip if using Email One-time PIN only)*

**One-time PIN** is already created by default and can be selected directly inside the Application setup in Step 4d—you can skip this step completely if you only want Email One-time PIN login.

If you also want one-click **GitHub** or **Google** OAuth (so collaborators inherit their existing 2FA/passkeys), configure those once under **Integrations → Identity providers** *(older UI: **Settings → Authentication → Login methods**) → **Add new***. Once added here, they become selectable in Step 4d.

#### 4c. Create a Service Token for Your Local `prozen` CLI

Because Zero Trust puts a login gate in front of `prozen.yourdomain.com`, your local `prozen` CLI (`publish`, `pull`, `log`, `revoke`, `relay status`) needs a machine-to-machine **Service Token** to pass through the edge cleanly:

1. In the Zero Trust Dashboard, go to **Access controls → Service credentials → Service Tokens** *(older UI: **Access → Service Auth → Service Tokens**)*.
2. Click **Create Service Token**, name it `prozen-host-cli`, choose a duration (e.g. `1 year`), and click **Generate token**.
3. Copy **both** values immediately into your password manager (the secret is only shown once; newer secrets may start with `cfast_`):
   - **Client ID** (`CF-Access-Client-Id`)
   - **Client Secret** (`CF-Access-Client-Secret`)
   - *Tip:* If the Client Secret popup doesn't appear immediately after creation, click **Rotate** (or **Refresh**) on the Service Token to generate and display a fresh secret.

#### 4d. Create the Self-Hosted Application & Two Policies

1. Go to **Access controls → Applications → Add an application → Self-hosted** *(older UI: **Access → Applications**)*.
2. **Application configuration:**
   - **Application name:** `Prozen Relay`
   - **Session Duration:** `24 hours` (or `7 days`)
   - **Public hostname:** Subdomain `prozen`, Domain `yourdomain.com`. Leave **Path** blank so Access protects the entire relay (`/s/*`, `/admin/*`, and `/health`).
   - *(Using `*.workers.dev` without a custom domain? Skip creating a Self-hosted app here; instead open **Workers & Pages → `prozen-relay` → Settings → Domains & Routes**, click **Enable Cloudflare Access** on your `workers.dev` route, then open the auto-created application under **Zero Trust → Access controls → Applications** to add the two policies below and copy its AUD tag.)*
3. **Policies — attach TWO policies** (inline or Reusable Policies):
   - **Policy 1 — Interactive browser login (you + collaborators):**
     - **Policy name:** `Collaborators`
     - **Action:** `Allow`
     - **Include rule:** **Emails** (include your `--host-email` plus your collaborators' emails) and/or **Emails ending in** (e.g. `@university.edu`) or **GitHub Organizations**.
     - *Tip:* Allowing a broader domain like `@university.edu` at the Access layer is safe—each published Prozen session still enforces its own exact per-document `--editors` / `--commenters` / `--viewers` allowlist inside the Worker.
     - *Important (Cloudflare account email):* If your Cloudflare Dashboard login/billing email is different from your `--host-email`, **do not** add your Cloudflare billing email to this policy (and uncheck the built-in **Cloudflare** login method below)—otherwise your active Cloudflare Dashboard session can mint an Access cookie for that billing email and trigger `403 Account <cf-email> is not authorized`. If you *do* want to sign in with your Cloudflare account email, either set it as `--host-email` or include it in `--editors`.
   - **Policy 2 — Local `prozen` CLI access (Service Token):**
     - **Policy name:** `Host CLI Service Auth`
     - **Action:** **`Service Auth`** *(important: choose **`Service Auth`**, NOT **`Allow`**, otherwise CLI requests get redirected to the HTML login page!)*
     - **Include rule:** **Service Token** → select `prozen-host-cli`.
4. **Login methods:** Enable **One-time PIN** (and GitHub/Google if configured in 4b). Uncheck the built-in **Cloudflare** login method unless you intentionally want to sign in with your Cloudflare account email.
5. Save the application.
6. Open the **Prozen Relay** application **Additional settings** and copy its **Application Audience (AUD) Tag** (a 64-character hex string).

---

### Step 5 (One-Time): Enable Zero Trust Verification on the Worker & Disable `*.workers.dev`

Re-deploy once to wire `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` into the Worker, shut off the unprotected `*.workers.dev` route, and save your Service Token headers into `~/.config/prozen/relay.json` (mode `0600`):

```bash
prozen relay deploy cloudflare \
  --skip-bucket --skip-secret \
  --domain prozen.yourdomain.com \
  --no-workers-dev \
  --host-email you@yourdomain.com \
  --cf-team-domain myresearchlab.cloudflareaccess.com \
  --cf-aud <your-application-aud-tag> \
  --cf-client-id <service-token-client-id> \
  --cf-client-secret <service-token-client-secret>
```

*(If you are protecting `*.workers.dev` without a custom domain, omit `--domain` and `--no-workers-dev`.)*

All of these deploy settings (`customDomain`, `workersDev`, `cfAccessTeamDomain`, `cfAccessAud`, `hostEmail`, and Service Token headers) are now saved in `~/.config/prozen/relay.json`, so you will not need to re-type them on future upgrades.

> **Verify in the Dashboard:** Under **Build → Compute → Workers & Pages → `prozen-relay` → Settings → Domains & Routes**, you should see your custom domain active and `*.workers.dev` disabled.

---

### Step 6 (Per-Document): Verify End-to-End & Share a Quarto Document

Steps 1–5 are now completely done. Sub-steps **6.1–6.3** are a quick one-time verification; **6.4–6.6** are the everyday commands you run whenever you publish, refresh, pull, or revoke a manuscript.

#### 1. Confirm unauthenticated requests are blocked at Cloudflare's edge

```bash
curl -i https://prozen.yourdomain.com/health
```

**Expected:** `HTTP/2 302` redirecting (`location:`) to `https://<team>.cloudflareaccess.com/cdn-cgi/access/login/...`. That proves unauthenticated traffic never even reaches your Worker.

#### 2. Confirm your local `prozen` CLI authenticates via Service Token

```bash
prozen relay status
```

**Expected:**
```text
Relay URL:     https://prozen.yourdomain.com
Health:        OK (prozen-relay)
Host Token:    configured
Provider:      cloudflare
Host Email:    you@yourdomain.com
Auth Headers:  CF-Access-Client-Id, CF-Access-Client-Secret
```

#### 3. Confirm the old `*.workers.dev` bypass is disabled

```bash
curl -i https://prozen-relay.<your-subdomain>.workers.dev/health
```

**Expected:** `404` or connection error (nobody can bypass Zero Trust Access via `workers.dev`) e.g.,
```text
curl: (6) Could not resolve host: prozen-relay.<your-subdomain>.workers.dev
```

#### 4. Publish a Quarto document with email allowlists (no `--with-tokens` needed)

> **Migrating an already-published test document?** If you previously published the same `.qmd` with `--with-tokens` during earlier testing, revoke that old test session first (`prozen revoke paper.qmd`, or pass `--relay https://prozen-relay.<subdomain>.workers.dev` if it was on `workers.dev`) so your new Zero Trust session starts cleanly with no leftover capability tokens.

```bash
prozen publish paper.qmd \
  --editors alice@uni.edu,bob@uni.edu \
  --commenters reviewer@uni.edu \
  --expires 7d
```

**Expected:** Prints a clean session URL with **no** `?token=...` query string:
```text
  Session URL: https://prozen.yourdomain.com/s/paper-xxxxxxxx
```

*(Your `--host-email` is automatically granted the `host` role—you don't need to repeat it in `--editors`. By default, `--commenters` see `main` + `main`'s history with own-comment actions and `--viewers` see `main` only with no history; see [Collaborator Roles, Viewing Privileges & `prozen access`](#collaborator-roles-viewing-privileges--prozen-access) below to open all branches or assign per-user rules. To require **both** Zero Trust login and a secret link token, add `--with-tokens --require-token`.)*

#### 5. Test browser authentication & verified identity

1. Open `https://prozen.yourdomain.com/s/paper-xxxxxxxx` in a **Private / Incognito** browser window.
2. You should be redirected to Cloudflare Access (One-Time PIN / GitHub / Google). Sign in with your `--host-email` or an email from `--editors`.
3. Open the **History** (or **Comments**) drawer in Prozen: your verified email badge should display **`Signed in as <your-email>`** alongside an editable **Display name** label (purely cosmetic—changing your display label never affects your verified email or access policies).
4. Make a prose edit or add a comment (select text → **+ Comment**, or open **Comments**). Commented passages display a bubble indicator in the right margin—hover it to highlight the quoted text and resolve/delete/reply inline, or click it to jump to the thread in the Comments sidebar.
5. *(Optional negative test)* Sign in using another private window with an email that passes your Cloudflare Access policy (e.g. another `@university.edu` address) but is **not** in `--editors`/`--commenters`/`--viewers`/`--host-email`. The Worker should block it with `403 Account <email> is not authorized for this Prozen session`.

> **Switching accounts / logging out of Cloudflare Access in your browser:**
> Cloudflare Access caches **two** `CF_Authorization` cookies (an application cookie on `prozen.yourdomain.com` and a global team cookie on `<team>.cloudflareaccess.com`). To force a clean account switch in a normal browser window, visit **both** logout URLs:
> - App logout: `https://prozen.yourdomain.com/cdn-cgi/access/logout`
> - Global team logout: `https://<team>.cloudflareaccess.com/cdn-cgi/access/logout`
> - Inspect who Cloudflare currently thinks you are: `https://prozen.yourdomain.com/cdn-cgi/access/get-identity`

#### 6. Test the full Publish → Refresh → Log → Pull → Revoke cycle

```bash
# List all published sessions (IDs, active/revoked status, branch counts, and URLs):
prozen ls

# Re-render local computations/figures and refresh Pass-1 HTML on all branches
# (preserves all collaborator prose edits, branches, and comments!)
prozen publish paper.qmd --update --render -m "Updated model figures"
# (Tip: pass --reuse-html instead of --render if you already rendered paper.html.)

# Force-sync local `.qmd` files onto the target branch when remote prose conflicts or diverges
# (non-destructive: auto-checkpoints prior remote state into revision history first;
# targets `main` or `--branch <name>` by default—add `--all-branches` to overwrite every branch):
prozen publish paper.qmd --update --overwrite --render -m "Sync local .qmd fixes"

# Inspect or update a live session's roles, branch scopes, history & comment privileges
# without re-rendering Quarto (connected tabs whose permissions change auto-reconnect):
prozen access paper.qmd
prozen access paper.qmd --add-editor carol@uni.edu
prozen access paper.qmd --commenter-all-branches
prozen access paper.qmd --grant bob@uni.edu:branches=main+alt-draft,resolve

# (You can also pass access flags directly on `prozen publish --update`; unspecified role lists are preserved.)

# Inspect the remote revision tree, branches, verified authors, and diff stats:
prozen log paper.qmd

# Preview diffs safely before modifying any local files:
prozen pull paper.qmd --dry-run

# Pull verified prose-only edits from the default branch with 3-way merge:
prozen pull paper.qmd                   # writes merged edits to your working copy (no VCS commit)
prozen pull paper.qmd --jj              # creates a fresh jj change (`jj new -m ...`) before writing
prozen pull paper.qmd --git             # writes & creates a dedicated git commit (requires clean index)

# Pull ALL remote Prozen branches at once into dedicated jj bookmarks or git branches
# (auto-detects jj or git; creates `prozen/<branch>` bookmarks/branches and restores your working copy):
prozen pull paper.qmd --all-branches --dry-run
prozen pull paper.qmd --all-branches              # auto-detects jj or git (or force --jj / --git)
prozen pull paper.qmd --all-branches --branch-prefix review/

# Or pull a single specific branch or historical revision:
prozen pull paper.qmd --branch alt-draft --dry-run
prozen pull paper.qmd --rev rev_a1b2c3d4 --dry-run

# Revoke collaborator access immediately (all links return 410 Gone; history remains pullable by host):
prozen revoke paper.qmd

# Re-enable collaborator access later (all edit history, branches, and comments stay intact):
prozen restore paper.qmd
```

---

## Collaborator Roles, Viewing Privileges & `prozen access`

Prozen enforces viewing scope (branches and version history) and comment action levels **server-side** on every HTML, WebSocket, SSE, asset, history, and CRDT frame—and mirrors them in the browser UI:

| Role | Default branches | Default history | Default comment actions | Prose editing / branching |
| --- | --- | --- | --- | --- |
| `host` | All branches | Full history | `moderate` (create, reply, resolve/delete any) | Full prose edit, checkpoint, rollback, branch |
| `editor` | All branches | Full history | `moderate` (create, reply, resolve/delete any) | Full prose edit, checkpoint, rollback, branch |
| `commenter` | **`main` only** | **`main`'s history** | **`own`** (create, reply, resolve/delete own only) | None |
| `viewer` | **`main` only** | **None (hidden)** | **`none`** (read-only view of comments) | None |

### Comment action levels (`--commenter-level` / `--grant`)

- **`none`**: Read-only view of existing comments (cannot create, reply, resolve, or delete).
- **`own`** *(default for `commenter`)*: Can anchor new comments, reply to any thread, and resolve/reopen or delete **their own** comments only (server rejects attempts to resolve/delete another collaborator's thread or spoof another email).
- **`resolve`**: Everything in `own` plus resolve/reopen **any** comment thread; still only deletes own comments.
- **`moderate`** *(default for `host` & `editor`)*: Everything in `resolve` plus delete **any** comment thread.

### Configuring privileges on `prozen publish` or live with `prozen access`

```bash
# Open all branches to commenters (default is main only) and opt viewers into history:
prozen publish paper.qmd \
  --editors alice@uni.edu \
  --commenters bob@uni.edu,carol@uni.edu \
  --viewers dave@uni.edu \
  --commenter-all-branches \
  --viewer-history

# Assign DIFFERENT privileges to individual collaborators via repeatable --grant <email>:<rules>:
#   - bob gets all branches + resolve-any comments
#   - carol stays on main + alt-draft only, with history hidden and own-only comments
#   - dave (viewer) is opted into history on main while remaining strictly read-only
prozen publish paper.qmd \
  --editors alice@uni.edu \
  --commenters bob@uni.edu,carol@uni.edu \
  --viewers dave@uni.edu \
  --grant bob@uni.edu:all-branches,resolve \
  --grant carol@uni.edu:branches=main+alt-draft,no-history,own \
  --grant dave@uni.edu:history

# Inspect or adjust a live session at any time without re-rendering Quarto:
prozen access paper.qmd                                                # print live policy & overrides
prozen access paper.qmd --commenter-all-branches                       # session-wide opt-in for commenters
prozen access paper.qmd --commenter-branches main                      # restrict commenters back to main
prozen access paper.qmd --commenter-level resolve                      # change default commenter action level
prozen access paper.qmd --viewer-history --viewer-all-branches         # opt viewers into history & branches
prozen access paper.qmd --add-commenter erin@uni.edu --grant erin@uni.edu:branches=main+draft-2,moderate
prozen access paper.qmd --reset-grant bob@uni.edu                      # revert bob back to role default
prozen access paper.qmd --remove dave@uni.edu                          # remove collaborator & overrides
```

> **Note:** In `--grant <email>:<rules>`, separate multiple rules with `,` and separate multiple named branches with `+` (e.g. `branches=main+draft-2`) so no shell quoting is required.

### `--grant <email>:<rules>` rule reference

| Category | Supported tokens | Effect |
| --- | --- | --- |
| **Role** *(optional)* | `editor`, `commenter`, `viewer` | Assigns (or moves) the email to that role automatically—no need to repeat it in `--editors`/`--commenters`/`--viewers` |
| **Branches** | `main-only`, `all-branches`, `branches=main`, `branches=all`, `branches=<b1+b2>` | Controls which branches the collaborator can see, open, and receive live presence/history for |
| **History** | `history`, `no-history`, `history=true\|false` | Shows or hides the History button, `/__prozen/history`, and revision diffs |
| **Comment level** | `none` (`no-comments`), `own`, `resolve`, `moderate`, `comments=<level>` | Overrides comment action permissions (ignored for `viewer`, which is always read-only) |

### Live updates, partial `--update`, and branch landing behavior

- **Live updates without re-rendering (`prozen access`):** Changes take effect immediately on the relay. Connected collaborators whose role, branch scope, history access, or comment level changed are automatically reconnected so their browser UI reflects the new permissions right away; unaffected collaborators (such as editors actively typing) remain connected without interruption.
- **Merging & resetting overrides:** Running `prozen access paper.qmd --grant bob@uni.edu:resolve` merges into Bob's existing override rather than erasing his previously granted `branches=all`. Run `prozen access paper.qmd --reset-grant bob@uni.edu` (or `--reset-grant all`) to clear overrides back to session role defaults.
- **Preserving allowlists on `prozen publish --update`:** Passing a partial access flag during a Pass-1 refresh (e.g. `prozen publish paper.qmd --update --commenter-all-branches`) updates only the specified field(s) without wiping existing `--editors`, `--commenters`, `--viewers`, or per-user overrides.
- **Resolving `.qmd` conflicts & diverged prose (`--overwrite`):** Plain `prozen publish --update` performs a 3-way merge to preserve collaborator prose and never silently overwrites conflicting lines (reporting any conflicts or diverged remote files in CLI output, and pruning `.qmd` includes removed locally). When you intentionally want your local `.qmd` files to supersede remote prose—for example after pulling and resolving conflicts locally, or fixing a corrupted inline expression—pass `--update --overwrite`. It auto-checkpoints any unsaved remote edits into revision history first (so rollback remains non-destructive) and overwrites only the target branch (`main`, or `--branch <name>`) while keeping other branches prose-preserving unless you also pass `--all-branches`.
- **Non-`main` branch allowlists:** If a collaborator is granted only specific non-`main` branch(es) (e.g. `--grant carol@uni.edu:commenter,branches=reviewer-pass`), opening the bare session URL `/s/<session-id>` automatically lands them on their first permitted branch (`reviewer-pass`), while requests to `main` or any other branch return `403`.
- **Inspecting or scripting policies:** Run `prozen access paper.qmd` for a formatted summary (including active role defaults and every per-collaborator override), or `prozen access paper.qmd --json` for machine-readable output.

---

## Hosting Multiple Documents & Collaborator Groups Simultaneously

You do **not** need to deploy a separate Cloudflare Worker per paper.

**One Worker (`prozen-relay`) + one Durable Object class (`ProzenSessionDO`) hosts unlimited documents simultaneously with full isolation:**
- `ProzenSessionDO` is a Durable Object *class*, not a single database. Each published session gets a unique `sessionId` (e.g. `paper-a-1111`, `grant-draft-2222`), and Cloudflare spawns a **separate Durable Object instance with its own isolated SQLite database** for every session ID.
- Each session has its own URL (`/s/<session-id>`), its own `--editors` / `--commenters` / `--viewers` email allowlist, its own allowlisted R2 asset manifest (collaborators on Paper A can never fetch figures belonging to Paper B), and independent `publish --update`, `pull`, `revoke`, and `restore`.

```bash
# Share two different papers with two completely separate collaborator groups on the same relay:
prozen publish paper-a.qmd --editors alice@uni.edu,bob@uni.edu
prozen publish grant-b.qmd --editors carol@lab.org --commenters dean@lab.org

# (Optional) Share the SAME file with two independent groups so they don't see each other's edits:
prozen publish paper-a.qmd --new --editors external-reviewer@other.edu
# (or give it a memorable ID with --session paper-a-external)

# List all sessions across your relay:
prozen ls
```

> **Multiple instances of the same file:** Commands like `prozen access`, `prozen revoke`, `prozen restore`, `prozen pull`, and `prozen log` accept a filename (`paper.qmd`) only when there is **one** session for that file. If multiple sessions exist for the same file, `prozen` refuses to guess and prompts you to run `prozen ls` and pass the exact session ID (e.g. `prozen access paper-0cfb551b` or `prozen revoke paper-0cfb551b`).

*(You only ever need a second Cloudflare Worker deployment—via `prozen relay deploy cloudflare --name other-relay --bucket other-assets --domain ...`—if you want a completely separate hostname or separate Zero Trust Access organization.)*

---

## Managing Saved Config & Upgrading Your Relay

### Inspecting or Changing `~/.config/prozen/relay.json`

`prozen` resolves relay settings in this order: **explicit CLI flags > environment variables (`PROZEN_RELAY_URL`, `PROZEN_RELAY_TOKEN`, `PROZEN_HOST_EMAIL`, `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`) > configured secret backend (`.env` / `age` / `pass-cli`) > `~/.config/prozen/relay.json`**.

```bash
# View your saved profile (host secret is masked)
prozen relay config

# Update saved URL, host email, or custom headers
prozen relay config --host-email new@yourdomain.com
prozen relay config --cf-client-id <new-id> --cf-client-secret <new-secret>

# Clear the saved profile
prozen relay config --clear
```

### Securing Local Relay Secrets (`.env`, `age`, Proton Pass `pass-cli`, 1Password)

By default, `prozen relay deploy` stores `hostToken` and Service Token headers in `~/.config/prozen/relay.json` (`0600` permissions). You can instead store secrets in a dedicated `.env` file, an [`age`](https://github.com/FiloSottile/age)-encrypted file, or inject them directly from a password manager like [Proton Pass `pass-cli run`](https://developer.proton.me/pass-cli/reference/run) or 1Password (`op run`)—either **before initial deploy** (`init`) or by **migrating an existing setup later** (`migrate`):

```bash
# Inspect your current secrets backend and whether plaintext secrets remain in relay.json:
prozen relay secrets status
```

#### Option 1: Dedicated `~/.config/prozen/.env` file (`0600`)

Keeps `~/.config/prozen/relay.json` free of secrets (non-secret URL, email, and deploy metadata only) and stores `PROZEN_RELAY_TOKEN`, `CF_ACCESS_CLIENT_ID`, and `CF_ACCESS_CLIENT_SECRET` in `~/.config/prozen/.env`:

```bash
# Migrate an existing setup (or run 'init' before Step 3):
prozen relay secrets migrate env-file
# Or set it up right during initial deploy:
prozen relay deploy cloudflare --domain prozen.yourdomain.com --host-email you@yourdomain.com --secrets-mode env-file
```

#### Option 2: `age`-encrypted secrets file (`~/.config/prozen/secrets.env.age`)

Encrypts your secrets with `age` and decrypts them strictly in memory on demand (never writes plaintext secrets to disk):

```bash
# Migrate existing secrets using an age public key + identity file (or use --passphrase instead of -r):
prozen relay secrets migrate age \
  --recipient age1yourpublickey... \
  --identity ~/.config/age/keys.txt

# Or initialize before Step 3 so 'prozen relay deploy cloudflare' encrypts straight to secrets.env.age:
prozen relay secrets init age \
  --recipient age1yourpublickey... \
  --identity ~/.config/age/keys.txt
```

#### Option 3: Proton Pass CLI (`pass-cli run`) or 1Password (`op run`) injection

Stores **zero plaintext secrets on disk**—only a safe `~/.config/prozen/secrets.env` template with `pass://` URIs. Whenever you run `prozen publish`, `pull`, `log`, `ls`, `access`, `revoke`, `restore`, `relay status`, or `relay reset`, `prozen` automatically executes itself through `pass-cli run --env-file ~/.config/prozen/secrets.env --` (preserving `pass-cli`'s stdout secret masking):

```bash
# Step A (migrating an existing relay): generates ~/.config/prozen/secrets.env with pass:// URIs
# and shows your current values once (with --show-secrets) so you can paste them into Proton Pass:
prozen relay secrets migrate pass-cli \
  --vault "Personal" \
  --item "Prozen Relay" \
  --show-secrets

# Step B: Create the item ("Prozen Relay") in Proton Pass with custom fields:
#   host_token, cf_client_id, cf_client_secret
# Then verify Proton Pass resolves them cleanly before scrubbing plaintext from relay.json:
pass-cli run --env-file ~/.config/prozen/secrets.env -- prozen relay status

# Step C: Re-run with --yes to scrub plaintext secrets from relay.json and activate auto-injection:
prozen relay secrets migrate pass-cli \
  --vault "Personal" \
  --item "Prozen Relay" \
  --yes

# Now plain commands inject secrets automatically via Proton Pass:
prozen relay status
prozen publish paper.qmd --editors alice@uni.edu
```

- **Starting fresh with `pass-cli` before Step 3:** Deploy with `--secrets-mode env` (so `prozen` prints the new `PROZEN_RELAY_TOKEN` once without saving plaintext to `relay.json`), save it + your Service Token in Proton Pass, then run `prozen relay secrets init pass-cli --vault "Personal" --item "Prozen Relay"`.
- **Other password managers (1Password `op run`, Doppler, Infisical):**
  ```bash
  prozen relay secrets migrate exec \
    --cmd "op run --env-file ~/.config/prozen/secrets.env --" \
    --yes
  ```
- **Pure manual wrapper mode (`env`):** Prefer running `pass-cli run --env-file ~/.config/prozen/secrets.env -- prozen publish ...` yourself without auto-wrapping? Run `prozen relay secrets migrate env --yes` so `relay.json` holds zero secrets and `prozen` reads purely from environment variables.

### Upgrading the Worker After Updating `prozen`

When you install a newer `prozen` binary, re-deploy your Worker with:

```bash
prozen relay deploy cloudflare --skip-bucket --skip-secret
```

Because your custom domain, `--no-workers-dev`, Zero Trust `[vars]`, and Service Token headers are persisted in `~/.config/prozen/relay.json`, they are automatically preserved. Existing published sessions stay intact in SQLite Durable Objects and R2 (no need to re-publish), and Prozen's content-hashed asset URLs (`?v=<hash>`) bust browser caches automatically.

### Stopping & Tearing Down the Relay

- **Stop serving a single published paper** (keeps the relay ready for future documents, and keeps history pullable & restorable by the host):
  ```bash
  prozen revoke paper.qmd
  # (or by session ID from `prozen ls`: prozen revoke paper-xxxxxxxx)

  # Re-open collaborator access later if needed:
  prozen restore paper.qmd
  ```
  Revoking disconnects active collaborators immediately and returns `410 Gone` on all collaborator session and asset URLs for that document, while keeping the SQLite revision history intact so you can still run `prozen log`, `prozen pull`, or `prozen restore`.

- **Reset relay data and start fresh (keeps your Worker, R2 bucket, Zero Trust Access, & local config intact):**
  ```bash
  # Preview what will be wiped (dry run — deletes nothing)
  prozen relay reset

  # Wipe ALL published session histories, branches, comments, and R2 assets,
  # while keeping the deployed Worker, custom domain, R2 bucket, Zero Trust setup, & relay.json:
  prozen relay reset --yes

  # Or purge just ONE document's session history without touching other sessions or shared blobs:
  prozen relay reset --session paper.qmd --yes
  ```
  Immediately after `prozen relay reset --yes`, your relay is a clean slate and ready for a fresh `prozen publish paper.qmd ...` with zero reconfiguration.

- **Tear down the entire Cloudflare Worker + R2 bucket + local config** *(counterpart to `prozen relay deploy cloudflare`)*:
  ```bash
  # Preview what will be removed (dry run — deletes nothing)
  prozen relay destroy cloudflare

  # Execute full teardown (purges R2 objects, deletes Worker + Durable Objects + R2 bucket, clears local config)
  prozen relay destroy cloudflare --yes

  # Or stop serving the Worker while keeping the R2 bucket intact:
  prozen relay destroy cloudflare --yes --keep-bucket
  ```
  - **What `destroy` does automatically:** purges objects in your private R2 bucket through the Worker's host-only `DELETE /admin/assets` route (zero S3 keys needed), deletes the Worker via `wrangler delete --name <worker> --force` (stopping all routes and removing Durable Object SQLite state), deletes the R2 bucket via `wrangler r2 bucket delete <bucket>`, and clears `~/.config/prozen/relay.json` plus matching entries in `~/.config/prozen/published.json`.
  - **If tearing down an older Worker deployed before `DELETE /admin/assets` existed:** `destroy` still deletes the Worker and clears local config; if Cloudflare reports that the R2 bucket isn't empty, empty it in **Cloudflare Dashboard → Storage & Databases → R2 Object Storage → `prozen-relay-assets` → Settings → Empty bucket**, then run `wrangler r2 bucket delete prozen-relay-assets`.
  - **Zero Trust cleanup (optional):** If you created a Cloudflare Zero Trust Access Application (`Prozen Relay`) or Service Token (`prozen-host-cli`) in the Dashboard during Step 4, delete those under **Zero Trust → Access controls**.

- **Stopping a self-hosted relay:** press `Ctrl+C` (or send `SIGTERM`) for `prozen relay serve`, or run `docker compose down` for Docker.

---

## Alternative Hosting & Deployment Options

### Option A: Self-Hosted Binary (`prozen relay serve`) — Zero Cloudflare Lock-In

Run the relay directly on any Linux VPS, university server, Fly.io, or Railway using persistent SQLite on disk plus either local disk assets or **any S3-compatible bucket** (AWS S3, Backblaze B2, Tigris, DigitalOcean Spaces, MinIO, Cloudflare R2):

```bash
# Local disk storage + generic OIDC RS256 JWKS auth (Auth0, Keycloak, Authentik, Okta)
prozen relay serve \
  --port 8787 \
  --data-dir /var/lib/prozen-relay \
  --token "<strong-random-host-secret>" \
  --host-email you@yourdomain.com \
  --oidc-issuer https://auth.yourdomain.com \
  --oidc-jwks-uri https://auth.yourdomain.com/.well-known/jwks.json \
  --oidc-aud prozen-relay

# Add any S3-compatible bucket instead of local disk for Pass-1 assets:
#   --s3-endpoint https://s3.us-west-004.backblazeb2.com \
#   --s3-bucket prozen-relay-assets \
#   --s3-region us-west-004 \
#   --s3-access-key <key-id> \
#   --s3-secret-key <secret-key>

# Or behind a locked-down reverse proxy (Authelia, OAuth2-Proxy, Tailscale):
#   --trusted-email-header Remote-Email --trusted-name-header Remote-Name
```

Point your local `prozen` CLI at your self-hosted relay:

```bash
prozen relay config \
  --url https://prozen.yourdomain.com \
  --token "<same PROZEN_HOST_SECRET>" \
  --host-email you@yourdomain.com \
  --provider self-hosted
prozen relay status
```

### Option B: Self-Hosted Docker + Caddy Bundle

Generate a ready-to-run `Dockerfile`, `docker-compose.yml`, `Caddyfile` (automatic HTTPS), and `.env.example`:

```bash
prozen relay export docker \
  --out-dir ./prozen-relay-docker \
  --domain prozen.yourdomain.com
```

Follow the generated `./prozen-relay-docker/README.md` to copy your Linux `prozen` binary, fill `.env`, and run `docker compose up -d --build`.

### Option C: Ejected Cloudflare Bundle or Git-Connected Workers Builds

- **Inspect or customize `wrangler.toml` before deploying:**
  ```bash
  prozen relay export cloudflare \
    --out-dir ./my-relay \
    --domain prozen.yourdomain.com \
    --no-workers-dev \
    --host-email you@yourdomain.com \
    --cf-team-domain myresearchlab.cloudflareaccess.com \
    --cf-aud <your-application-aud-tag>
  cd ./my-relay && wrangler deploy
  ```
- **Deploy directly from a checkout of this repository:**
  ```bash
  bun install && bun run build:client
  cd relay && wrangler deploy
  ```
- **Cloudflare Workers Builds (auto-deploy on `git push`):**
  1. In Cloudflare Dashboard → **Compute (Workers) → Workers & Pages → Create → Workers → Import a repository**.
  2. Set **Build command:** `bun install && bun run build:client` and **Deploy command:** `npx wrangler deploy -c relay/wrangler.toml`.
  3. Under **Settings → Variables and Secrets**, add secret `PROZEN_HOST_SECRET` and plaintext vars `PROZEN_HOST_EMAIL`, `CF_ACCESS_TEAM_DOMAIN`, and `CF_ACCESS_AUD`.
  4. Ensure R2 is activated (Step 2) and bucket `prozen-relay-assets` exists.

---

## Troubleshooting

| Symptom | Cause & Fix |
| --- | --- |
| Opening `https://prozen.yourdomain.com/` returns `404 {"error":"Not found"}` | Expected—the relay has no index page at `/`. Health lives at `/health` and published documents live at `/s/<session-id>` (printed by `prozen publish`). |
| `prozen relay status` or `prozen publish` fails with `302` or unexpected HTML | Check that Policy 2 in Cloudflare Zero Trust Access uses Action **`Service Auth`** (not `Allow`) and includes your `prozen-host-cli` Service Token, and run `prozen relay config` to verify `CF-Access-Client-Id, CF-Access-Client-Secret` are saved. |
| `401 Cloudflare Access login required` when opening `/s/<id>` in a browser | You opened the unprotected `*.workers.dev` URL or a hostname not matched by your Access application. Re-run Step 5 with `--domain prozen.yourdomain.com --no-workers-dev` and open `https://prozen.yourdomain.com/s/<id>`. |
| `401 Cloudflare Access JWT audience mismatch` or `Unexpected JWT issuer` | Double-check `--cf-aud` (must be the Application's **AUD Tag**, not the Service Token Client ID) and `--cf-team-domain` (`<team>.cloudflareaccess.com`), then re-run Step 5. |
| `403 Account <email> is not authorized for this Prozen session` after Zero Trust login | The user authenticated via Cloudflare Access, but their email isn't in `--editors` / `--commenters` / `--viewers` or `--host-email`. Run `prozen publish paper.qmd --update --editors ... --commenters ...` with the full allowlist. |
| Browser stays stuck on your Cloudflare billing/login email (`403 Account <cf-email> is not authorized`) even after trying another login method | Cloudflare Access caches two `CF_Authorization` cookies (app + team domain). Visit **both** `https://prozen.yourdomain.com/cdn-cgi/access/logout` and `https://<team>.cloudflareaccess.com/cdn-cgi/access/logout`, verify via `https://prozen.yourdomain.com/cdn-cgi/access/get-identity`, and remove your Cloudflare login email from Policy 1 (and uncheck the built-in **Cloudflare** login method on the Access app) unless you also add it as `--host-email` or `--editors`. |
| `prozen pull` / `log` / `revoke` still hits an old `*.workers.dev` URL after switching to a custom domain | `~/.config/prozen/published.json` stored the previous URL for that file. Re-publish with `prozen publish paper.qmd --update --editors ...` to update it, or revoke the old session via `prozen revoke --relay https://prozen-relay.<subdomain>.workers.dev paper.qmd` and publish fresh. |
| `No loader is configured for ".html" files: paper.html` | You ran `wrangler deploy paper.html`. `wrangler` deploys the relay Worker, not Quarto output—use `prozen relay deploy cloudflare` once, then `prozen publish paper.qmd`. |
| `Failed to create R2 bucket "prozen-relay-assets"` | Activate R2 once in Cloudflare Dashboard (**Storage & Databases → R2 Object Storage**, Step 2), then re-run `prozen relay deploy cloudflare`. |
| `prozen relay deploy cloudflare` didn't preserve earlier domain/Access flags | Upgrade your `prozen` binary to the latest release (or re-run `bun run install:bin` if developing from source) so it includes saved `deployConfig` support, then re-run Step 5 once. |
