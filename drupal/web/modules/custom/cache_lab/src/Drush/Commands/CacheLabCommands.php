<?php

declare(strict_types=1);

namespace Drupal\cache_lab\Drush\Commands;

use Drupal\node\NodeInterface;
use Symfony\Component\Console\Attribute\AsCommand;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputArgument;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * Reconciliation for missed/dropped revalidation webhooks.
 *
 * SOURCE OF TRUTH
 * -----------------
 * Drupal keeps no delivery ledger of past webhook attempts — `dblog` entries
 * are for human observability, not a queryable record of "what still needs
 * invalidating," and nothing else in this project tracks per-event delivery
 * state either. Rather than add one (a new table, a queue, a flag per
 * node — all explicitly out of scope for this demo), reconciliation uses
 * the one source of truth that is always complete and always correct:
 * Drupal's own current content. "Reconcile" here means "re-assert the
 * current state of every requested article/translation," which is
 * idempotent and safe to run as often as you like, for one node or all of
 * them, regardless of whether anything was actually missed.
 *
 * Reuses the exact event-building logic the live save hooks use
 * (_cache_lab_build_event(), in cache_lab.module) and the exact same
 * WebhookDispatcher::dispatch() — including its HMAC signing and the
 * lost-webhook simulation check — so reconciliation is authenticated
 * exactly like a live webhook, not a separate, unauthenticated path.
 *
 * This is a Drush command, not an HTTP endpoint: triggering it already
 * requires the same server/CLI access as editing content directly, so there
 * is no new attack surface and nothing unauthenticated is exposed.
 */
#[AsCommand(
  name: self::NAME,
  description: "Re-sends the current state of one article (or every article) to Next.js's /api/revalidate, for recovering from a lost or dropped webhook.",
)]
final class CacheLabCommands extends Command {

  const NAME = 'cache-lab:reconcile';

  protected function configure(): void {
    $this
      ->addArgument('nid', InputArgument::OPTIONAL, 'Reconcile only this node ID. Omit to reconcile every article.')
      ->addUsage('cache-lab:reconcile')
      ->addUsage('cache-lab:reconcile 1');
  }

  public function execute(InputInterface $input, OutputInterface $output): int {
    $nidArgument = $input->getArgument('nid');

    /** @var \Drupal\Core\Entity\Sql\SqlContentEntityStorage $storage */
    $storage = \Drupal::entityTypeManager()->getStorage('node');

    if ($nidArgument !== NULL) {
      $nid = (int) $nidArgument;
      $node = $storage->load($nid);
      if (!$node instanceof NodeInterface || $node->bundle() !== 'article') {
        $output->writeln("<error>No article found with nid={$nid}.</error>");
        return self::FAILURE;
      }
      $nodes = [$node];
    }
    else {
      $nids = $storage->getQuery()
        ->condition('type', 'article')
        ->accessCheck(FALSE)
        ->execute();
      $nodes = $nids ? $storage->loadMultiple($nids) : [];
    }

    if (!$nodes) {
      $output->writeln('<comment>No articles found to reconcile.</comment>');
      return self::SUCCESS;
    }

    /** @var \Drupal\cache_lab\WebhookDispatcher $dispatcher */
    $dispatcher = \Drupal::service('cache_lab.webhook_dispatcher');

    $total = 0;
    $failures = 0;

    foreach ($nodes as $node) {
      assert($node instanceof NodeInterface);
      // Every translation gets its own event — status, changed and vid-at
      // -this-revision can differ by language (status and changed are
      // translatable fields on this installation; vid is shared across
      // translations of one revision but the event still carries it per
      // language for symmetry with the live save hooks).
      foreach (array_keys($node->getTranslationLanguages()) as $langcode) {
        $translation = $node->getTranslation($langcode);
        // Reuses the exact event shape the live save hooks build — see
        // cache_lab.module. 'reconcile' is a distinct op value so these
        // invalidations are never confused with a live save in the logs.
        $event = _cache_lab_build_event($translation, 'reconcile');

        $delivered = $dispatcher->dispatch($event);
        $total++;
        $failures += $delivered ? 0 : 1;

        // event_id is printed here too (not just logged) so an operator
        // running this interactively can immediately grep the Next.js
        // server's own output for the same string and see both sides of
        // this one reconciliation attempt — see "Phase 6: observability".
        $output->writeln(sprintf(
          '  node %d (%s, vid %d) [event_id=%s]: %s',
          $event['nid'],
          $langcode,
          $event['vid'],
          $event['event_id'],
          $delivered ? '<info>delivered</info>' : '<error>FAILED or simulated-dropped</error>',
        ));
      }
    }

    $output->writeln('');
    $output->writeln(sprintf(
      'Reconciled %d article/language combination(s), %d failed or simulated-dropped. See `drush watchdog:show --type=cache_lab` for details.',
      $total,
      $failures,
    ));

    return $failures > 0 ? self::FAILURE : self::SUCCESS;
  }

}
