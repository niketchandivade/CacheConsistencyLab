#!/usr/bin/env node
/**
 * Phase 6 consistency experiment runner.
 *
 * Automates the three experiments this project demonstrates — publish-to-
 * visible, unpublish-to-hidden, and lost-webhook recovery — using only
 * interfaces that already exist: the same `ddev drush ...` commands a human
 * would type (shelled out to, not reimplemented), and plain HTTP polling of
 * the real running Next.js server. No log timestamp is ever treated as
 * proof by itself — every "confirmed" result comes from inspecting the
 * actual response body of a real request, exactly as README.md's manual
 * procedures already insist on.
 *
 * Usage (from the repository root):
 *   node --env-file=.env scripts/measure-consistency.mjs edit [nid=2]
 *   node --env-file=.env scripts/measure-consistency.mjs unpublish [nid=3]
 *   node --env-file=.env scripts/measure-consistency.mjs recover [nid=2]
 *
 * Requires: `ddev` running with Drupal installed (drupal/), and the Next.js
 * app already running in PRODUCTION mode (`next start`, not `next dev`) on
 * FRONTEND_BASE_URL — the stale/recovery behavior this measures does not
 * reproduce under `next dev` (see README). This script does not start or
 * stop either service.
 *
 * Every scenario restores the article(s) it touches to their original
 * content afterward, and the "recover" scenario always clears the
 * lost-webhook simulation flag, even if the scenario itself fails midway —
 * see the `finally` block in runRecover(). If an automatic restore itself
 * fails, the exact manual command to run is printed; this script never
 * silently leaves content changed or the simulation enabled.
 *
 * CLOCK NOTE: "trigger" timestamps below are read from this script's own
 * process (the host machine's clock), at the moment the `ddev drush`
 * subprocess call returns — not from inside the Drupal container, and not
 * from Drupal's own `changed` field (which is printed separately for
 * comparison). DDEV's containers normally share the host's clock on Linux,
 * so skew is expected to be negligible here, but this was not independently
 * verified bit-for-bit — treat elapsed times below as accurate to roughly
 * the polling interval, not to the millisecond.
 */

import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const DRUPAL_DIR = path.join(REPO_ROOT, "drupal");

const DRUPAL_BASE = process.env.DRUPAL_BASE_URL;
const FRONTEND_BASE = process.env.FRONTEND_BASE_URL || "http://localhost:3100";

if (!DRUPAL_BASE) {
  console.error(
    "DRUPAL_BASE_URL is not set. Run with: node --env-file=.env scripts/measure-consistency.mjs <scenario>",
  );
  process.exit(1);
}

const SCENARIOS = ["edit", "unpublish", "recover"];
const DEFAULT_NIDS = { edit: 2, unpublish: 3, recover: 2 };

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Runs `ddev drush <args>` from drupal/, returning trimmed stdout. Throws on a non-zero exit. */
function drush(args) {
  return execFileSync("ddev", ["drush", ...args], {
    cwd: DRUPAL_DIR,
    encoding: "utf8",
  }).trim();
}

/** Fetches one article's current attributes directly from Drupal's JSON:API — the real source of truth, never assumed. */
async function getDrupalArticle(nid, langcode = "en") {
  const prefix = langcode === "en" ? "" : `/${langcode}`;
  const params = new URLSearchParams({
    "filter[drupal_internal__nid]": String(nid),
    "fields[node--article]": "title,body,status,drupal_internal__vid,langcode",
  });
  const url = `${DRUPAL_BASE}${prefix}/jsonapi/node/article?${params}`;
  const res = await fetch(url, { headers: { Accept: "application/vnd.api+json" } });
  if (!res.ok) {
    throw new Error(`Drupal JSON:API returned HTTP ${res.status} for ${url}`);
  }
  const doc = await res.json();
  return doc.data[0]?.attributes ?? null;
}

/**
 * Polls `url` every `intervalMs` until `predicate(status, bodyText)` is
 * true or `timeoutMs` elapses. Always re-reads the actual response body —
 * never assumes a status code alone proves anything.
 */
