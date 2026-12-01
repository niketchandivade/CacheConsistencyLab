<?php

/**
 * Re-sends the CURRENT state of one article (or every article) to Next.js,
 * for recovering from a lost or dropped webhook.
 *
 * ECA replacement for the old `drush cache-lab:reconcile [nid]` command. It
 * builds and sends nothing itself: for every article translation it
 * dispatches the ECA custom event `cache_lab_send_reconcile`, which runs the
 * SAME payload/drop-check/send chain as a live save in the
 * `cache_lab_revalidate` model (config/eca/eca.eca.cache_lab_revalidate.yml),
 * only with op "reconcile". Nothing is re-saved, so no revision, `changed`
 * timestamp or other content is touched — reconciliation stays idempotent.
 *
 * Usage:
 *   ddev drush scr scripts/reconcile.php            # every article
 *   ddev drush scr scripts/reconcile.php -- 1       # only node 1
 *
 * Exits non-zero if any translation failed or was simulated-dropped, like the
 * old command, so scripts/measure-consistency.mjs can detect it.
 */

use Drupal\eca_content\Event\ContentEntityCustomEvent;
use Drupal\eca_content\Event\ContentEntityEvents;
use Drupal\node\NodeInterface;

$args = array_slice($extra ?? [], 0);
$storage = \Drupal::entityTypeManager()->getStorage('node');

if (isset($args[0])) {
  $nid = (int) $args[0];
  $node = $storage->load($nid);
  if (!$node instanceof NodeInterface || $node->bundle() !== 'article') {
    throw new \RuntimeException("No article found with nid={$nid}.");
  }
  $nodes = [$node];
}
else {
  $nids = $storage->getQuery()->condition('type', 'article')->accessCheck(FALSE)->execute();
  $nodes = $nids ? $storage->loadMultiple($nids) : [];
}

if (!$nodes) {
  print "No articles found to reconcile." . PHP_EOL;
  return;
}

$dispatcher = \Drupal::service('event_dispatcher');
$entityTypes = \Drupal::service('eca.service.content_entity_types');
$tokens = \Drupal::service('eca.token_services');

$total = 0;
$failures = 0;
foreach ($nodes as $node) {
  foreach (array_keys($node->getTranslationLanguages()) as $langcode) {
    $translation = $node->getTranslation($langcode);

    // Clear the result tokens from the previous iteration, then ask ECA to
    // hand these tokens back to us once the model has run.
    $tokens->addTokenData('cache_lab_response', NULL);
    $tokens->addTokenData('cache_lab_event_id', NULL);
    $event = new ContentEntityCustomEvent($translation, $entityTypes, 'cache_lab_send_reconcile', []);
    $event->addTokenNamesFromString('cache_lab_response,cache_lab_event_id');
    $dispatcher->dispatch($event, ContentEntityEvents::CUSTOM);

    $status = $tokens->hasTokenData('cache_lab_response')
      ? (int) $tokens->replaceClear('[cache_lab_response:status]')
      : 0;
    $eventId = $tokens->hasTokenData('cache_lab_event_id')
      ? $tokens->replaceClear('[cache_lab_event_id]')
      : 'n/a';
    $delivered = $status >= 200 && $status < 300;

    $total++;
    $failures += $delivered ? 0 : 1;
    printf(
      "  node %d (%s, vid %d) [event_id=%s]: %s%s",
      $translation->id(),
      $langcode,
      $translation->getRevisionId(),
      $eventId,
      $delivered ? "delivered (HTTP {$status})" : ($status ? "FAILED (HTTP {$status})" : 'FAILED or simulated-dropped'),
      PHP_EOL
    );
  }
}

print PHP_EOL . sprintf(
  'Reconciled %d article/language combination(s), %d failed or simulated-dropped. See `drush watchdog:show --type=cache_lab` for details.',
  $total,
  $failures
) . PHP_EOL;

if ($failures > 0) {
  throw new \RuntimeException("{$failures} reconciliation(s) failed or were simulated-dropped.");
}
