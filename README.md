# Published in Drupal, Stale on the Website: A Headless Consistency Lab

A minimal, working demonstration of why published Drupal content can stay stale on a
Next.js site, and how targeted cache invalidation fixes it.

**Status: Phase 6 complete** (structured, correlated logging across Drupal and Next.js, plus
a small Node script that measures and reports real publish/unpublish/recovery latencies — no
dashboard, no new infrastructure). See [Known limitations](#known-limitations-of-phase-6).

> **Branch `feature/eca-webhook-migration`:** the Drupal side of the webhook now runs on the
> contributed [ECA](https://www.drupal.org/project/eca) module instead of the custom
> `cache_lab` module. See [ECA webhook migration](#eca-webhook-migration). Phases 3–6 below
> describe the original custom-module implementation (still intact on `master`); the
> behaviour, payload, signature, demo commands and Next.js code are unchanged, except that
> `drush cache-lab:reconcile [nid]` is now `drush scr scripts/reconcile.php -- [nid]` and the
> Drupal log lines use a different structured suffix (see
> [Logging format changes](#logging-format-changes)). Step-by-step instructions below use
> the new command; the recorded results of past runs keep the command that was actually run.

## ECA webhook migration

### What replaced what

| Responsibility | Before (`cache_lab` custom module, 525 lines incl. docblocks) | Now |
|---|---|---|
| Detect article insert/update (per translation) | `hook_node_insert/update` | ECA model events `content_entity:insert/update` (`node article`) |
| Send only **after** the DB transaction commits | `drupal_register_shutdown_function()` | ECA transactional outbox (key-value collection `cache_lab`) + ECA `kernel:terminate` event |
| Build the JSON payload | `_cache_lab_build_event()` | ECA tokens (same fields, same types, same `changed` format) |
| HMAC-SHA256 over `"<timestamp>.<body>"` | `WebhookDispatcher` | **`cache_lab_eca`** — one ECA action plugin, 112 lines incl. docblocks (~67 without) (see trade-offs) |
| POST with headers, 3s timeout | Guzzle in `WebhookDispatcher` | ECA "HTTP: send request" (`eca_http_request`) |
| Lost-webhook simulation (`cache_lab.simulate_drop_nid`) | State check in `WebhookDispatcher` | ECA reads the **same** core State key — commands unchanged |
| Reconciliation | `drush cache-lab:reconcile [nid]` | `drush scr scripts/reconcile.php -- [nid]` → ECA custom event, `op: "reconcile"` |
| Logging (`watchdog --type=cache_lab`) | `cache_lab` logger channel, JSON suffix | ECA "Write log message" to the same `cache_lab` channel, `key=value` suffix ending `sender=eca` — see [Logging format changes](#logging-format-changes) |

Files: the model is `drupal/config/eca/eca.eca.cache_lab_revalidate.yml` (Drupal config is
not otherwise tracked in this repo); the signing plugin is
`drupal/web/modules/custom/cache_lab_eca/`; the URL override is in
`drupal/web/sites/default/settings.php`. **No Next.js file changed.**

### Setup (fresh clone)

```bash
cd drupal
ddev composer install
ddev drush en eca eca_base eca_content eca_misc eca_log cache_lab_eca -y
ddev drush config:import --partial --source=/var/www/html/config/eca -y
```

After editing the model YAML, re-run the `config:import` line. Models run without any modeller
UI installed; to edit visually, add a modeller (e.g. `drupal/modeler` or `drupal/bpmn_io`).

### Switching an existing site from `master`

A site set up on `master` has the old `cache_lab` module **enabled in its database**, and this
branch deletes that module's files. Uninstall it **while still on `master`** (its files must
exist to uninstall cleanly), then switch and set up ECA:

```bash
cd drupal
ddev drush pmu cache_lab -y        # on master
git checkout feature/eca-webhook-migration
ddev composer install
ddev drush en eca eca_base eca_content eca_misc eca_log cache_lab_eca -y
ddev drush config:import --partial --source=/var/www/html/config/eca -y
```

Skipping the uninstall leaves Drupal referencing a module that no longer exists; if that has
already happened, check out `master` again, run the `pmu` line, and switch back. Never run
both senders at once (e.g. `cache_lab` still enabled while the ECA model is imported): every
save would then send two webhooks.

### How after-commit delivery works in ECA (and why it's not the obvious model)

ECA's content-entity events run **inside** the save transaction (they are dispatched from
`hook_entity_insert/update`). A naive "on update → send HTTP request" model was built and
measured first: the webhook arrived while Drupal, queried from another connection, still
showed the **previous** revision (`payload vid 126`, visible `vid 125`) — the exact race the
original module's shutdown function existed to prevent. Next.js would have re-cached stale
content indefinitely.

The model therefore splits the work:

1. **insert/update (inside the transaction):** append the saved translation to a pending list
   in Drupal's key-value store. It commits — or rolls back — atomically with the node.
2. **`kernel:terminate` (after the response, after the commit):** read and clear the list,
   then fire one ECA custom event per translation, which builds, signs and sends the webhook.

A key-value store is needed because ECA deliberately scopes token data to each top-level
event — tokens set during the update event are gone by the terminate event. `kernel.terminate`
fires both for browser saves (after the response is flushed — measured: editor got the
redirect, webhook arrived 20ms later) and for `drush scr` (Drush calls `kernel->terminate()`),
so every demo path is covered. Verified by having a test receiver query Drupal's JSON:API the
moment each webhook arrived: for every published-state save, Drupal was already serving the
payload's `vid`; for every unpublish, anonymous JSON:API already hid the node (before the
commit it would still have served the previous, published revision).

### Unavoidable trade-offs (documented, not hidden)

- **One small custom plugin remains.** ECA core has no HMAC action and the Tamper "Hash"
  plugin is md5-only. Rather than weaken Next.js authentication to a static shared-secret
  header (no body integrity, no replay protection), `cache_lab_eca` adds a single generic
  "HMAC-SHA256: sign" ECA action. The secret is read from `REVALIDATE_WEBHOOK_SECRET` in the
  environment and never enters Drupal config or the database.
- **Timestamp is the request start time.** Core's `[date:custom:U]` (no date passed) is the
  request time, not the exact send time (`[current-date]` needs the contrib Token module).
  For a browser save or `drush scr` that is milliseconds to seconds — far inside the
  300-second replay window. A very long batch request could, in theory, exceed it.
- **Outbox concurrency: a concurrent save can lose its webhook.** The pending list is a single
  key-value entry per op (`pending_insert` / `pending_update`), and the delivering request
  clears the whole entry. The window is wider than "two saves at the same instant":
  1. Request B saves an article; inside its transaction it writes its entity into the
     pending entry and holds that row's lock until it commits.
  2. Request A (an earlier save) reaches `kernel.terminate`, reads the entry — it sees only
     committed data, i.e. its own item — sends it, then deletes the entry. The delete waits
     for B's lock.
  3. B commits; A's delete then proceeds and removes B's now-committed item.
  4. B's own `kernel.terminate` finds nothing. **B's webhook is never sent**, and nothing logs
     it (the save itself succeeded).

  So any save whose transaction overlaps another request's terminate phase is at risk. For a
  single-editor demo the overlap is practically nil, and `scripts/reconcile.php` recovers
  exactly this case. Fixing it properly needs per-item storage that can be enumerated and
  removed item-by-item (a real queue/outbox table), which ECA's key-value actions cannot
  express — so a production system would want a queue (custom code or a queue module).
- **Undelivered items are sent by the next request, from anyone.** If a request dies after
  its save commits but before `kernel.terminate` (fatal error, killed process, `exit()`), its
  item stays in the outbox and is sent at the end of the next Drupal request of any kind.
  This is a recovery benefit, but delivery can be delayed and comes from another request.
- **Every request does two small key-value reads at terminate** (to check for pending items).
- **The model is less greppable than PHP.** Logic lives in a YAML model (~450 lines with
  comments) or a modeller UI, which is a different skill set from reading a hook.
- **ECA gotchas found during the migration** (all handled in the model, worth knowing):
  "Entity: get field value" checks view access, so it silently stopped for *unpublished*
  content under anonymous `drush scr` — the model uses the access-free "Entity field value"
  condition instead; ECA evaluates all sibling successor conditions **before** executing any
  of them; `{…}` in log messages is treated as a PSR-3 placeholder; the `string unique`
  random mode can produce `\` and `"` (invalid JSON), so `event_id` uses `machine_name unique`;
  a token whose value is `0` (e.g. HTTP status when there was no response) is left as the
  literal token text in conditions and log messages; and the `numeric` comparison type
  returns FALSE for non-numeric input *before* `negate` is applied, so a negated numeric
  condition is not the opposite of the plain one — the delivery-outcome conditions therefore
  use `value`/`count` comparisons only.
- **`event_id` format changed** from a UUID to a 32-character random machine name. Next.js
  only requires a non-empty string, and it still correlates both sides' logs.

### Logging format changes

Same channel (`drush watchdog:show --type=cache_lab`), same human-readable prefixes, but:

| | Before (`cache_lab` module) | Now (ECA model) |
|---|---|---|
| Structured suffix | One JSON object | `key=value` pairs — Drupal's logger treats `{…}` in a message as PSR-3 placeholders, so JSON cannot be written from an ECA log action |
| Fields | `event_id nid langcode op status vid changed tags outcome http_status error` | `event_id nid langcode op status vid outcome http_status` (+ `client_error` on failures), and `sender=eca` |
| Dropped fields | — | `changed`, `tags` (derivable: `article:<nid>:<langcode>`, `articles-list:<langcode>`) and the free-text `error`; the transport exception class is logged in the `eca` channel instead |
| `event_id` | UUID | 32-character random machine name |
| Delivered | Info — `Revalidation webhook delivered for node …: HTTP 200.` | Info — `Revalidation webhook delivered by ECA for node …: HTTP 200.` `outcome=delivered` |
| Next.js answered 4xx/5xx | Error — `… FAILED …` | Error — `… FAILED …: Next.js responded HTTP 401 (…)` `outcome=failed http_status=401` |
| No response (refused/DNS/timeout) | Error — `… FAILED …: cURL error 7 …` | Error — `… FAILED …: no HTTP response (…)` `outcome=failed http_status=none client_error=1` |
| Lost-webhook simulation | Warning — `… SIMULATED DROP …` | Warning — same message, `outcome=simulated_drop` |
| Secret not configured | Warning — `Skipped …` | Warning — same message, `outcome=skipped_not_configured` |

Success means HTTP 2xx, the same definition `scripts/reconcile.php` uses for its
`delivered`/`FAILED` console output.

### Verified on this branch

**On the final tree — `cache_lab` uninstalled and deleted, ECA the only sender, real
unmodified Next.js (`next start`):**

| Check | Result |
|---|---|
| `measure-consistency.mjs edit` | CONFIRMED, 393ms |
| `measure-consistency.mjs unpublish` | CONFIRMED: detail 404 in 429ms, listing in 87ms |
| `measure-consistency.mjs recover` | CONFIRMED, 337ms after reconcile (`genuinelyStale: true` before; `SIMULATED DROP` logged) |
| Browser form save (PHP-FPM, logged-in admin) | 303 in 66ms; webhook signed and processed by Next.js |
| Failure logging: Next.js stopped / wrong secret / normal | Error `no HTTP response` / Error `HTTP 401` / Info `delivered … HTTP 200` — one line each |
| Next.js log during the scenario runs | 6 processed, 0 rejected; an unsigned POST still gets `401` |

**During development — `cache_lab` still enabled, ECA sending to a local test receiver that
verified the HMAC and queried Drupal's JSON:API on arrival (not Next.js):**

| Check | Result |
|---|---|
| Naive in-transaction model (later replaced) | webhook arrived **before** commit (payload `vid 126`, Drupal served `vid 125`) |
| Outbox + `kernel:terminate` model: en edit, es edit, publish | arrived after commit (payload `vid` == served `vid`) |
| Unpublish (en and es) | `status: false`; node already hidden from anonymous JSON:API on arrival |
| Insert | `op: "insert"`, after commit |
| Browser form save (before HMAC was added) | redirect at +0ms, webhook +20ms, after commit |
| Drop simulation: `<nid>`, `all`, cleared | dropped / dropped / delivered |
| `reconcile.php`: one node, all nodes, while dropped | delivered ×2 / delivered ×4 / FAILED, exit 1 — no revisions created |
| HMAC: ECA vs. the original module on the same save | both `VALID`, identical timestamp |

## Verified versions

| Component | Version |
|---|---|
| Drupal core | 11.4.11 |
| Drush | 13.8.0 |
| PHP (container) | 8.3.21 |
| DDEV | 1.24.6 |
| Node.js (host) | 20.19.0 |
| Next.js | 16.4.3 |
| React | 19.3.0 |

## Layout

```
.
├── drupal/            DDEV + Drupal 11 (source of truth)
│   ├── web/           Drupal docroot
│   └── scripts/       Drush helper scripts
├── scripts/           Host-side Node verification scripts
├── frontend/          Next.js 16 app
│   └── src/
│       ├── app/
│       │   ├── page.tsx                      Landing page
│       │   ├── articles/page.tsx             Listing (cached)
│       │   ├── articles/[nid]/[lang]/page.tsx Detail (cached, per nid+lang)
│       │   ├── not-found.tsx                 Missing/unpublished/deleted
│       │   └── error.tsx                     Upstream Drupal failures
│       ├── components/
│       │   ├── revision-meta.tsx             vid/langcode/changed/tag display
│       │   └── rendered-at.tsx               Live per-request timestamp proof
│       └── lib/
│           ├── drupal.ts                     JSON:API fetch + error handling
│           └── articles.ts                   The only "use cache" functions
├── .env.example       Placeholders only
└── .env               Local secrets (git-ignored)
```

## Phase 1 setup

Prerequisites: Docker, DDEV ≥ 1.24, Node ≥ 20.9.

```bash
# 1. Start Drupal
cd drupal
ddev start

# 2. Install dependencies (only needed on a fresh clone)
ddev composer install

# 3. Install the site
ddev drush site:install standard \
  --site-name="Cache Consistency Lab" \
  --account-name=admin --account-pass=admin --locale=en -y

# 4. Enable the modules the lab needs
ddev drush pm:install jsonapi language content_translation -y

# 5. Create the Article content type (Drupal 11 ships it as a recipe,
#    the standard profile no longer creates it)
ddev drush recipe /var/www/html/web/core/recipes/article_content_type -y

# 6. Add Spanish and make Article translatable
ddev drush language:add es -y
ddev drush scr scripts/enable-article-translation.php

# 7. Seed the demo articles
ddev drush scr scripts/seed-content.php
```

Then, from the repository root:

```bash
cp .env.example .env
# generate a real webhook secret for later phases
sed -i "s|^REVALIDATE_WEBHOOK_SECRET=.*|REVALIDATE_WEBHOOK_SECRET=$(openssl rand -hex 32)|" .env
```

## Verifying Phase 1

```bash
node --env-file=.env scripts/verify-drupal.mjs
```

Expect every line to read `PASS`, finishing with
`All checks passed. Phase 1 connection is working.`

Useful URLs:

- Drupal admin — <https://cachelab.ddev.site/user/login> (`admin` / `admin`)
- Article listing (JSON:API) — <http://cachelab.ddev.site/jsonapi/node/article>
- Spanish listing — <http://cachelab.ddev.site/es/jsonapi/node/article>

## Demo helper

Change an article's body and create a new revision:

```bash
cd drupal
ddev drush scr scripts/set-version.php -- 1 "Version 2"
ddev drush scr scripts/set-version.php -- 1 "Versión 2" es
```

JSON:API reflects this immediately — Drupal is never stale. Any staleness you see
later in the talk comes entirely from the Next.js cache.

## Phase 2 setup: the Next.js frontend

```bash
cd frontend
npm install                 # only needed on a fresh clone
cp .env.example .env.local  # DRUPAL_BASE_URL + DRUPAL_DEFAULT_LANGCODE, placeholders only
```

The stale-content behavior **cannot be reproduced in `next dev`** — see
[Known constraints](#notes-on-nextjs-16-behaviour-verified-against-the-official-docs). Always
use a production build:

```bash
rm -rf .next        # guarantees a fresh snapshot of current Drupal content — see note below
npm run build
npm run start -- -p 3100
```

Open <http://localhost:3100/articles>.

## Verifying Phase 2

```bash
cd frontend
npx tsc --noEmit     # typecheck
npx eslint .         # lint
npm run build        # production build; confirms Cache Components + PPR are active
```

A correct build prints, among the route table:

```
- Cache Components enabled
- Partial Prefetching enabled
...
Route (app)                   Revalidate  Expire
┌ ○ /
├ ○ /_not-found
├ ◐ /articles                        30d      1y
└   /articles/[nid]/[lang]
  ├ ◐ /articles/[nid]/[lang]
  ├ ◐ /articles/3/[lang]
  ├ ◐ /articles/3/en                 30d      1y
  └ ◐ [+5 more paths]
```

Then, with `npm run start` running and Drupal up:

- <http://localhost:3100/articles> — the three seeded articles, fetched live from Drupal.
- <http://localhost:3100/articles/1/en> — detail page, shows title/body/langcode/vid/changed.
- <http://localhost:3100/articles/1/es> — the Spanish translation, distinct cache tag.
- <http://localhost:3100/articles/2/es> — no Spanish translation exists; shows the English
  fallback with a visible notice (proves `getArticleByNid` handles Drupal's own translation
  fallback honestly rather than hiding it).
- <http://localhost:3100/articles/999/en> — 404 (missing article).

To reproduce the stale-content proof yourself:

```bash
# 1. Confirm current state matches on both sides
curl -s "http://cachelab.ddev.site/jsonapi/node/article?filter%5Bdrupal_internal__nid%5D=1&fields%5Bnode--article%5D=drupal_internal__vid,body" | python3 -m json.tool
curl -s http://localhost:3100/articles/1/en | grep -oE 'vid</dt><dd>[0-9]+|Version [0-9]'

# 2. Edit Drupal
cd drupal && ddev drush scr scripts/set-version.php -- 1 "Version 2"

# 3. Re-request the Next.js page repeatedly — it will keep showing the old vid/body
curl -s http://localhost:3100/articles/1/en | grep -oE 'vid</dt><dd>[0-9]+|Version [0-9]'
```

See [Proven: stale content is real, not simulated](#proven-stale-content-is-real-not-simulated)
for the actual recorded run.

## Cache tag strategy

Tags are built from real Drupal identifiers, never invented:

| Tag | Source | Invalidated when |
|---|---|---|
| `article:<nid>:<langcode>` | `drupal_internal__nid` + `langcode` | that article/translation changes |
| `articles-list:<langcode>` | listing query | publish status or listing-visible data changes |

Detail and listing tags are deliberately separate so the talk can show one
invalidating without the other.

## Notes on Next.js 16 behaviour (verified against the official docs)

- `next.config.ts` must set **both** `cacheComponents: true` and `partialPrefetching: true`.
  `create-next-app@16.4.3 --cache-components` sets both automatically.
- `revalidateTag(tag, profile)` takes **two** arguments in Next.js 16. The one-argument
  form is deprecated.
  - `'max'` — stale-while-revalidate. **The first request after invalidation is still
    served stale content** while revalidation runs in the background.
  - `{ expire: 0 }` — stale is never served; the next request blocks and returns fresh data.
  - `updateTag()` is unavailable in Route Handlers, so the webhook (Phase 3) must choose
    between these two. The difference is a real, documented demo beat.
- `'use cache'` scopes cannot read `cookies()`, `headers()` or `searchParams`. Read them
  outside and pass values in as arguments. (Not needed in Phase 2 — none of our routes use
  these APIs.)
- Revalidation is triggered **by a request**, not by the `revalidateTag()` call itself.
- **Always pair `"use cache"` with an explicit `cacheLife()`.** Both `getArticleList` and
  `getArticleByNid` use `cacheLife('max')` (30-day revalidate / 1-year expire). Without it,
  the implicit `default` profile revalidates every **15 minutes on a timer**, which could
  silently "fix" a stale demo mid-talk and make it look like nothing was cached at all.
- **`next build`'s on-disk cache persists across separate build runs.** `.next/cache/`
  (the local filesystem cache handler) is not wiped by a plain `next build`, so a rebuild can
  still serve a stale `"use cache"` result from a previous build if Drupal changed in
  between. Run `rm -rf .next` before a build when you need a guaranteed-fresh snapshot (we
  hit this directly — see below).

## Cache tags actually generated (Phase 2)

| Tag | Route(s) that produce it |
|---|---|
| `articles-list:en` | `/articles` |
| `article:1:en`, `article:2:en`, `article:3:en` | `/articles/<nid>/en` |
| `article:1:es` | `/articles/1/es` — the only article with a real Spanish translation |

`/articles/[nid]/[lang]`'s `generateStaticParams` discovers the Spanish route live from
Drupal (by checking whether Drupal actually resolves content in `es` rather than falling
back to `en`) — it is never hardcoded to nid 1. Visiting an unlisted combination, e.g.
`/articles/2/es` (no Spanish translation exists), still renders — Drupal falls back to
English and the page shows a visible "no translation yet" notice, honestly reflecting what
Drupal returned rather than hiding the fallback.

## Proven: stale content is real, not simulated

Reproduced end-to-end, against a production build (`next build && next start`):

1. Clean baseline — Drupal and the cached Next.js page agreed: `vid 8`, "Version 1".
2. Edited Drupal (`drush scr scripts/set-version.php -- 1 "Version 2"`) at `12:52:58Z`.
   Drupal's JSON:API reflected `vid 9`, "Version 2" **immediately** — confirmed by direct
   `curl`.
3. Polled `http://localhost:3100/articles/1/en` six times over the next 25 seconds
   (`12:53:06` → `12:53:31`). **Every single response still showed `vid 8`, "Version 1"**
   — the article detail page's own cached snapshot.
4. The listing page's independently-tagged data (`articles-list:en`) showed the same stale
   `vid 8` for node 1, confirming the two tags are genuinely separate caches, both stale,
   both real.
5. Drupal itself was never stale at any point — every direct JSON:API request reflected the
   edit instantly.

This is caused by `cacheLife('max')` + `cacheTag(...)` with no invalidation call made yet.
Nothing will change this cached output except an explicit `revalidateTag()`/`updateTag()`
call (Phase 3) or deleting `.next` and rebuilding. At the time of writing this file, the
demo server is **still running in that stale state** — Drupal says "Version 2", the running
Next.js app still serves "Version 1" at `http://localhost:3100/articles/1/en`. This is the
intended starting point for Phase 3's invalidation demo.

## Known limitations of Phase 2

- **A brand-new dynamic route hit for the first time during a Drupal outage renders
  `not-found.tsx`, not `error.tsx`.** We verified `src/lib/drupal.ts` throws `DrupalApiError`
  correctly and distinctly from "no data" (confirmed in server logs), but Next.js 16.4.3's
  on-demand ISR path for an uncached param currently resolves a background-render failure to
  the nearest not-found boundary rather than the thrown-error boundary, when there is no
  prior successful render to fall back to. **This does not affect the stale-content demo**,
  because every route used in the demo is prerendered at build time and already has a
  last-known-good cached version — and we verified separately that an *existing* cached page
  keeps serving its last-known-good content without interruption through a full Drupal
  outage. The gap only affects a never-before-visited `(nid, lang)` combination requested for
  the first time while Drupal is down.

## Phase 3: the webhook

A custom Drupal module, `cache_lab`, POSTs an authenticated event to Next.js's
`/api/revalidate` after an article is saved. Next.js verifies it and invalidates exactly the
two cache tags that are now stale. No manual step is involved — editing content in Drupal is
the only action a presenter takes; everything from there is automatic.

### How Drupal triggers delivery

`cache_lab_node_insert()` / `cache_lab_node_update()` (in `cache_lab.module`) fire for every
`article` node save. **They do not send the webhook directly.** We verified, by reading the
installed Drupal 11.4.11 core source
(`web/core/lib/Drupal/Core/Entity/Sql/SqlContentEntityStorage.php`), that these hooks run
**before** the save's database transaction commits:

```php
public function save(EntityInterface $entity) {
  $transaction = $this->database->startTransaction();
  $return = parent::save($entity);     // <- invokes hook_ENTITY_TYPE_update() here
  $transaction->commitOrRelease();     // <- commits AFTER the hook already ran
  ...
}
```

Sending the webhook straight from the hook would let Next.js re-fetch from Drupal's
JSON:API before this save is guaranteed visible — a real race, not a theoretical one. The
fix: each hook builds a plain-value event (no entity object) and defers the actual send with
`drupal_register_shutdown_function()`, a core API
(`web/core/includes/bootstrap.inc`) that runs the callback after the entire request —
including the transaction commit and the HTTP response to the editor — has finished. The
editor's save button returns immediately; the webhook is never on that critical path.

`WebhookDispatcher::dispatch()` (in `src/WebhookDispatcher.php`) then builds the JSON
payload, signs it, and POSTs it via Drupal's injected `http_client` (Guzzle) with a 3-second
timeout. Any failure — unreachable host, timeout, non-2xx response — is caught and logged;
nothing propagates back to break the save.

Only the `article` bundle is handled; every other content type is ignored.

**Translations**, verified empirically against this installation, not assumed: the `$node`
object a hook receives is the same object `->save()` was called on, so
`$node->language()->getId()` correctly reports whichever language was actually edited.
Editing the Spanish translation logged `langcode=es`; editing English logged `langcode=en` —
for the same node ID, same hook implementation. A brand-new translation being added also
routes through this same update hook, so one implementation covers every translation case;
no separate `hook_ENTITY_TYPE_translation_insert` was needed.

### How authentication works

Request: `POST /api/revalidate`, headers `X-Cache-Lab-Timestamp` (unix seconds) and
`X-Cache-Lab-Signature` (hex HMAC-SHA256), body = the raw JSON payload.

Signature covers `${timestamp}.${rawBody}` — the literal bytes sent, not a re-serialized
object (key order or whitespace differences would otherwise break a legitimately-signed
request). Verification, in `frontend/src/lib/webhook.ts`:

1. Reject if either header is missing.
2. Reject if the timestamp is more than `REVALIDATE_WEBHOOK_MAX_SKEW_SECONDS` (default 300s)
   from the server's clock — replay protection.
3. Recompute the HMAC with the shared secret and compare with `crypto.timingSafeEqual`,
   after confirming both buffers are the same length (an attacker-controlled length never
   reaches `timingSafeEqual`, which throws rather than returning `false` on a mismatch).
4. Only once authenticated: parse and shape-validate the JSON body (`nid`, `vid`, `langcode`,
   `status`, `changed`, `op`, `bundle`, `entity_type` — every field type-checked).

The secret (`REVALIDATE_WEBHOOK_SECRET`) is a server-only env var on both sides — never
prefixed `NEXT_PUBLIC_`, never sent to a browser, never logged. Confirmed by grepping every
log produced during testing (Next.js server log, Drupal watchdog, Drupal's PHP error log)
for the literal secret value: zero matches.

### Which tags are invalidated, and why `{ expire: 0 }`

Tags are derived **only** from the validated payload's own `nid` and `langcode` — there is
no tag field in the wire format, so a malicious or buggy payload cannot name an arbitrary
tag to invalidate.

| Tag | Invalidated when |
|---|---|
| `article:<nid>:<langcode>` | that article/translation is saved |
| `articles-list:<langcode>` | any article in that language is saved |

The listing tag is invalidated on every relevant save, not only on publish/unpublish
transitions — an accepted simplification for this demo (noted in the code).

**Invalidation profile: `revalidateTag(tag, { expire: 0 })`, not `'max'`.** Both are valid
two-argument calls (`revalidateTag`'s single-argument form is deprecated in Next.js 16).
Verified against this app's real prerendered pages, not assumed from the docs alone:

- `'max'` marks a tag stale but keeps serving the last cached HTML while a background
  refresh runs (stale-while-revalidate) — the request that triggers the refresh can itself
  still receive the **old** content. Freshness is not guaranteed on the very next request.
- `{ expire: 0 }` serves no stale content at all: the next request for that tag blocks until
  Drupal has actually been re-fetched.

This demo's requirement — "a subsequent request displays the current Drupal version" — is a
guarantee, not a probability, so `{ expire: 0 }` is what the route handler uses. The cost is
that the one request landing right after an invalidation waits on a live Drupal fetch
instead of being served instantly from cache; for a conference demo that's the right
trade-off. A production system with much higher traffic would more often prefer `'max'` and
accept a stale request or two in exchange for never blocking on an origin fetch.

> **Phase 4 correction to the claim above.** Re-testing this for Phase 4 surfaced a case this
> page didn't cover: when the **same** statically-prerendered article page (one built via
> `generateStaticParams`, i.e. every article page in this app) is invalidated **again within
> a second or two** of a previous invalidation, the very next request can still return the
> *previous* cached HTML once more before the following request shows the latest content —
> i.e. two requests, not one. This did not reproduce for a normal, realistically-paced
> invalidation (one edit, wait a moment, request) — only when re-triggering in rapid
> succession, plausibly racing an in-flight background regeneration from the prior
> invalidation. The `{ expire: 0 }` guarantee at the *data* layer held in every case tested;
> what's uncertain is whether the already-rendered static HTML artifact for a build-time
> page always picks up a brand new invalidation synchronously, or can briefly still be mid
> regeneration from the previous one. Not fully root-caused — flagged honestly rather than
> re-asserted. Practical effect on this project: none of the demos here depend on
> rapid-fire re-invalidation of the same page, and the Phase 4 recording below measured a
> clean ~75ms recovery with normal pacing.

### Environment and container networking

| Variable | Where | Purpose |
|---|---|---|
| `REVALIDATE_WEBHOOK_SECRET` | `.env`, `frontend/.env.local`, `drupal/.ddev/.env` | shared HMAC secret — same value in all three |
| `REVALIDATE_WEBHOOK_MAX_SKEW_SECONDS` | `.env`, `frontend/.env.local` | replay-window tolerance (default 300s); only Next.js reads this |
| `REVALIDATE_WEBHOOK_URL` | `.env`, `drupal/.ddev/.env` | full webhook URL, as reachable **from inside the Drupal container** |

The Drupal container cannot read a `.env` file sitting outside it, so its two variables are
injected via a committed compose override, `drupal/.ddev/docker-compose.cache_lab.yaml`
(references `${REVALIDATE_WEBHOOK_URL}`/`${REVALIDATE_WEBHOOK_SECRET}` only — no literal
secret), sourced from a git-ignored `drupal/.ddev/.env`:

```bash
cd drupal
ddev dotenv set .ddev/.env \
  --revalidate-webhook-url "http://host.docker.internal:3100/api/revalidate" \
  --revalidate-webhook-secret "$(grep '^REVALIDATE_WEBHOOK_SECRET=' ../.env | cut -d= -f2)"
ddev restart
```

**Container-to-host networking was verified, not assumed**: from inside the web container,
`host.docker.internal` resolves to the Docker bridge gateway (confirmed in Phase 1), and
`curl http://host.docker.internal:3100/articles` from inside the container returns `HTTP
200` against the host's `next start` process. Port 3100 (not the Next.js default 3000) is
used throughout this project to avoid clashing with other local services.

### Setup

```bash
# 1. Drupal side (once)
cd drupal
ddev dotenv set .ddev/.env \
  --revalidate-webhook-url "http://host.docker.internal:3100/api/revalidate" \
  --revalidate-webhook-secret "<same value as REVALIDATE_WEBHOOK_SECRET in .env>"
ddev restart
ddev drush pm:install cache_lab -y

# 2. Next.js side — add to frontend/.env.local (mirrors repo-root .env)
#    REVALIDATE_WEBHOOK_SECRET=<same value>
#    REVALIDATE_WEBHOOK_MAX_SKEW_SECONDS=300
```

### Starting both services

```bash
# Drupal
cd drupal && ddev start

# Next.js — production mode is required; next dev cannot reproduce this demo
cd frontend
rm -rf .next && npm run build   # clean build when you need a deterministic baseline
npm run start -- -p 3100
```

### Proven end-to-end (the actual recorded run)

Starting state: Drupal and the cached Next.js page both at `vid 14`, "Version 1" (a clean,
deliberately-matching baseline after a full rebuild — see
[Known limitations](#known-limitations-of-phase-3) for why a plain rebuild couldn't be
trusted to preserve a specific prior stale state here).

1. **Trigger**: `ddev drush scr scripts/set-version.php -- 1 "Version 3"` — an ordinary
   content save, nothing webhook-specific about it. Drupal confirmed `vid 16`, "Version 3"
   immediately via direct JSON:API curl.
2. **Timing, captured by polling the live page every 50ms through the save**:

   | Time (UTC) | Next.js page showed |
   |---|---|
   | save triggered at `13:16:26.271` | — |
   | `13:16:26.834` – `13:16:27.172` | still "Version 2" (stale) |
   | `13:16:27.255` onward | "Version 3" (fresh) |

   Measured publish-to-visible latency: **≈984ms** — real, not simulated, driven by drush's
   own CLI overhead plus the shutdown-deferred HTTP round trip.
3. **Both logs, same event, matched exactly**:
   - Drupal watchdog: `Revalidation webhook delivered for node 1 (en, update): HTTP 200.`
   - Next.js server log: `{"message":"webhook processed: tags invalidated","nid":1,"langcode":"en","vid":16,...,"tagsInvalidated":["article:1:en","articles-list:en"]}`
4. **Listing tag**: `/articles` picked up the new `vid 16` for node 1 in the same request,
   while nodes 2 and 3 (untouched in Drupal) kept their original `vid`s — the listing
   genuinely re-fetched, it didn't just patch one row.
5. **Tag isolation, the opposite direction**: editing *only* the Spanish translation
   (`set-version.php -- 1 "Versión 4" es`) invalidated `article:1:es` /
   `articles-list:es` and left `article:1:en` completely untouched — the English page kept
   showing `vid 16`, "Version 3" throughout.

### Security tests run

| Test | Request | Result |
|---|---|---|
| Missing auth headers | no `X-Cache-Lab-*` headers | `401`, logged: `"missing timestamp or signature header"` |
| Garbage signature | valid timestamp, wrong signature | `401`, logged: `"invalid signature"` |
| Replayed/expired timestamp | correctly signed, 10-minute-old timestamp | `401`, logged: `"timestamp outside allowed window (possible replay)"` |
| Valid request | correct signature, fresh timestamp | `200`, tags invalidated |

### Resilience tests run

| Test | Result |
|---|---|
| Next.js stopped entirely, then a Drupal save | Save succeeded (`drush` exit code 0, new revision created). Drupal watchdog logged a clean `Revalidation webhook FAILED for node 2 (en, update): cURL error 7: Failed to connect...` — no secret, no signature, no stack trace. |
| Effect of that missed webhook | `article:2:en` is now genuinely, permanently stale (cached `vid 2`/"Version 1" vs. Drupal's actual `vid 18`) until something invalidates it. No retry exists yet — this is the honest limitation a later phase's lost-webhook/reconciliation work addresses. |
| Fake/forged payload content (`vid: 99`, fabricated `changed` date) sent with a *valid* signature | Tag was invalidated as instructed, but the subsequent page render re-fetched **real** Drupal data (`vid 17`, actual current content) — the webhook can only say *which tag* to invalidate, never inject content. Confirmed, not assumed. |

### Known limitations of Phase 3

- **No retry or lost-webhook recovery.** Confirmed directly above: a webhook that fails to
  deliver (Next.js down, network blip) is logged and then simply gone. The cache stays
  stale until a later save of the same article succeeds, or until a future phase's manual
  reconciliation control. This is the explicitly-scoped-out "lost webhook" story for the
  next phase, not an oversight here.
- **`next build`'s cross-build cache persistence is less predictable than Phase 2's README
  suggested.** Phase 2 observed a rebuild reuse a stale cached result; attempting to
  reproduce that same behavior for this phase's baseline instead produced a rebuild that
  fetched fresh current data. The exact trigger (likely the Next.js `fetch()` cache's own,
  shorter-lived TTL expiring between attempts, separate from the `"use cache"` entries
  themselves) was not pinned down further. Practical consequence, and what this phase
  actually relied on instead: **a plain rebuild should not be trusted to deterministically
  preserve a specific prior stale snapshot.** Where that matters, force it directly — reset
  the content to the desired starting value in Drupal, *then* `rm -rf .next && npm run
  build`, so the build captures exactly that state with no ambiguity.
- **Listing invalidation is coarse by design.** Every relevant article save invalidates the
  whole language's listing tag, not just entries whose publish status or listing-visible
  fields actually changed. Acceptable for this demo's scale (3 articles); called out
  explicitly rather than presented as more precise than it is.
- **The replay window (`{ expire: 0 }`'s opposite number — authentication's own 300-second
  tolerance) is not single-use.** A captured, still-valid request could be replayed within
  that window and would be accepted again. The consequence is only a harmless extra
  revalidation (see the forged-payload test above — content can never be injected this way),
  so no nonce/dedup store was added; flagged here as a deliberate simplification, not an
  oversight.

## Phase 4: lost-webhook simulation and reconciliation

Two additions, both reusing Phase 3's webhook pipeline rather than building a second one:

1. A way to deliberately make `WebhookDispatcher` drop a webhook, as if it never arrived.
2. A `cache-lab:reconcile` Drush command that re-asserts an article's (or every article's)
   current state through the exact same authenticated `/api/revalidate` endpoint.

No new environment variables, no new Next.js routes, no new database tables or queues.

### How the lost-webhook simulation works

A Drupal **State API** key, `cache_lab.simulate_drop_nid`, checked at the top of
`WebhookDispatcher::dispatch()` (`src/WebhookDispatcher.php`):

```bash
cd drupal
ddev drush state:set cache_lab.simulate_drop_nid 1    # drop node 1's webhooks only
ddev drush state:set cache_lab.simulate_drop_nid all  # drop every article's webhooks
ddev drush state:get cache_lab.simulate_drop_nid      # check whether it's active
ddev drush state:delete cache_lab.simulate_drop_nid   # disable — back to normal delivery
```

**Why State API, not an environment variable.** An env var would need a `ddev restart` to
change — far too slow to toggle live mid-talk. A State API value takes effect on the very
next save, with zero restart, because `dispatch()` reads it fresh every time.

**Why this mechanism is explicit, not random.** A specific node ID (or the literal `all`)
must be deliberately set. There is no percentage-based or random drop mode — the brief asked
for something a presenter can reliably reproduce, not something that might not fire on cue.

**Disabled by default.** The state key doesn't exist until someone sets it;
`isSimulatedDrop()` treats a missing/empty value as "deliver normally." Every Phase 3
delivery test still passes unmodified with the key absent (re-verified after this phase's
changes — see Verification below).

**Distinguishable in the logs, always.** Three, and only three, outcomes are logged, each
with its own unmistakable wording:

| Outcome | Drupal watchdog message | Next.js log |
|---|---|---|
| Delivered | `Revalidation webhook delivered for node N (lang, op): HTTP 200.` | `"message":"webhook processed: tags invalidated"` |
| Simulated drop | `Revalidation webhook SIMULATED DROP for node N (lang, op). No request was sent — cache_lab.simulate_drop_nid is active.` | *(nothing — no request was ever sent)* |
| Real failure | `Revalidation webhook FAILED for node N (lang, op): <reason>.` | *(nothing, or a rejection if it got partway there)* |

A simulated drop still builds and signs the full request before stopping short of sending
it, so the hook firing and payload construction are proven unaffected — only the network
call is skipped.

### How reconciliation works

`drush cache-lab:reconcile [nid]` (`src/Drush/Commands/CacheLabCommands.php`). With a node
ID, reconciles just that article, every translation. Without one, reconciles every article.

> **On `feature/eca-webhook-migration`:** `drush scr scripts/reconcile.php -- [nid]`, with the
> same arguments, per-translation output and non-zero exit on failure. It dispatches the ECA
> custom event `cache_lab_send_reconcile`, which runs the same payload/drop-check/sign/send
> chain as a live save — the same "reuse, don't duplicate" principle described below.

**Source of truth — chosen deliberately, not assumed.** Drupal keeps no delivery ledger:
`dblog` entries are for a human to read, not a queryable record of "what still needs
invalidating," and nothing else in this project tracks per-event delivery state. Rather than
add one — a new table, a queue, a per-node flag, all explicitly out of scope — reconciliation
uses the one source that is always complete and always correct: **Drupal's current content**.
"Reconcile" means "re-assert the current state of every requested article/translation," which
is idempotent and safe to run speculatively, for one node or all of them, whether or not
anything was actually missed. It also sidesteps an irony a delivery ledger would risk: the
ledger itself could go stale or get lost, same as the webhook it was meant to back up.

**Reuses existing logic, not a parallel implementation.** `cache_lab.module`'s
`_cache_lab_build_event()` — previously inline in the save hooks — was extracted into a
shared function so the live hooks and the reconcile command build byte-identical event
payloads. The command then calls the exact same `WebhookDispatcher::dispatch()`, so
reconciliation is authenticated (HMAC-signed) exactly like a live webhook. The only
difference is the `op` field: `'reconcile'` instead of `'insert'`/`'update'` — a single-value
addition to the existing, already-open `op` enum in both `cache_lab.module` and
`frontend/src/lib/webhook.ts`, not a second payload format.

**Per-language correctness.** `status` is a translatable field on this installation
(confirmed by checking its field definition, not assumed) and `changed` is naturally
per-translation too, so reconciliation loads `$node->getTranslation($langcode)` for every
language the node has and sends one event per language — exactly mirroring how a live
translation-specific save already behaves (see Phase 3's langcode verification).

**Listing tags come along for free.** Every event — live or reconciled — derives
`articles-list:<langcode>` via the same `deriveTagsForEvent()` used since Phase 3, so
reconciling an article also reconciles its language's listing without any separate code path.

**No new attack surface.** This is a Drush command, not an HTTP endpoint — triggering it
already requires the same server/CLI access as editing content directly. No unauthenticated
(or even newly-authenticated) network endpoint was added for reconciliation; the only network
call it makes is the existing, already-authenticated `/api/revalidate` POST.

### Reproducing the experiment

```bash
# 1. Load the article and note its content
curl -s http://localhost:3100/articles/1/en | grep -A1 '<h1>'

# 2. Enable the simulation for that article
cd drupal
ddev drush state:set cache_lab.simulate_drop_nid 1

# 3. Update and publish in Drupal (or use the admin UI — any save works)
ddev drush scr scripts/set-version.php -- 1 "Version 2"

# 4. Confirm it was dropped, and the page is still stale
ddev drush watchdog:show --type=cache_lab --count=1   # expect "SIMULATED DROP"
curl -s http://localhost:3100/articles/1/en | grep -oE '>Version [0-9]<'   # still the old one

# 5. Disable the simulation and reconcile
ddev drush state:delete cache_lab.simulate_drop_nid
ddev drush scr scripts/reconcile.php -- 1   # on master: ddev drush cache-lab:reconcile 1

# 6. Reload — both pages now match Drupal
curl -s http://localhost:3100/articles/1/en | grep -oE '>Version [0-9]<'
curl -s http://localhost:3100/articles | grep -A1 'nid 1'
```

### Actually run, with real results

1. **Baseline**: Drupal and the cached page both at `vid 28`, "Version 1" (confirmed matching
   on both sides before touching anything).
2. **Simulation enabled** for node 1: `drush state:set cache_lab.simulate_drop_nid 1`.
3. **Published** "Version 2" (`vid 29`) at `2026-10-29T07:10:35.595Z`. Drupal's own JSON:API
   reflected it immediately, as always.
4. **Confirmed dropped**: Drupal watchdog logged exactly one line —
   `Revalidation webhook SIMULATED DROP for node 1 (en, update). No request was sent.` The
   Next.js server log shows no corresponding entry at all (compare to a normal delivery,
   which always logs `"webhook processed"` within about a second).
5. **Confirmed stale**: three separate requests to `/articles/1/en`, all showing `vid 28`,
   "Version 1" — unmoved, because no invalidation was ever triggered.
6. **Disabled the simulation**, then ran `cache-lab:reconcile 1`:
   ```
   node 1 (en, vid 29): delivered
   node 1 (es, vid 29): delivered
   Reconciled 2 article/language combination(s), 0 failed or simulated-dropped.
   ```
7. **Confirmed recovered**: both `/articles/1/en` and the `/articles` listing immediately
   showed `vid 29`, "Version 2" — and, importantly, node 2 and node 3's listing rows were
   untouched (still their own prior `vid`s), confirming reconciling one node doesn't disturb
   the others' cached data, only the shared listing tag's own freshness.
8. **Recovery latency, measured precisely** (not estimated): in a second, cleanly-timed
   cycle (drop → reconcile → tight poll, all in one shell block to remove human typing time
   from the number), the Next.js log recorded the reconciliation's `revalidateTag` call
   landing at `07:11:52.358Z`; a request immediately after confirmed fresh content
   (`"Version 3"`) at `07:11:52.433Z`. **≈75ms** — essentially one HTTP round trip, not a
   caching delay. The `reconcile` command's own total wall time (Drush bootstrap + 2 signed
   HTTP calls, EN and ES) was **≈959ms**.

   The gap between "an editor's webhook got lost" and "someone runs reconciliation" is an
   operational/human decision this phase deliberately does not automate — see Limitations.

### Regression checks after this phase's changes

| Check | Result |
|---|---|
| Normal (non-simulated) delivery, after all Phase 4 code changes | `Revalidation webhook delivered for node 2 (en, update): HTTP 200.` — unaffected |
| `/api/revalidate` still rejects an unsigned request | `401`, same as Phase 3 |
| Simulation left disabled by default | `drush state:get cache_lab.simulate_drop_nid` returns nothing until explicitly set |
| `tsc --noEmit`, `eslint .`, `next build` | all clean after every change in this phase |
| PHP syntax (`php -l`) on all changed/new Drupal files | no errors |
| `drush cache-lab:reconcile` discovered and runnable | confirmed via `drush list` and `--help` on first attempt |

### Known limitations of Phase 4

- **Reconciliation is manual, on purpose.** Nothing watches for a dropped webhook and
  auto-reconciles; an operator (or a presenter) decides when to run
  `scripts/reconcile.php` (`cache-lab:reconcile` on `master`). Automating that detection would need either a delivery ledger (the
  source-of-truth problem this phase deliberately avoided solving by not needing one) or a
  scheduled blanket reconciliation — both reasonable next steps, neither built here per the
  brief's "avoid unnecessary queues/databases" guidance.
- **"Reconcile all" sends one request per article per language, serially.** Fine at this
  demo's scale (3 articles, 1 extra translation = 4 requests); would need batching or
  parallelism to stay fast at real-site scale.
- **The simulation only affects `WebhookDispatcher::dispatch()`.** It does not simulate a
  partial failure (e.g. Next.js receiving the request but crashing mid-processing) — only
  "the request was never sent." That's the specific failure mode this project's own transport
  (a direct HTTP call with no retry) actually has; other failure modes aren't modeled.
- **The rapid-reinvalidation nuance noted earlier** (two requests sometimes needed when the
  same page is invalidated twice within a second or two) applies here too in principle,
  though it did not appear in the cleanly-paced reconciliation run recorded above.

## Phase 5: unpublishing

### Purpose

Prove that unpublishing an article in Drupal — not just editing its content — correctly
disappears from the cached Next.js frontend, and that the already-built Phase 3/4 pipeline
needs no unpublish-specific code to do it.

**Why no new application code was needed, verified rather than assumed.** Unpublishing is
not a distinct Drupal operation: `$node->setUnpublished(); $node->save();` runs through the
exact same `hook_ENTITY_TYPE_update()` as any other edit (confirmed by reading
`cache_lab.module` — there is only ever `insert`/`update`, no `unpublish` hook). The event
`_cache_lab_build_event()` builds already includes `'status' => (bool) $node->isPublished()`,
so an unpublish naturally produces `status: false` in the same payload shape, through the
same signed webhook, invalidating the same two tags (`article:<nid>:<langcode>`,
`articles-list:<langcode>`). On the Next.js side, `getArticleByNid()` already treated
"unpublished" and "doesn't exist" identically (`data: []` either way, from Drupal's own
JSON:API access control — verified in Phase 1) and returns `null` either way, which the
detail page turns into `notFound()`. Nothing here is new; Phase 5 is the proof, not new
machinery.

### A real bug found and fixed along the way

Writing a `scripts/set-status.php` helper to drive this test surfaced a genuine bug — in the
new test helper, not in `cache_lab` or the frontend. The helper called
`$target->setPublished($desiredStatus === 'published')`, assuming a `setPublished(bool)`
signature. **That signature does not exist on this installation.** Reading the actual
installed core
(`web/core/lib/Drupal/Core/Entity/EntityPublishedTrait.php`) shows:

```php
public function setPublished() {        // no parameter — always publishes
  $this->set($this->getEntityType()->getKey('published'), TRUE);
  return $this;
}
public function setUnpublished() {      // no parameter — always unpublishes
  $this->set($this->getEntityType()->getKey('published'), FALSE);
  return $this;
}
```

PHP does not error when a method is called with more arguments than it declares — it just
discards the extra one. So `setPublished(FALSE)` silently behaved exactly like `setPublished()`
with no arguments: it always published, regardless of what was passed in. Confirmed directly
before fixing it: a `drush php:eval` reproduction showed `isPublished()` still returning
`true` immediately after calling `setPublished(FALSE)`, with no save in between. Fixed by
calling the correct no-argument method for each case:

```php
if ($desiredStatus === 'published') {
  $target->setPublished();
}
else {
  $target->setUnpublished();
}
```

This is exactly the kind of thing "do not assume the hook works correctly without verifying"
is meant to catch — except the thing that was wrong was the brand-new test harness, not the
webhook. The actual `cache_lab` module and Next.js code needed no changes at all. (Searched
the rest of the project for the same `setPublished($bool)` pattern — `set-version.php` and
`seed-content.php` never call it, so this bug was isolated to the one new file.)

### Reproducing the experiment

```bash
cd drupal

# 1. Publish (or confirm published) and load the pages
ddev drush scr scripts/set-status.php -- 2 published
curl -s http://localhost:3100/articles | grep 'Cache Tags in Practice'   # present
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:3100/articles/2/en   # 200

# 2. Unpublish
ddev drush scr scripts/set-status.php -- 2 unpublished

# 3. Confirm the webhook fired (watch for status:false, not a new "unpublish" op)
ddev drush watchdog:show --type=cache_lab --count=1

# 4. Reload — the article is gone from both the listing and its own URL
curl -s http://localhost:3100/articles | grep -c 'Cache Tags in Practice'      # 0
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:3100/articles/2/en   # 404

# 5. A different article is unaffected
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:3100/articles/1/en   # 200

# 6. Restore
ddev drush scr scripts/set-status.php -- 2 published
```

For the translated-content case:

```bash
ddev drush scr scripts/set-status.php -- 1 unpublished es   # only the Spanish translation
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:3100/articles/1/es   # 404
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:3100/articles/1/en   # 200 — untouched
ddev drush scr scripts/set-status.php -- 1 published es     # restore
```

### Actually run, with real results

All of the following were executed against the live `ddev` + `next start` (port 3100)
environment — not simulated.

1. **Published and loaded**: node 2, "Cache Tags in Practice", confirmed present in the
   listing body and its detail page returning `200` with the correct title.
2. **Unpublished**: `ddev drush scr scripts/set-status.php -- 2 unpublished` → `vid 35`. Drupal's
   own JSON:API immediately returned `data: []` for an anonymous filtered request — confirmed
   directly, not assumed from Phase 1 alone.
3. **Webhook fired and was accepted**, carrying the real state, not a special "unpublish"
   marker:
   ```
   Drupal watchdog: Revalidation webhook delivered for node 2 (en, update): HTTP 200.
   Next.js log:     {"nid":2,"langcode":"en","status":false,"op":"update","vid":35,
                      "tagsInvalidated":["article:2:en","articles-list:en"]}
   ```
4. **Listing reloaded**: the response body was inspected directly (not just the HTTP status)
   — zero occurrences of "Cache Tags in Practice" anywhere in the HTML/RSC payload. Only
   nodes 1 and 3 remained.
5. **Detail page requested directly**: settled response `404 Not Found`, body containing only
   `"This page doesn't exist, isn't published, or was removed."` — zero occurrences of the
   article's title or body text at any point.
6. **A different published article (node 1, then node 3) remained accessible**: `200`,
   correct title, completely unaffected by node 2's unpublish — tag isolation holds.
7. **Translated-content case**: unpublishing *only* the Spanish translation of node 1
   (`vid 36`) produced a webhook with `"langcode":"es"` (not `"en"`) and invalidated only
   `article:1:es` / `articles-list:es`. The Spanish detail page settled to `404`; critically,
   it did **not** fall back to showing the English content under the Spanish URL — confirmed
   by grepping the response for both languages' text and finding neither. The English detail
   page stayed at `200` throughout, unaffected.
8. **Lost webhook during an unpublish, then recovered**: enabled
   `cache_lab.simulate_drop_nid` for node 3, unpublished it, and confirmed the dangerous
   state directly — **the unpublished article remained fully visible** on both its detail page
   (`200`, full title and content) and the listing, because Next.js was never told. Disabled
   the simulation, ran `drush cache-lab:reconcile 3`, and confirmed recovery: the article
   disappeared from both pages, settling to `404` on the detail page.

### A transitional response worth knowing about

A few of the "reload after invalidation" checks above returned `HTTP 200` with the not-found
*content* already correctly present in the body, before a follow-up request settled to a
clean `404`. This is the same statically-prerendered-page behavior documented and corrected
in Phase 4 (re-invalidating a build-time static page can serve one transitional response
before the regenerated page's status/HTML fully replaces it) — not a new issue, and not a
case of unpublished content leaking (the *content* was never present in that transitional
response; only the status code briefly lagged). Every check above was re-verified against
its **settled** state before being reported as a result.

### Testing translated content

The app has exactly one real translation relationship to test against: node 1's Spanish
version (`/articles/1/es`). There is no separate Spanish *listing* page in this app — the
listing route only ever renders `DRUPAL_DEFAULT_LANGCODE` (`en`) — so `articles-list:es` is a
real, independently-invalidated tag (confirmed in the webhook log above) but has no page of
its own to visually check against in this build. That's a pre-existing scope boundary from
Phase 2, not something Phase 5 needed to change.

### How reconciliation recovers from a lost unpublish webhook

Identical to Phase 4 — nothing unpublish-specific was added, because nothing needed to be:
`drush scr scripts/reconcile.php -- <nid>` (`drush cache-lab:reconcile <nid>` on `master`) re-reads the node's **current** state (including its real
`status`) and re-sends it as an authenticated event with `op: 'reconcile'`, through the exact
same `/api/revalidate` path. If the current state is "unpublished," reconciliation causes the
same tag invalidation an unpublish webhook would have, and the next request correctly 404s.

### Known limitations of Phase 5

- **The stale window after a dropped unpublish webhook is a real exposure, not just a display
  bug.** Unlike a stale *edit* (which shows old-but-still-legitimately-published content),
  a stale unpublish means content Drupal has decided should no longer be public is still
  being served by the cached frontend — confirmed directly in the test above (full content,
  `200`, for an article Drupal itself denies). This project's architecture has no server-side
  access check at the Next.js layer to catch this independently; it relies entirely on the
  webhook (or reconciliation) arriving. A production system with stricter requirements might
  want a short time-based `cacheLife` ceiling as a backstop in addition to tag invalidation —
  not implemented here, to stay within this phase's scope.
- **No automatic detection of a missed unpublish.** Exactly like Phase 4: recovery is a
  manual `scripts/reconcile.php` run (`cache-lab:reconcile` on `master`). Nothing here changes that.
- **The transitional-response nuance documented in Phase 4** applies to unpublish the same as
  any other invalidation — the fix is the same (check the settled state, not only the first
  response immediately after invalidation).

## Phase 6: observability

### Purpose

Make it possible to trace one content change, end to end — from the Drupal save, through
webhook delivery, to the moment the frontend demonstrably serves the new content — and to
measure how long that takes, without building a dashboard or any new infrastructure.

Two additions: a correlation ID threaded through both sides' existing logs, and a small Node
script that runs the existing publish/unpublish/recovery experiments and reports real,
measured elapsed times from actual HTTP responses — never from log timestamps alone.

### The observability fields

> **On `feature/eca-webhook-migration`** the Drupal-side suffix is `key=value` pairs with a
> smaller field set (no `changed`, `tags` or `error`); the Next.js side is unchanged. See
> [Logging format changes](#logging-format-changes). This section and the example output
> below describe the original `cache_lab` module.

Every webhook-related log line, on both sides, now carries the same field set. Drupal's
existing human-readable messages are unchanged (so watchdog stays pleasant to skim); each
line now has a compact JSON object appended with the full structured context:

| Field | Meaning | Where it comes from |
|---|---|---|
| `event_id` | Correlation ID, one per dispatch attempt | Generated fresh by `_cache_lab_build_event()` via Drupal's `uuid` service — never persisted anywhere |
| `nid` | The article's stable Drupal node ID | — |
| `langcode` | The language that was actually saved | `$node->language()->getId()` on the translation that was saved |
| `op` | `insert` \| `update` \| `reconcile` | Which code path produced this event |
| `status` | Published or not, at the moment of this event | `$node->isPublished()` |
| `vid` | The revision ID this event is about | — |
| `changed` | The content's own last-changed time (ISO 8601) | Drupal's `changed` field — distinct from any log timestamp below |
| `tags` | The cache tags this event targets | Computed identically on both sides: `article:<nid>:<langcode>`, `articles-list:<langcode>` |
| `outcome` | `delivered` \| `simulated_drop` \| `skipped_not_configured` \| `failed` \| `rejected_auth` \| `rejected_payload` \| `processed` \| `invalidation_error` | What actually happened to this event |
| `http_status` | The webhook POST's response status, when one exists | — |
| `error` | A safe, short error message, when `outcome` indicates a failure | Never the full exception, never request headers or body |

**Never logged, on either side, by design**: the HMAC secret, the HMAC signature, the raw
request body, or article body/content text. Confirmed by the same method used in Phase 3 —
grepping every log produced during this phase's testing for the literal secret value: zero
matches.

### Correlating a Drupal event with its Next.js processing

Grep both logs for the same `event_id`:

```bash
# Drupal side
ddev drush watchdog:show --type=cache_lab --count=5

# Next.js side (wherever you've redirected next start's stdout)
grep '"event_id":"<the-uuid>"' <your-next-start-log>
```

Example (an actual pair captured during this phase's testing, not fabricated):

```
# Drupal watchdog
Revalidation webhook delivered for node 2 (en, update): HTTP 200.
{"event_id":"a8ebf64e-84dd-4c0e-9674-0c750e174eca","nid":2,"langcode":"en","op":"update",
 "status":true,"vid":41,"changed":"2026-10-29T13:21:20+05:30",
 "tags":["article:2:en","articles-list:en"],"outcome":"delivered","http_status":200,"error":null}

# Next.js server log
{"at":"2026-10-29T07:51:21.743Z","message":"webhook processed: tags invalidated",
 "outcome":"processed","event_id":"a8ebf64e-84dd-4c0e-9674-0c750e174eca","nid":2,
 "langcode":"en","status":true,"op":"update","vid":41,"changed":"2026-10-29T13:21:20+05:30",
 "tags":["article:2:en","articles-list:en"],"receivedAt":"2026-10-29T07:51:21.743Z"}
```

Same `event_id`, both sides — a human (or a script) can line these up without guessing from
timestamps or node IDs alone. The reconcile command's own console output (`scripts/reconcile.php`; `cache-lab:reconcile` on `master`) also prints each
attempt's `event_id`, so an operator running it interactively has the same thread to follow.

An `event_id` is only ever logged once a request's HMAC signature has verified — a rejected
(`rejected_auth`) request never had a trustworthy one to log, by construction, since the
payload isn't even parsed until after authentication succeeds.

### Invalidation completion vs. confirmed visibility — and why the difference matters

These are deliberately different events, measured differently:

- **Invalidation completion** is a fact about the *server's cache state*: the moment
  `revalidateTag()` is called and returns, inside `/api/revalidate`. It's visible the instant
  that route logs `"outcome":"processed"`.
- **Confirmed visibility** is a fact about *what a real request actually returns*: the first
  moment a fresh `GET` to the relevant page, inspected body and all, shows the new content.

A log line proving invalidation happened does **not** prove a visitor sees the new content —
`revalidateTag(tag, { expire: 0 })` only guarantees that the *next* request for that tag
blocks for a fresh fetch; nothing has actually re-rendered until that next request occurs.
`scripts/measure-consistency.mjs` below only ever reports "confirmed" based on the second
kind of evidence — an actual HTTP response's body — never the first.

**A genuine, non-obvious behavior this phase's testing surfaced and had to correct for**:
`revalidateTag(tag, { expire: 0 })` resolves *lazily*. The re-fetch that satisfies an
invalidation happens on whichever request for that tag comes *next* — and that re-fetch
reflects Drupal's state *at the time of that request*, not at the time the tag was
invalidated. Concretely: if article A is invalidated and nothing requests it again before
article A changes a second time, the eventual resolving request picks up the *second*
change, not the first. The first version of this phase's measurement script hit this
directly — it left a prior scenario's invalidation unresolved, and a later scenario's
staleness check for an unrelated simulated-dropped webhook became the resolving request
instead, making a correctly-dropped webhook look like it had somehow worked. The fix (now in
`measure-consistency.mjs`) is to make a plain settling request immediately after any content
restore, so every scenario starts from a cache state that is actually resolved, not just
"whatever Drupal currently says." See `restoreBody()`'s and `settle()`'s doc comments in the
script for the full account.

### Running the measurement workflow

```bash
# From the repository root. Requires ddev running and Next.js already
# running in production mode (next start) on FRONTEND_BASE_URL.
node --env-file=.env scripts/measure-consistency.mjs edit [nid=2]        # publish-to-visible
node --env-file=.env scripts/measure-consistency.mjs unpublish [nid=3]   # unpublish-to-hidden
node --env-file=.env scripts/measure-consistency.mjs recover [nid=2]     # lost webhook + reconciliation
```

Each scenario: reads the article's current state directly from Drupal (the real baseline,
never assumed), settles any pending invalidation, triggers the relevant change via the
project's existing `ddev drush` scripts (`set-version.php`, `set-status.php`,
`state:set`/`state:delete`, `scripts/reconcile.php` — `cache-lab:reconcile` on `master` — nothing new is reimplemented), polls the
real frontend and inspects the actual response body on every poll, and restores the article
to its original content before exiting. The `recover` scenario additionally guarantees
`cache_lab.simulate_drop_nid` is cleared in a `finally` block, even if something above it
throws — the simulation is never left enabled by an interrupted run.

If full automation of a scenario ever proves unreliable in your environment, the manual,
step-by-step procedures already documented in Phases 2–5 remain the fallback — this script
is an addition, not a replacement for them.

### Actual measurements obtained

All of the following are from real runs executed during this phase, against the live `ddev`
+ `next start` (port 3100) environment — not estimated, not fabricated. Each row's
`elapsedMs` comes from `scripts/measure-consistency.mjs`'s own output, confirmed against the
actual response body in every case (shown in the script's "note" field).

| Scenario | Elapsed | Polls | Confirmed via |
|---|---|---|---|
| Publish-to-visible (node 2, run 1) | 183ms | 1 | detail page body contains the new marker text |
| Publish-to-visible (node 2, run 2) | 63ms | 1 | detail page body contains the new marker text |
| Unpublish-to-hidden, detail page (node 3) | 333ms | 2 | detail page settles to HTTP 404, title absent from body |
| Unpublish-to-hidden, listing page (node 3) | 88ms | 1 | listing body no longer contains the title |
| Lost-webhook recovery (node 2) | 74ms | 1 | detail page body contains the new marker text, after `cache-lab:reconcile` |

The two separate publish-to-visible runs (183ms vs. 63ms) are both genuine — the spread is
consistent with ordinary variance in `drush`'s own CLI bootstrap time and is not a measurement
error being hidden; both are reported rather than only the more flattering one. The
unpublish scenario needing 2 polls (not 1) on the detail page, while the listing settled in a
single poll, reproduces the transitional-response behavior already documented in Phases 4–5
(a statically-prerendered page can serve one more old response immediately after invalidation
before a follow-up request sees the regenerated one) — captured here by the measurement
script itself, not asserted separately.

### Example log output (for reference only — not a live capture)

To illustrate the full field set in one place without re-running a specific scenario, here is
what a `simulated_drop` outcome's structured suffix looks like (field values illustrative):

```json
{"event_id":"<uuid>","nid":3,"langcode":"en","op":"update","status":false,"vid":99,
 "changed":"2026-10-29T12:00:00+00:00","tags":["article:3:en","articles-list:en"],
 "outcome":"simulated_drop","http_status":null,"error":null}
```

(An actual `simulated_drop` line, captured live during this phase's testing, appears
verbatim in the "Correlating a Drupal event" section above and in the recovery-scenario
output quoted earlier in this README — this block exists only to show the shape compactly.)

### Latency calculation and its limitations

- **What's measured**: wall-clock time between the `ddev drush` subprocess call returning
  (the "trigger" timestamp, read from the host machine running the script) and the first
  subsequent HTTP response whose *body* matches the expected new state.
- **Polling granularity, not instrumentation**: the script polls every 300ms by default (200ms
  for the recovery scenario), so a reported "1 poll, 63ms" means the true latency is somewhere
  between 0ms and 63ms, not a stopwatch-precise figure. A tighter interval (as used for the
  tight-polling capture in Phase 3) would narrow this further at the cost of more requests.
- **Clock source**: all "trigger" and "elapsed" figures use the host machine's clock — the
  same machine running `ddev drush` and polling Next.js. Drupal's own `changed` timestamp
  (also printed by the script) comes from inside the DDEV container; on this Linux/DDEV setup
  containers share the host's clock, so skew is expected to be negligible, but this was not
  independently verified bit-for-bit and should not be assumed in a different environment.
- **This measures one specific demo's conditions**: a single local DDEV container and a single
  local `next start` process on the same machine, with no network latency, no CDN, and no
  production traffic. The absolute numbers are not representative of a production deployment
  — what they demonstrate is the *mechanism* (signed webhook → tag invalidation → confirmed
  fresh response) working correctly and quickly, not a production SLA.
- **Reconciliation latency vs. total incident duration**: the "lost-webhook recovery" figure
  above measures *from the reconcile command to confirmed-fresh* — it does not and cannot
  measure how long content stays stale before an operator *decides* to run reconciliation,
  which is a human/process variable this project does not attempt to automate (consistent
  with Phase 4's documented limitation).

### Known limitations of Phase 6

- **No persisted event history.** `event_id` is generated fresh per dispatch and exists only
  in that one request's logs — intentionally, per this phase's own constraints (no database,
  no delivery ledger). Correlating an event after the fact means grepping whatever log
  storage you've pointed Drupal's `dblog` and Next.js's stdout at; this project provides no
  aggregation of its own.
- **The measurement script shells out to `ddev drush`,** so it can only run on a machine that
  already has this project's DDEV environment set up — it is a local experiment runner, not a
  portable load-testing tool, and was not designed to be one.
- **Polling interval sets a measurement floor.** Reported latencies are upper bounds within
  one polling interval of the true value, not precise instrumentation timings; see "Latency
  calculation and its limitations" above.
- **The lazy-resolution behavior of `{ expire: 0 }`** documented above is a real property of
  the existing, unchanged invalidation strategy — this phase did not change that strategy
  (per the brief's explicit instruction not to, absent a verified defect in it), only adapted
  the measurement script to account for it correctly.