async function pollUntil(url, predicate, { intervalMs = 300, timeoutMs = 20000 } = {}) {
  const start = Date.now();
  let attempts = 0;
  for (;;) {
    attempts++;
    const res = await fetch(url, { cache: "no-store" });
    const bodyText = await res.text();
    const observedAtMs = Date.now();
    if (predicate(res.status, bodyText)) {
      return {
        ok: true,
        attempts,
        elapsedMs: observedAtMs - start,
        observedAtIso: new Date(observedAtMs).toISOString(),
        status: res.status,
      };
    }
    if (observedAtMs - start >= timeoutMs) {
      return { ok: false, attempts, elapsedMs: observedAtMs - start, lastStatus: res.status };
    }
    await sleep(intervalMs);
  }
}

function printResult(title, result) {
  console.log(`\n--- ${title} ---`);
  if (result.ok) {
    console.log(`CONFIRMED: ${result.elapsedMs}ms elapsed, ${result.attempts} poll(s). ${result.note ?? ""}`);
  } else {
    console.log(
      `NOT CONFIRMED within the timeout (${result.elapsedMs}ms, ${result.attempts} poll(s), last HTTP ${result.lastStatus}). ${result.note ?? ""}`,
    );
  }
}

/**
 * Makes one GET request purely to resolve any invalidation left pending by
 * something outside this run (an earlier manual test, an interrupted prior
 * run, and so on), so "baseline" genuinely means a settled starting cache
 * state — not just "whatever Drupal currently says," which the tag might
 * not actually be serving yet. See restoreBody()'s docblock for why this
 * matters. Errors are swallowed: this is a best-effort nicety, not itself
 * part of what a scenario measures.
 */
async function settle(url) {
  try {
    await fetch(url, { cache: "no-store" });
  } catch {
    // Ignore — if the frontend is genuinely unreachable, the scenario's own
    // first real request will fail loudly and informatively instead.
  }
}

/**
 * Restores an article's body, then makes one settling GET request so the
 * restore's own `{ expire: 0 }` invalidation is fully resolved before this
 * function returns.
 *
 * This matters because of a real, empirically-confirmed behavior:
 * `revalidateTag(tag, { expire: 0 })` marks a tag's cache entry invalidated,
 * but resolution is lazy — the actual re-fetch only happens on the NEXT
 * request for that tag, and that re-fetch picks up whatever Drupal's
 * CURRENT state is at the moment of THAT request, not at the moment the
 * tag was invalidated. Left unresolved, a later, unrelated request (e.g.
 * the next scenario's own staleness check) becomes the resolving request
 * instead, and can appear to show content that was never actually served
 * through a real webhook — not a bug, but a sequencing trap for a test
 * harness that runs several scenarios back to back. Settling here is what
 * keeps each scenario's starting cache state genuinely clean.
 */
async function restoreBody(nid, originalValue, label = "original content") {
  try {
    const out = drush(["scr", "scripts/set-version.php", "--", String(nid), originalValue || "Version 1"]);
    console.log(`Restored node ${nid} to its ${label}: ${out}`);
    await fetch(`${FRONTEND_BASE}/articles/${nid}/en`, { cache: "no-store" });
    return true;
  } catch (error) {
    console.error(`\nCould NOT automatically restore node ${nid}: ${error.message}`);
    console.error(
      `MANUAL ACTION NEEDED: cd drupal && ddev drush scr scripts/set-version.php -- ${nid} "<original text>"`,
    );
    return false;
  }
}

// ---------------------------------------------------------------------------
// Scenario: edit — publish-to-visible latency
// ---------------------------------------------------------------------------
async function runEdit(nid) {
  console.log(`\n=== Scenario: edit (publish-to-visible latency) — node ${nid} ===`);

  const before = await getDrupalArticle(nid);
  if (!before) {
    console.error(`Node ${nid} was not found (or is not published) in Drupal. Aborting.`);
    process.exitCode = 1;
    return;
  }
  const originalBody = before.body?.value ?? "";
  console.log(`Baseline (Drupal, source of truth): vid=${before.drupal_internal__vid}, status=${before.status}`);

  const detailUrl = `${FRONTEND_BASE}/articles/${nid}/en`;
  await settle(detailUrl);

  const marker = `MEASURE-EDIT-${Date.now()}`;
  const triggerStartIso = new Date().toISOString();
  const drushOutput = drush(["scr", "scripts/set-version.php", "--", String(nid), marker]);
  console.log(`Drupal save committed: ${drushOutput}`);
  console.log(`Trigger timestamp (host clock, UTC): ${triggerStartIso}`);

  const result = await pollUntil(detailUrl, (status, body) => status === 200 && body.includes(marker));
  result.note = `GET ${detailUrl} body ${result.ok ? "contains" : "never contained"} marker "${marker}" within the timeout.`;
  printResult("Publish-to-visible latency", result);

  await restoreBody(nid, originalBody);
  return { scenario: "edit", nid, triggerStartIso, result };
}

