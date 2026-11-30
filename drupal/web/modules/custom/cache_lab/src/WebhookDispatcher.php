<?php

declare(strict_types=1);

namespace Drupal\cache_lab;

use Drupal\Component\Datetime\TimeInterface;
use Drupal\Core\State\StateInterface;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;
use Psr\Log\LoggerInterface;

/**
 * Sends an authenticated webhook to the Next.js frontend after an article
 * change, so it can invalidate exactly the cache tags that are now stale.
 *
 * Dispatch is deferred to drupal_register_shutdown_function() by the live
 * save hooks (see cache_lab.module) — this class has no opinion about *when*
 * it runs, only about building and sending the request safely once it does.
 * The `cache-lab:reconcile` Drush command
 * (src/Drush/Commands/CacheLabCommands.php) calls dispatch() directly
 * instead, since a CLI command has no save-request transaction or
 * editor-facing response to protect.
 *
 * LOST-WEBHOOK SIMULATION
 * ------------------------
 * For the Phase 4 demo, a webhook can be deliberately "lost" without
 * touching any code or restarting any process: set the Drupal State API key
 * `cache_lab.simulate_drop_nid` to a specific node ID (as a string, e.g.
 * "1") or to the literal string "all". While set, dispatch() still builds
 * and signs the request exactly as normal — proving the hook and payload
 * construction are unaffected — but stops short of actually sending it, and
 * logs a SIMULATED DROP line that is never confused with a real delivery
 * failure. State values are instant (no container restart) and persist
 * only in Drupal's own database, which is why State API was chosen over an
 * environment variable for this particular toggle. Disabled by default
 * (the state key is simply absent until a demo explicitly sets it):
 *
 *   drush state:set cache_lab.simulate_drop_nid 1   # drop node 1's webhooks
 *   drush state:set cache_lab.simulate_drop_nid all # drop every article's
 *   drush state:delete cache_lab.simulate_drop_nid  # back to normal delivery
 *
 * STRUCTURED LOGGING (Phase 6)
 * ------------------------------
 * Every log line below keeps its original, human-readable prose message
 * (unchanged, so existing watchdog output stays familiar) and appends one
 * compact JSON object carrying the full structured field set: event_id,
 * nid, langcode, op, status, vid, changed, tags, outcome, http_status and
 * error. `tags` is computed here the same way Next.js derives them
 * (`article:<nid>:<langcode>`, `articles-list:<langcode>`) purely so the
 * Drupal-side log is self-describing — the actual invalidation decision
 * still happens only on the Next.js side, from the authenticated payload.
 * `event_id` is the one field that lets you grep this log and the Next.js
 * server's log for the exact same string and see one event's whole trip —
 * see "Phase 6: observability" in the README.
 */
class WebhookDispatcher {

  /**
   * Request timeout, in seconds. Short on purpose: a Drupal save must never
   * hang — let alone fail — because the Next.js server is slow or down.
   */
  private const REQUEST_TIMEOUT = 3.0;

  /**
   * State API key used by the lost-webhook simulation. See the class
   * docblock above.
   */
  public const SIMULATE_DROP_STATE_KEY = 'cache_lab.simulate_drop_nid';

  public function __construct(
    private readonly ClientInterface $httpClient,
    private readonly LoggerInterface $logger,
    private readonly TimeInterface $time,
    private readonly StateInterface $state,
  ) {}

