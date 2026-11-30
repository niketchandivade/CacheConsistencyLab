<?php

/**
 * Seeds the demo articles for the Cache Consistency Lab.
 * Idempotent: re-running updates the existing nodes instead of duplicating them.
 */

use Drupal\node\Entity\Node;

$seed = [
  [
    'title' => 'Headless Caching Explained',
    'body' => 'Version 1',
    'alias' => '/articles/headless-caching-explained',
    'status' => 1,
    'translation' => [
      'langcode' => 'es',
      'title' => 'El cacheo headless explicado',
      'body' => 'Versión 1',
    ],
  ],
  [
    'title' => 'Cache Tags in Practice',
    'body' => 'Version 1',
    'alias' => '/articles/cache-tags-in-practice',
    'status' => 1,
  ],
  [
    'title' => 'The Unpublish Problem',
    'body' => 'Version 1',
    'alias' => '/articles/the-unpublish-problem',
    'status' => 1,
  ],
];

$storage = \Drupal::entityTypeManager()->getStorage('node');

foreach ($seed as $item) {
  $existing = $storage->loadByProperties([
    'type' => 'article',
    'title' => $item['title'],
  ]);

  $node = $existing ? reset($existing) : Node::create([
    'type' => 'article',
    'langcode' => 'en',
  ]);

  $node->set('title', $item['title']);
  $node->set('body', ['value' => $item['body'], 'format' => 'basic_html']);
  $node->set('status', $item['status']);
  $node->set('path', ['alias' => $item['alias'], 'pathauto' => 0]);
  $node->setNewRevision(TRUE);
  $node->setRevisionLogMessage('Seeded by scripts/seed-content.php');
  $node->save();

  if (!empty($item['translation'])) {
    $langcode = $item['translation']['langcode'];
    $translation = $node->hasTranslation($langcode)
      ? $node->getTranslation($langcode)
      : $node->addTranslation($langcode);

    $translation->set('title', $item['translation']['title']);
    $translation->set('body', [
      'value' => $item['translation']['body'],
      'format' => 'basic_html',
    ]);
    $translation->set('status', $item['status']);
    $translation->save();
  }

  printf(
    "nid=%d vid=%d status=%d langs=%s title=%s%s",
    $node->id(),
    $node->getRevisionId(),
    (int) $node->isPublished(),
    implode(',', array_keys($node->getTranslationLanguages())),
    $node->label(),
    PHP_EOL
  );
}