// ---------------------------------------------------------------------------
// Scenario: unpublish — unpublish-to-hidden latency
// ---------------------------------------------------------------------------
async function runUnpublish(nid) {
  console.log(`\n=== Scenario: unpublish (unpublish-to-hidden latency) — node ${nid} ===`);

  const before = await getDrupalArticle(nid);
  if (!before) {
    console.error(`Node ${nid} was not found in Drupal. Aborting.`);
    process.exitCode = 1;
    return;
  }
  if (before.status !== true) {
    console.error(
      `Node ${nid} is already unpublished in Drupal. Publish it first: ` +
        `cd drupal && ddev drush scr scripts/set-status.php -- ${nid} published`,
    );
    process.exitCode = 1;
    return;
  }
  const title = before.title;
  console.log(`Baseline (Drupal, source of truth): "${title}", vid=${before.drupal_internal__vid}, published`);

  const detailUrl = `${FRONTEND_BASE}/articles/${nid}/en`;
  // Doubles as the settling request for any invalidation left pending from
  // before this run — see restoreBody()'s docblock.
  const preCheck = await fetch(detailUrl, { cache: "no-store" });
  const preBody = await preCheck.text();
  console.log(
    `Pre-check (not timed): GET ${detailUrl} -> HTTP ${preCheck.status}, title present in body: ${preBody.includes(title)}`,
  );

  const triggerStartIso = new Date().toISOString();
  const drushOutput = drush(["scr", "scripts/set-status.php", "--", String(nid), "unpublished"]);
  console.log(`Drupal unpublish committed: ${drushOutput}`);
  console.log(`Trigger timestamp (host clock, UTC): ${triggerStartIso}`);

  const detailResult = await pollUntil(detailUrl, (status, body) => status === 404 && !body.includes(title));
  detailResult.note = `GET ${detailUrl} settles to HTTP 404 with title "${title}" absent from the body.`;
  printResult("Unpublish-to-hidden latency (detail page)", detailResult);

  const listingUrl = `${FRONTEND_BASE}/articles`;
  const listingResult = await pollUntil(listingUrl, (status, body) => status === 200 && !body.includes(title));
  listingResult.note = `GET ${listingUrl} body no longer contains title "${title}".`;
  printResult("Unpublish-to-hidden latency (listing page)", listingResult);

  try {
    const out = drush(["scr", "scripts/set-status.php", "--", String(nid), "published"]);
    console.log(`\nRestored node ${nid} to published: ${out}`);
    // Settle the republish's own invalidation now — see restoreBody()'s
    // docblock for why an unresolved { expire: 0 } invalidation left for a
    // later request to resolve can produce misleading results.
    await fetch(detailUrl, { cache: "no-store" });
  } catch (error) {
    console.error(`\nCould NOT automatically republish node ${nid}: ${error.message}`);
    console.error(`MANUAL ACTION NEEDED: cd drupal && ddev drush scr scripts/set-status.php -- ${nid} published`);
  }

  return { scenario: "unpublish", nid, triggerStartIso, detailResult, listingResult };
}