  /**
   * Builds, signs and sends the webhook for one content event.
   *
   * @param array $event
   *   Plain-value event data — never an entity object, since this method
   *   typically runs at PHP shutdown, well after the request that built it:
   *   - entity_type: string, e.g. 'node'
   *   - bundle: string, e.g. 'article'
   *   - nid: int, the stable Drupal node ID
   *   - vid: int, the revision ID that was just saved
   *   - langcode: string, the language that was actually saved
   *   - status: bool, published?
   *   - changed: string, ISO 8601 — the entity's own "changed" timestamp
   *   - op: 'insert'|'update'|'reconcile'
   *
   * @return bool
   *   TRUE if the webhook was delivered and acknowledged (HTTP 2xx). FALSE
   *   if it was simulated-dropped, skipped (missing config), or failed —
   *   the Drupal log always has the specific reason either way. Never
   *   throws: a delivery failure is logged and otherwise swallowed. The
   *   live save hooks (cache_lab.module) ignore this return value, since
   *   they run via drupal_register_shutdown_function() with nothing left to
   *   report it to; the `cache-lab:reconcile` command uses it to print a
   *   live summary.
   */
  public function dispatch(array $event): bool {
    if ($this->isSimulatedDrop($event)) {
      $this->logger->warning(
        'Revalidation webhook SIMULATED DROP for node @nid (@langcode, @op). No request was sent — @state_key is active. @json',
        [
          '@nid' => $event['nid'] ?? 'unknown',
          '@langcode' => $event['langcode'] ?? 'unknown',
          '@op' => $event['op'] ?? 'unknown',
          '@state_key' => self::SIMULATE_DROP_STATE_KEY,
          '@json' => $this->logJson($event, 'simulated_drop'),
        ]
      );
      return FALSE;
    }

    $url = getenv('REVALIDATE_WEBHOOK_URL');
    $secret = getenv('REVALIDATE_WEBHOOK_SECRET');

    if (!$url || !$secret) {
      $this->logger->warning(
        'Skipped revalidation webhook for node @nid: REVALIDATE_WEBHOOK_URL or REVALIDATE_WEBHOOK_SECRET is not configured in this environment. @json',
        [
          '@nid' => $event['nid'] ?? 'unknown',
          '@json' => $this->logJson($event, 'skipped_not_configured'),
        ]
      );
      return FALSE;
    }

    $body = json_encode($event, JSON_UNESCAPED_SLASHES);
    if ($body === FALSE) {
      $this->logger->error(
        'Failed to encode revalidation webhook payload for node @nid. @json',
        [
          '@nid' => $event['nid'] ?? 'unknown',
          '@json' => $this->logJson($event, 'encode_error'),
        ]
      );
      return FALSE;
    }

    // The *current* wall-clock time, not the original request's start time —
    // this runs at shutdown, a short but real interval after the request
    // began. Used only for replay protection; the content's own version
    // metadata ('changed', 'vid') travels separately in the payload.
    $timestamp = (string) $this->time->getCurrentTime();
    $signature = hash_hmac('sha256', $timestamp . '.' . $body, $secret);

    try {
      $response = $this->httpClient->post($url, [
        'timeout' => self::REQUEST_TIMEOUT,
        'connect_timeout' => self::REQUEST_TIMEOUT,
        'headers' => [
          'Content-Type' => 'application/json',
          'X-Cache-Lab-Timestamp' => $timestamp,
          'X-Cache-Lab-Signature' => $signature,
        ],
        'body' => $body,
      ]);

      $httpStatus = $response->getStatusCode();
      $this->logger->info(
        'Revalidation webhook delivered for node @nid (@langcode, @op): HTTP @status. @json',
        [
          '@nid' => $event['nid'] ?? 'unknown',
          '@langcode' => $event['langcode'] ?? 'unknown',
          '@op' => $event['op'] ?? 'unknown',
          '@status' => $httpStatus,
          '@json' => $this->logJson($event, 'delivered', $httpStatus),
        ]
      );
      return TRUE;
    }
    catch (GuzzleException $e) {
      // Delivery failed (unreachable, timed out, or an error status). Log
      // only the exception's short message — never the exception object,
      // never our own request headers or body, so the secret and signature
      // can never end up in this log line.
      $this->logger->error(
        'Revalidation webhook FAILED for node @nid (@langcode, @op): @message @json',
        [
          '@nid' => $event['nid'] ?? 'unknown',
          '@langcode' => $event['langcode'] ?? 'unknown',
          '@op' => $event['op'] ?? 'unknown',
          '@message' => $e->getMessage(),
          '@json' => $this->logJson($event, 'failed', NULL, $e->getMessage()),
        ]
      );
      return FALSE;
    }
    catch (\Throwable $e) {
      // Defense in depth: nothing from this module should ever propagate
      // out of a shutdown callback.
      $this->logger->error(
        'Revalidation webhook for node @nid raised an unexpected error: @message @json',
        [
          '@nid' => $event['nid'] ?? 'unknown',
          '@message' => $e->getMessage(),
          '@json' => $this->logJson($event, 'unexpected_error', NULL, $e->getMessage()),
        ]
      );
      return FALSE;
    }
  }

  /**
   * Builds the compact JSON suffix appended to every log line above.
   *
   * Deliberately never includes the HMAC secret, the signature, or the
   * request body/headers — only the already-public event metadata plus the
   * outcome of trying to send it. `tags` mirrors Next.js's own
   * `deriveTagsForEvent()` (frontend/src/lib/webhook.ts) so a reader of
   * this log alone can see what *should* get invalidated, without having
   * to cross-reference the other codebase.
   */
  private function logJson(array $event, string $outcome, ?int $httpStatus = NULL, ?string $error = NULL): string {
    $nid = $event['nid'] ?? NULL;
    $langcode = $event['langcode'] ?? NULL;

    $context = [
      'event_id' => $event['event_id'] ?? NULL,
      'nid' => $nid,
      'langcode' => $langcode,
      'op' => $event['op'] ?? NULL,
      'status' => $event['status'] ?? NULL,
      'vid' => $event['vid'] ?? NULL,
      'changed' => $event['changed'] ?? NULL,
      'tags' => ($nid !== NULL && $langcode !== NULL)
        ? ["article:{$nid}:{$langcode}", "articles-list:{$langcode}"]
        : [],
      'outcome' => $outcome,
      'http_status' => $httpStatus,
      'error' => $error,
    ];

    return json_encode($context, JSON_UNESCAPED_SLASHES) ?: '{}';
  }

  /**
   * Checks the lost-webhook simulation flag for this event's node.
   *
   * Explicit and configurable, not random, per the demo's requirements: a
   * deliberately chosen node ID (or the literal "all") must be set via
   * `drush state:set cache_lab.simulate_drop_nid <nid|all>` for anything to
   * be dropped. Absent (the default), every event is delivered normally.
   */
  private function isSimulatedDrop(array $event): bool {
    $dropTarget = $this->state->get(self::SIMULATE_DROP_STATE_KEY);
    if ($dropTarget === NULL || $dropTarget === '') {
      return FALSE;
    }

    return $dropTarget === 'all' || (string) $dropTarget === (string) ($event['nid'] ?? '');
  }

}
