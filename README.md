<h1 align="center">Plunk + Resend</h1>

<p align="center">
  The open-source email platform <a href="https://github.com/useplunk/plunk">Plunk</a>, with pluggable sending providers.<br/>
  Send through <a href="https://resend.com">Resend</a> instead of AWS SES and keep every Plunk feature: campaigns, workflows and analytics included.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue" alt="License: AGPL-3.0"/></a>
  <a href="https://github.com/FadliGr1/plunk-resend/pkgs/container/plunk-resend"><img src="https://img.shields.io/badge/docker-ghcr.io%2Ffadligr1%2Fplunk--resend-blue?logo=docker" alt="Docker image"/></a>
  <a href="https://github.com/useplunk/plunk"><img src="https://img.shields.io/badge/upstream-useplunk%2Fplunk-black" alt="Upstream"/></a>
</p>

> **Ringkasan dalam Bahasa Indonesia** ada di [bagian akhir](#ringkasan-bahasa-indonesia).

---

## Contents

- [Why this fork](#why-this-fork)
- [What's different from upstream Plunk](#whats-different-from-upstream-plunk)
- [Quick start (new install)](#quick-start-new-install)
- [Upgrading an existing Plunk install](#upgrading-an-existing-plunk-install)
- [Setting up Resend, step by step](#setting-up-resend-step-by-step)
- [Running everything on one domain (nginx)](#running-everything-on-one-domain-nginx)
- [How it works](#how-it-works)
- [Resend events and what they do in Plunk](#resend-events-and-what-they-do-in-plunk)
- [Rate limits](#rate-limits)
- [Limitations compared with SES](#limitations-compared-with-ses)
- [Security notes](#security-notes)
- [Troubleshooting](#troubleshooting)
- [Keeping up with upstream](#keeping-up-with-upstream)
- [Development and tests](#development-and-tests)
- [License](#license)
- [Ringkasan Bahasa Indonesia](#ringkasan-bahasa-indonesia)

## Why this fork

Upstream Plunk sends every email through **AWS SES** and won't start without AWS credentials. If you
have no AWS account, or your sending domain is already set up with Resend, you can't use it.

This fork puts the SES calls behind a small provider interface and adds **Resend** as a second
provider:

- **SES still works exactly as before** and stays the default. An upgraded instance behaves like
  upstream until you change something.
- Each **project** picks its own provider in the dashboard (*Settings → Email providers*). You paste
  the Resend API key and webhook secret there, not into environment variables.
- **Analytics keep working.** Delivered, opened, clicked, bounced and complained events come from a
  Resend webhook and feed the same code that handles SES's SNS events. The dashboard, the activity
  feed, campaign stats, workflow triggers and the automatic bounce/complaint unsubscribes all behave
  as they do with SES.
- **Plunk's public API is unchanged.** `/v1/track`, `/v1/send`, `/contacts` and outgoing workflow
  webhooks work exactly as they do upstream.

## What's different from upstream Plunk

| Area | Upstream Plunk | Plunk + Resend |
| --- | --- | --- |
| Sending | AWS SES only | AWS SES (default) or Resend, chosen per project |
| AWS env vars (`AWS_SES_*`) | Required, or the API won't start | Optional |
| Dashboard | Settings: General, Team, Security, Domains, SMTP, Data | Adds **Settings → Email providers** |
| Domain verification | SES DKIM tokens | SES, or the domain's status and DNS records in Resend |
| Engagement events | SNS → `/webhooks/sns` | SNS, or Resend → `/webhooks/resend/<projectId>` (Svix-signed) |
| Provider secrets | n/a | AES-256-GCM encrypted in the database, never returned by the API |

Code map (all changes are marked `Fork:` in comments):

| Path | What it does |
| --- | --- |
| `apps/api/src/services/providers/types.ts` | The `EmailProvider` interface |
| `apps/api/src/services/providers/SesProvider.ts` | SES: forwards to the unchanged upstream `SESService` |
| `apps/api/src/services/providers/ResendProvider.ts` | Resend API client: send, domains, rate limit, retries |
| `apps/api/src/services/providers/resendWebhook.ts` | Svix signature check, and Resend event → SES event mapping |
| `apps/api/src/services/EmailProviderService.ts` | Per-project settings, encryption, provider selection |
| `apps/api/src/controllers/Webhooks.ts` | `POST /webhooks/resend/:projectId`; the SES event logic is shared |
| `apps/api/src/controllers/Projects.ts` | `GET`/`PUT /projects/:id/email-provider` |
| `apps/web/src/components/EmailProviderSettings.tsx` | The settings page |
| `packages/db/prisma/migrations/20261204120000_add_email_provider_settings` | New table `email_provider_settings` |

## Quick start (new install)

The image is published to GHCR on every push to `next`:

```
ghcr.io/fadligr1/plunk-resend:latest      # newest build
ghcr.io/fadligr1/plunk-resend:sha-<commit>   # a specific build (recommended for production)
```

Self-hosting works the same way as upstream, so follow the
[Plunk self-hosting guide](https://docs.useplunk.com/self-hosting/introduction) with these changes:

1. Use the `docker-compose.yml` in this repository. It already points at the fork's image. Or, in
   your own compose file, replace `ghcr.io/useplunk/plunk` with `ghcr.io/fadligr1/plunk-resend`.
2. Copy `.env.self-host.example` to `.env` and fill it in. If you only send through Resend, leave
   `AWS_SES_REGION`, `AWS_SES_ACCESS_KEY_ID` and `AWS_SES_SECRET_ACCESS_KEY` empty.
3. Set a strong `JWT_SECRET` (`openssl rand -hex 32`). It also encrypts the provider secrets (see
   [Security notes](#security-notes)).
4. `docker compose up -d`. Database migrations run automatically when the container starts.
5. Sign up in the dashboard, create a project, then follow
   [Setting up Resend](#setting-up-resend-step-by-step).

## Upgrading an existing Plunk install

Your data stays. The fork only **adds** one table (`email_provider_settings`), and the migration
runs on startup.

```bash
cd /path/to/your/plunk               # where docker-compose.yml lives

# 1. Back up the compose file and the database
cp docker-compose.yml docker-compose.yml.bak-$(date +%Y%m%d)
docker exec plunk-postgres pg_dump -U plunk -Fc plunk > plunk-$(date +%Y%m%d).dump

# 2. Point the plunk service at the fork's image (pin a sha- tag for production)
#    image: ghcr.io/fadligr1/plunk-resend:sha-xxxxxxx

# 3. Pull and recreate only the plunk container
docker compose pull plunk
docker compose up -d plunk
docker logs -f plunk                 # wait for the migrations and "healthy"
```

Every project keeps sending through SES until an admin switches it. To roll back, restore the old
`image:` line and run `docker compose up -d plunk`. Upstream Plunk ignores the extra table.

> **Upgrading from an old upstream version?** This fork tracks a recent upstream `next`, so you also
> get every upstream change and migration since your version. Read the upstream
> [CHANGELOG](CHANGELOG.md), and take the database backup above first.

## Setting up Resend, step by step

You need a project admin (owner or admin role) in Plunk and access to your Resend account.

### 1. Create a Resend API key

Resend → **API Keys** → *Create API key*, with permission **Full access**.

Plunk needs Full access because it reads your Resend domains to verify them. A *Sending access* key
can send, but the settings page rejects it when you save it.

### 2. Turn Resend on in Plunk

Plunk dashboard → **Settings → Email providers**:

1. Switch **Resend** on.
2. Paste the API key into **API key**. When you save, Plunk checks the key with Resend, stores it
   encrypted, and from then on only shows its last four characters.
3. Leave **Requests per second** at `2` (Resend's default team limit) unless your plan allows more.
   See [Rate limits](#rate-limits).
4. Under **Sending provider**, choose **Resend**.
5. Click **Save**.

From now on every email from this project goes out through Resend: campaigns, transactional
(`/v1/send`), workflows and campaign test sends. Other projects are not affected.

### 3. Verify your sending domain

Plunk dashboard → **Settings → Domains** → add your domain (for example `example.com`) → press refresh.

- If the domain is **already verified in Resend**, Plunk shows it as verified straight away.
- If Resend doesn't have the domain yet, Plunk adds it to your Resend account and shows the DNS
  records Resend wants: DKIM `TXT resend._domainkey`, plus `MX` and `TXT` on `send.<domain>` for
  bounces and SPF. Add them at your DNS provider, wait a few minutes, then press refresh again.
  Plunk also re-checks every 5 minutes.

These records don't touch your domain's own `MX` record, so your normal mailboxes keep working.

### 4. Connect the analytics webhook

The Email providers page shows an **Endpoint URL** like
`https://<your-plunk-api>/webhooks/resend/<projectId>`.

1. Resend → **Webhooks** → *Add endpoint* → paste that URL.
2. Select these events:
   `email.delivered`, `email.opened`, `email.clicked`, `email.bounced`, `email.complained`,
   `email.suppressed`, `email.failed`
3. Create the endpoint, open it, and copy its **Signing secret** (`whsec_…`).
4. Back in Plunk → Email providers → paste it into **Signing secret** → **Save**.

Each project has its own endpoint URL and secret. If several Plunk projects share one Resend account,
add one endpoint per project. Each endpoint ignores emails that aren't its project's.

### 5. Turn on open and click tracking in Resend

Resend only reports opens and clicks when tracking is on for the domain:
Resend → **Domains** → your domain → **Configuration** → enable *Open tracking* and *Click tracking*.

### 6. Send a test

Create a campaign, click *Send test* to your own address, or call the API:

```bash
curl -X POST https://<your-plunk-api>/v1/send \
  -H "Authorization: Bearer sk_..." \
  -H "Content-Type: application/json" \
  -d '{"to":"you@example.com","subject":"Hello from Plunk + Resend","body":"<p>It works</p>","from":"hello@example.com"}'
```

Within a few seconds the email shows as **Delivered** in Plunk's activity feed. When you open it,
it shows as **Opened**. In Resend → Webhooks → your endpoint, each event should show a `200` response.

## Running everything on one domain (nginx)

Upstream's Docker setup uses separate hostnames for the API and the dashboard. If you serve both from
**one hostname** with path-based routing (`API_URI` = `DASHBOARD_URI`), two paths need care:

- `/unsubscribe/<id>`: mail providers send a `POST` here for one-click unsubscribe (RFC 8058, the
  `List-Unsubscribe-Post` header). It must reach the **API**. A person clicking the link sends a
  `GET`, which must render the **dashboard** page. Otherwise the API redirects to itself.
- `/emails/...`: an API route in recent Plunk versions.

Excerpt for a custom `nginx.conf.template` (http level, next to the `upstream` blocks):

```nginx
map $request_method $plunk_unsubscribe_upstream {
    POST    plunk_api;
    default plunk_web;
}

server {
    # ...
    location ~ ^/unsubscribe/ {
        proxy_pass http://$plunk_unsubscribe_upstream;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # include "emails" and "webhooks" in your API location
    location ~ ^/(v1|auth|users|projects|config|track|events|contacts|templates|campaigns|workflows|analytics|system|activity|domains|actions|segments|uploads|webhooks|oauth|emails) {
        proxy_pass http://plunk_api;
        # ...
    }
}
```

## How it works

```
 campaign / workflow / /v1/send
            │
            ▼
   email worker (BullMQ) ──► EmailProviderService.sendEmail(projectId, …)
                                 │
              ┌──────────────────┴──────────────────┐
              ▼                                     ▼
        SesProvider                           ResendProvider
   (upstream SESService,                (POST api.resend.com/emails,
    raw MIME via SES)                    per-team rate limit in Redis)
              │                                     │
     SNS → /webhooks/sns              Resend → /webhooks/resend/:projectId
              │                          (Svix signature, map to SES shape)
              └──────────────┬──────────────────────┘
                             ▼
              processOutboundEvent() — one shared handler:
         email status/timestamps · campaign stats · activity feed ·
         workflow events · contact unsubscribe · bounce/complaint limits
```

- **Choosing the provider:** each project has at most one row in `email_provider_settings`. No row
  means SES. Settings are cached in Redis for 60 seconds and cleared when you save.
- **Sending through Resend:** Resend's API takes fields, not raw MIME, so the provider passes on
  everything Plunk would have put in the MIME message: HTML, the plain-text part, `Reply-To`,
  attachments (inline images via `content_id`), and every Plunk header, `List-Unsubscribe` and
  `List-Unsubscribe-Post` included. The message is tagged `plunk-project=<projectId>`, just like
  SES's message tag.
- **Message IDs:** Resend's email ID is stored as the email's `messageId`, and webhook events are
  matched to the email by that ID.

## Resend events and what they do in Plunk

| Resend event | Treated as | Effect in Plunk |
| --- | --- | --- |
| `email.delivered` | SES `Delivery` | Status *Delivered*, `deliveredAt`, `email.delivery` event |
| `email.opened` | SES `Open` | Status *Opened*, `openedAt` (first), `opens` +1, `email.open` event |
| `email.clicked` | SES `Click` | Status *Clicked*, `clickedAt` (first), `clicks` +1, link stored, `email.click` event |
| `email.bounced` (Permanent) | SES `Bounce` Permanent | Status *Bounced*, contact unsubscribed, counts toward the bounce rate |
| `email.bounced` (Transient) | SES `Bounce` Transient | Event recorded only; status and subscription unchanged |
| `email.complained` | SES `Complaint` | Status *Complained*, contact unsubscribed, counts toward the complaint rate |
| `email.suppressed` | SES account-suppression bounce | Contact unsubscribed, **not** counted as a new bounce |
| `email.failed` | (fork) | Email marked *Failed* with Resend's reason |
| `email.sent`, `email.delivery_delayed`, `email.scheduled`, others | ignored | `200 OK`, nothing recorded |

Status changes follow upstream's precedence, so events arriving out of order never downgrade a
bounce or complaint. An event for an email that belongs to another project, or isn't from Plunk at
all (another app on the same Resend team), gets `200 OK` and is ignored, so Resend never retries it.

## Rate limits

Resend limits API requests **per team** (2 per second by default), and Plunk's worker treats a
failed send as final. So the Resend provider:

- keeps a requests-per-second budget per API key in Redis, shared by every Plunk process, and set
  under *Requests per second*;
- waits and retries when Resend answers `429` (honouring `Retry-After`), and retries `5xx` errors
  twice.

If other applications send through the **same Resend team** (sign-in emails from your own app, for
example), they share that limit. Set *Requests per second* below your plan's limit to leave them
room.

## Limitations compared with SES

- **Tracking toggle:** with Resend, open and click tracking is a domain setting in Resend, so
  Plunk's per-email "disable tracking" option has no effect.
- **Bot opens:** SES flags machine opens (`isBotEvent`) and Plunk ignores them. Resend has no such
  flag, so every open counts.
- **Inbound email** (receiving mail) is still SES-only.
- **Removing a domain** from a Plunk project never deletes it from Resend, on purpose, because the
  domain may be in use elsewhere. Remove it in Resend yourself if you want to.

## Security notes

- **Secrets** (Resend API key, webhook signing secret) are encrypted with AES-256-GCM. The key is
  derived from `JWT_SECRET` (HKDF). The API never returns them, only whether one is set and its last
  four characters. **If you change `JWT_SECRET`, paste the secrets again.**
- **Only project admins** can view or change provider settings, and only from the dashboard. Project
  API keys (`sk_…`) can't.
- **Webhooks** are rejected unless the Svix signature matches the project's secret, and the
  timestamp is within 5 minutes (replay protection).
- **Protect your dashboard.** If you run Plunk only for yourself, set `DISABLE_SIGNUPS=true` after
  creating your account. Consider putting the dashboard behind an access proxy (Cloudflare Access,
  for example), and keep the public paths open: `/unsubscribe`, `/manage`, `/subscribe`, `/v1`,
  `/webhooks`.
- **Stay patched.** This fork does not update itself from upstream. See
  [Keeping up with upstream](#keeping-up-with-upstream).

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Saving the API key says *"Resend did not accept this API key"* | Wrong key, or a *Sending access* key. Create a **Full access** key. |
| Emails fail with *"No Resend API key is set"* or *"Resend is switched off"* | The active provider can't send. Check Settings → Email providers. |
| Emails fail with *"AWS SES is not configured"* | The project still uses SES, but the server has no `AWS_SES_*`. Switch the project to Resend. |
| Emails send but nothing shows as Delivered or Opened | Webhook not set up. Check the endpoint URL and the selected events, and that the signing secret is pasted in Plunk. In Resend → Webhooks, look at the endpoint's response codes: `401` means a wrong secret, `404` means no secret is saved in Plunk. |
| Delivered works, Opened/Clicked never do | Turn on open and click tracking for the domain in Resend. |
| Domain stays *Pending* | Plunk shows what Resend says. Check Resend → Domains, add the missing DNS records, then press refresh. |
| `429` / slow campaigns | You're at Resend's team limit. Raise your plan's limit, or lower *Requests per second* if other apps share the team. |

API logs: `docker logs plunk 2>&1 | grep -E "RESEND|WEBHOOK|EMAIL-PROCESSOR"`.

## Keeping up with upstream

```bash
git remote add upstream https://github.com/useplunk/plunk.git   # once
git fetch upstream
git merge upstream/next      # resolve conflicts; fork changes are marked "Fork:"
yarn test:run
git push                     # CI builds a new image
```

Merge upstream regularly, especially for security fixes.

## Development and tests

Same as upstream (see [README.upstream.md](README.upstream.md) and [CLAUDE.md](CLAUDE.md)):

```bash
yarn install
yarn services:up                        # Postgres, Redis, MinIO for development
cp .env.example .env                    # AWS_SES_* may stay empty
yarn build --filter="@plunk/*"
yarn dev
```

The tests need Postgres and Redis (see `.github/workflows/ci.yml` for the `.env` the tests use):

```bash
yarn test:run
# the fork's own tests:
yarn vitest run apps/api/src/services/__tests__/EmailProviderService*.test.ts \
                apps/api/src/controllers/__tests__/Webhooks.resend.test.ts
```

Adding another provider means implementing `EmailProvider` (`providers/types.ts`), adding it to the
`EmailProviderType` enum and `EmailProviderService.fromSettings`, and, for analytics, mapping its
webhook events onto the SES shape as `resendWebhook.ts` does.

## License

[AGPL-3.0](LICENSE), like upstream Plunk. Plunk is © its authors. This fork is not affiliated with
Plunk or Resend.

If you run a modified version of this software as a network service (Plunk's unsubscribe and
preference pages are public), the AGPL requires you to make your modified source available to its
users. Keep your fork public, and keep the source link on the Email providers page.

---

## Ringkasan Bahasa Indonesia

**Plunk + Resend** adalah fork dari [Plunk](https://github.com/useplunk/plunk) (platform email
open-source) yang bisa kirim email lewat **Resend**, nggak cuma AWS SES. SES tetap jalan seperti
biasa dan tetap jadi default.

**Cara pakai singkat:**

1. **Deploy:** pakai image `ghcr.io/fadligr1/plunk-resend` (ganti `image:` di docker-compose
   Plunk kamu). Variabel `AWS_SES_*` boleh dikosongkan. Migrasi database jalan otomatis, data lama
   tetap aman. Backup dulu: `pg_dump` dan salinan docker-compose.
2. **API key:** di Resend, buat API key **Full access**.
3. **Aktifkan Resend:** di Plunk → **Settings → Email providers** → nyalakan Resend, paste API key,
   pilih Resend sebagai provider aktif → Save.
4. **Domain:** di **Settings → Domains**, tambahkan domain lalu klik refresh. Kalau domain sudah
   terverifikasi di Resend, langsung tampil *Verified*. Kalau belum, isi record DNS yang ditampilkan.
   Record ini nggak mengubah MX domain utama, jadi mailbox tetap aman.
5. **Webhook analytics:** di Resend → **Webhooks** → Add endpoint, pakai URL dari halaman Email
   providers. Pilih event `email.delivered`, `email.opened`, `email.clicked`, `email.bounced`,
   `email.complained`, `email.suppressed`, `email.failed`. Salin *Signing secret* (`whsec_…`)
   ke Plunk → Save.
6. **Tracking:** di Resend → Domains → domain kamu, nyalakan *Open tracking* dan *Click tracking*.
7. **Tes:** kirim test campaign atau `/v1/send` ke email sendiri. Status *Delivered* dan *Opened*
   akan muncul di activity Plunk.

**Penting:**

- API key dan secret disimpan terenkripsi pakai kunci dari `JWT_SECRET`. Kalau `JWT_SECRET`
  diganti, paste ulang keduanya.
- Batas kirim Resend default 2 request/detik per team, dan dipakai bareng aplikasi lain yang
  memakai akun Resend yang sama. Atur *Requests per second* di halaman settings.
- Menghapus domain di Plunk **tidak** menghapus domain di Resend.
- Batasi akses dashboard (`DISABLE_SIGNUPS=true`), dan sesekali merge update keamanan dari upstream.
- Lisensi AGPL-3.0: repo ini harus tetap public.
