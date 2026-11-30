<?php
use Drupal\language\Entity\ContentLanguageSettings;

$settings = ContentLanguageSettings::loadByEntityTypeBundle('node', 'article');
$settings
  ->setDefaultLangcode('en')
  ->setLanguageAlterable(TRUE)
  ->setThirdPartySetting('content_translation', 'enabled', TRUE)
  ->save();

\Drupal::service('content_translation.manager')->setEnabled('node', 'article', TRUE);

$enabled = \Drupal::service('content_translation.manager')->isEnabled('node', 'article');
print 'article translatable: ' . var_export($enabled, TRUE) . PHP_EOL;
