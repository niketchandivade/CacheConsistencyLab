#!/usr/bin/env node
/**
 * Phase 1 verification: proves Node.js can talk to Drupal's JSON:API and that
 * every field the cache-tagging strategy depends on is actually present.
 *
 * Run with: node --env-file=.env scripts/verify-drupal.mjs
 */

const BASE = process.env.DRUPAL_BASE_URL;

if (!BASE) {
  console.error('FAIL  DRUPAL_BASE_URL is not set. Run with: node --env-file=.env scripts/verify-drupal.mjs');
  process.exit(1);
}

let failures = 0;

function check(label, condition, detail = '') {
  const mark = condition ? 'PASS' : 'FAIL';
  if (!condition) failures++;
  console.log(`${mark}  ${label}${detail ? ` — ${detail}` : ''}`);
}

/** Builds a JSON:API collection URL for articles in a given language. */
function articlesUrl(langcode) {
  const prefix = langcode === 'en' ? '' : `/${langcode}`;
  const params = new URLSearchParams({
    'fields[node--article]':
      'drupal_internal__nid,drupal_internal__vid,title,body,status,langcode,changed,path',
    sort: 'drupal_internal__nid',
  });
  return `${BASE}${prefix}/jsonapi/node/article?${params}`;
}

async function getJson(url) {
  const res = await fetch(url, { headers: { Accept: 'application/vnd.api+json' } });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${url}`);
  }
  return res.json();
}

console.log(`\nDrupal JSON:API connection check — ${BASE}\n`);

try {
  // 1. The JSON:API entry point is reachable anonymously.
  const root = await getJson(`${BASE}/jsonapi`);
  check('JSON:API entry point reachable', Boolean(root.links));

  // 2. The article collection returns published content.
  const list = await getJson(articlesUrl('en'));
  check('Article collection returns data', Array.isArray(list.data) && list.data.length > 0,
    `${list.data.length} published article(s)`);

  // 3. Every field the cache-tag strategy relies on is present.
  const first = list.data[0];
  const attrs = first?.attributes ?? {};
  check('Stable entity id present (drupal_internal__nid)', typeof attrs.drupal_internal__nid === 'number',
    `nid=${attrs.drupal_internal__nid}`);
  check('Revision id present (drupal_internal__vid)', typeof attrs.drupal_internal__vid === 'number',
    `vid=${attrs.drupal_internal__vid}`);
  check('Language present (langcode)', typeof attrs.langcode === 'string', `langcode=${attrs.langcode}`);
  check('Updated timestamp present (changed)', typeof attrs.changed === 'string', attrs.changed);
  check('Publication status present (status)', typeof attrs.status === 'boolean', `status=${attrs.status}`);
  check('URL alias present (path.alias)', typeof attrs.path?.alias === 'string', attrs.path?.alias);
  check('Body present', typeof attrs.body?.value === 'string',
    `body="${attrs.body?.processed?.replace(/<[^>]+>/g, '').trim()}"`);

  // 4. Only published content is exposed anonymously.
  check('All returned articles are published', list.data.every((d) => d.attributes.status === true));

  // 5. The language prefix returns translated content.
  const es = await getJson(articlesUrl('es'));
  const esNode = es.data.find((d) => d.attributes.drupal_internal__nid === 1);
  check('Spanish translation reachable via /es prefix', esNode?.attributes.langcode === 'es',
    esNode?.attributes.title);

  // 6. Preview the cache tags we will generate in Phase 2.
  console.log('\nCache tags that Phase 2 will generate from this data:');
  for (const node of list.data) {
    const a = node.attributes;
    console.log(`  article:${a.drupal_internal__nid}:${a.langcode}   (vid ${a.drupal_internal__vid}) — ${a.title}`);
  }
  console.log('  articles-list:en   (listing tag, invalidated separately)\n');
} catch (error) {
  failures++;
  console.error(`\nFAIL  ${error.message}\n`);
}

if (failures > 0) {
  console.error(`${failures} check(s) failed.\n`);
  process.exit(1);
}
console.log('All checks passed. Phase 1 connection is working.\n');
