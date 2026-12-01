<?php

declare(strict_types=1);

namespace Drupal\cache_lab_eca\Plugin\Action;

use Drupal\Core\Action\Attribute\Action;
use Drupal\Core\Form\FormStateInterface;
use Drupal\Core\StringTranslation\TranslatableMarkup;
use Drupal\eca\Attribute\EcaAction;
use Drupal\eca\Plugin\Action\ConfigurableActionBase;

/**
 * Computes an HMAC-SHA256 signature (lowercase hex) and stores it in a token.
 *
 * WHY THIS EXISTS
 * ---------------
 * This is the only piece of the Drupal -> Next.js webhook that ECA cannot do
 * itself: ECA core has no HMAC action, and the Tamper "Hash" plugin is
 * md5-only (verified against ECA 3.1.11 / Tamper source). Everything else —
 * event detection, after-commit delivery, payload, lost-webhook simulation,
 * logging, recovery — is configuration in the ECA model
 * `cache_lab_revalidate` (drupal/config/eca/eca.eca.cache_lab_revalidate.yml).
 *
 * The plugin is deliberately generic: it signs whatever string the model
 * passes in `message` (after token replacement). The Cache Lab model passes
 * "<timestamp>.<body>", matching verifyWebhookSignature() in
 * frontend/src/lib/webhook.ts byte for byte.
 *
 * The secret is read from an ENVIRONMENT VARIABLE (by name), never from
 * model config, State or the database, so exporting the model can never leak
 * it. If the variable is empty, no token is set and the model's
 * "signature exists" condition skips the request and logs why.
 */
#[Action(
  id: 'cache_lab_eca_hmac_sign',
  label: new TranslatableMarkup('HMAC-SHA256: sign'),
)]
#[EcaAction(
  description: new TranslatableMarkup('Signs a message with HMAC-SHA256 using a secret from an environment variable, and stores the lowercase hex signature in a token.'),
)]
final class HmacSign extends ConfigurableActionBase {

  /**
   * {@inheritdoc}
   */
  public function execute(?object $object = NULL): void {
    $envName = trim((string) $this->configuration['secret_env']);
    $secret = $envName === '' ? '' : (string) getenv($envName);
    if ($secret === '') {
      // Never log the secret or the message; the variable NAME is safe.
      $this->logger->warning('HMAC-SHA256: sign skipped: environment variable @name is empty or not set.', ['@name' => $envName]);
      return;
    }

    $message = (string) $this->tokenService->replaceClear((string) $this->configuration['message']);
    $this->tokenService->addTokenData(
      (string) $this->configuration['token_name'],
      hash_hmac('sha256', $message, $secret),
    );
  }

  /**
   * {@inheritdoc}
   */
  public function defaultConfiguration(): array {
    return [
      'message' => '',
      'secret_env' => 'REVALIDATE_WEBHOOK_SECRET',
      'token_name' => '',
    ] + parent::defaultConfiguration();
  }

  /**
   * {@inheritdoc}
   */
  public function buildConfigurationForm(array $form, FormStateInterface $form_state): array {
    $form['message'] = [
      '#type' => 'textarea',
      '#title' => $this->t('Message to sign'),
      '#default_value' => $this->configuration['message'],
      '#description' => $this->t('Exact string to sign; tokens are replaced first.'),
      '#eca_token_replacement' => TRUE,
    ];
    $form['secret_env'] = [
      '#type' => 'textfield',
      '#title' => $this->t('Environment variable holding the secret'),
      '#default_value' => $this->configuration['secret_env'],
      '#required' => TRUE,
    ];
    $form['token_name'] = [
      '#type' => 'textfield',
      '#title' => $this->t('Name of token'),
      '#default_value' => $this->configuration['token_name'],
      '#description' => $this->t('Token that receives the lowercase hex signature.'),
      '#required' => TRUE,
      '#eca_token_reference' => TRUE,
    ];
    return parent::buildConfigurationForm($form, $form_state);
  }

  /**
   * {@inheritdoc}
   */
  public function submitConfigurationForm(array &$form, FormStateInterface $form_state): void {
    $this->configuration['message'] = $form_state->getValue('message');
    $this->configuration['secret_env'] = $form_state->getValue('secret_env');
    $this->configuration['token_name'] = $form_state->getValue('token_name');
    parent::submitConfigurationForm($form, $form_state);
  }

}