// ---------------------------------------------------------------------------
// Scenario: recover — lost webhook, then reconciliation
// ---------------------------------------------------------------------------
async function runRecover(nid) {
  console.log(`\n=== Scenario: recover (lost webhook + reconciliation) — node ${nid} ===`);

  const existingDrop = drush(["state:get", "cache_lab.simulate_drop_nid"]);
  if (existingDrop) {
    console.error(
      `cache_lab.simulate_drop_nid was already set to "${existingDrop}" (left over from an earlier run?) — clearing it before starting.`,
    );
    drush(["state:delete", "cache_lab.simulate_drop_nid"]);
  }

  const before = await getDrupalArticle(nid);
  if (!before) {
    console.error(`Node ${nid} was not found in Drupal. Aborting.`);
    process.exitCode = 1;
    return;
  }
  const originalBody = before.body?.value ?? "";
  console.log(`Baseline (Drupal, source of truth): vid=${before.drupal_internal__vid}`);

  const detailUrl = `${FRONTEND_BASE}/articles/${nid}/en`;
  // Critical here, not just a nicety: if a PRIOR invalidation on this same
  // tag was left unresolved (see restoreBody()'s docblock), the staleness
  // check below would become the resolving request instead, and could
  // appear to show the simulated-dropped content even though no webhook
  // ever delivered it. Settling first is what makes that check trustworthy.
  await settle(detailUrl);

  let simulationEnabled = false;
  try {
    console.log(`\nEnabling the lost-webhook simulation for node ${nid}...`);
    drush(["state:set", "cache_lab.simulate_drop_nid", String(nid)]);
    simulationEnabled = true;

    const marker = `MEASURE-RECOVER-${Date.now()}`;
    const dropTriggerIso = new Date().toISOString();
    const drushOutput = drush(["scr", "scripts/set-version.php", "--", String(nid), marker]);
    console.log(`Drupal save committed while simulation is active: ${drushOutput}`);
    console.log(`Trigger timestamp (host clock, UTC): ${dropTriggerIso}`);

    // Deliberately a single snapshot, not pollUntil — we expect this to
    // STAY stale, so polling for a match would just run out the timeout.
    await sleep(1000);
    const staleCheck = await fetch(detailUrl, { cache: "no-store" });
    const staleBody = await staleCheck.text();
    const genuinelyStale = !staleBody.includes(marker);
    console.log(
      `Staleness check, 1s after the dropped save: new content absent = ${genuinelyStale} (expected: true)`,
    );
    if (!genuinelyStale) {
      console.error(
        "WARNING: the new content was already visible even though the webhook should have been dropped — " +
          "the simulation may not have taken effect. Treat any recovery timing below with caution.",
      );
    }

    console.log("\nDisabling the simulation and running reconciliation...");
    drush(["state:delete", "cache_lab.simulate_drop_nid"]);
    simulationEnabled = false;
    const reconcileStartIso = new Date().toISOString();
    // ECA replacement for the old `drush cache-lab:reconcile <nid>` command —
    // same per-translation output and non-zero exit on failure.
    const reconcileOutput = drush(["scr", "scripts/reconcile.php", "--", String(nid)]);
    console.log(reconcileOutput);
    console.log(`Reconciliation command issued at (host clock, UTC): ${reconcileStartIso}`);

    const result = await pollUntil(detailUrl, (status, body) => status === 200 && body.includes(marker));
    result.note = `GET ${detailUrl} body contains marker "${marker}" after reconciliation.`;
    printResult("Lost-webhook recovery latency (reconcile command issued -> confirmed fresh)", result);

    return { scenario: "recover", nid, dropTriggerIso, reconcileStartIso, result, genuinelyStale };
  } finally {
    // Always runs, even if something above threw: never leave the
    // simulation enabled, and always try to restore the original content.
    if (simulationEnabled) {
      try {
        drush(["state:delete", "cache_lab.simulate_drop_nid"]);
        console.log("\nSafety cleanup: cleared cache_lab.simulate_drop_nid.");
      } catch (error) {
        console.error(`\nCRITICAL: failed to clear cache_lab.simulate_drop_nid automatically: ${error.message}`);
        console.error("MANUAL ACTION NEEDED: cd drupal && ddev drush state:delete cache_lab.simulate_drop_nid");
      }
    }
    await restoreBody(nid, originalBody);
  }
}

// ---------------------------------------------------------------------------

async function main() {
  const [scenario, nidArg] = process.argv.slice(2);

  if (!SCENARIOS.includes(scenario)) {
    console.error(`Usage: node --env-file=.env scripts/measure-consistency.mjs <${SCENARIOS.join("|")}> [nid]`);
    process.exitCode = 1;
    return;
  }

  const nid = nidArg ? Number(nidArg) : DEFAULT_NIDS[scenario];
  if (!Number.isInteger(nid) || nid <= 0) {
    console.error(`Invalid nid: ${nidArg}`);
    process.exitCode = 1;
    return;
  }

  console.log(`Drupal: ${DRUPAL_BASE}`);
  console.log(`Frontend: ${FRONTEND_BASE}`);

  let summary;
  if (scenario === "edit") summary = await runEdit(nid);
  else if (scenario === "unpublish") summary = await runUnpublish(nid);
  else summary = await runRecover(nid);

  if (summary) {
    console.log("\n=== Report summary (copy into a research report as needed) ===");
    console.log(JSON.stringify(summary, null, 2));
  }
}

main().catch((error) => {
  console.error(`\nUnhandled error: ${error.stack || error.message}`);
  process.exitCode = 1;
});
