<?php

/**
 * Sets the body of an article to a given version string, creating a new revision.
 *
 * Usage:
 *   ddev drush scr scripts/set-version.php -- <nid> <text> [langcode]
 *
 * Example:
 *   ddev drush scr scripts/set-version.php -- 1 "Version 2"
 *   ddev drush scr scripts/set-version.php -- 1 "Versión 2" es
 */

use Drupal\node\Entity\Node;

$args = array_slice($extra ?? [], 0);
if (count($args) < 2) {
  print "Usage: drush scr scripts/set-version.php -- <nid> <text> [langcode]" . PHP_EOL;
  return;
}

[$nid, $text] = $args;
$langcode = $args[2] ?? 'en';

$node = Node::load((int) $nid);
if (!$node) {
  print "No node with nid={$nid}." . PHP_EOL;
  return;
}

$target = $node->hasTranslation($langcode) ? $node->getTranslation($langcode) : $node;
$target->set('body', ['value' => $text, 'format' => 'basic_html']);
$target->setNewRevision(TRUE);
$target->setRevisionLogMessage("Set to: {$text}");
$target->save();

printf(
  "nid=%d langcode=%s vid=%d body=%s changed=%s%s",
  $target->id(),
  $langcode,
  $target->getRevisionId(),
  $text,
  date('c', $target->getChangedTime()),
  PHP_EOL
);
