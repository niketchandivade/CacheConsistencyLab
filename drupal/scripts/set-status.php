<?php

/**
 * Publishes or unpublishes an article (optionally a specific translation),
 * creating a new revision — exactly what clicking "Published" on/off in the
 * node edit form and saving does.
 *
 * Usage:
 *   ddev drush scr scripts/set-status.php -- <nid> <published|unpublished> [langcode]
 *
 * Example:
 *   ddev drush scr scripts/set-status.php -- 2 unpublished
 *   ddev drush scr scripts/set-status.php -- 1 unpublished es
 *   ddev drush scr scripts/set-status.php -- 2 published
 */

use Drupal\node\Entity\Node;

$args = array_slice($extra ?? [], 0);
if (count($args) < 2) {
  print "Usage: drush scr scripts/set-status.php -- <nid> <published|unpublished> [langcode]" . PHP_EOL;
  return;
}

[$nid, $desiredStatus] = $args;
$langcode = $args[2] ?? 'en';

if (!in_array($desiredStatus, ['published', 'unpublished'], TRUE)) {
  print "Status must be 'published' or 'unpublished', got '{$desiredStatus}'." . PHP_EOL;
  return;
}

$node = Node::load((int) $nid);
if (!$node) {
  print "No node with nid={$nid}." . PHP_EOL;
  return;
}

$target = $node->hasTranslation($langcode) ? $node->getTranslation($langcode) : $node;

// NodeInterface's publish/unpublish API (via EntityPublishedTrait, installed
// Drupal 11.4.11) takes NO arguments — setPublished() always publishes,
// setUnpublished() always unpublishes. There is no setPublished(bool). This
// was verified by reading web/core/lib/Drupal/Core/Entity/EntityPublishedTrait.php
// after an earlier version of this script silently no-op'd by calling
// setPublished($bool), which PHP accepts without error and just discards the
// extra argument — always publishing regardless of what was passed in.
if ($desiredStatus === 'published') {
  $target->setPublished();
}
else {
  $target->setUnpublished();
}

$target->setNewRevision(TRUE);
$target->setRevisionLogMessage("Set to {$desiredStatus} via scripts/set-status.php");
$target->save();

printf(
  "nid=%d langcode=%s vid=%d status=%s changed=%s%s",
  $target->id(),
  $langcode,
  $target->getRevisionId(),
  $target->isPublished() ? 'published' : 'unpublished',
  date('c', $target->getChangedTime()),
  PHP_EOL
);
