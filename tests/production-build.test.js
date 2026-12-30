import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  PRODUCTION_SUPABASE_PUBLISHABLE_KEY,
  PRODUCTION_SUPABASE_URL,
} from '../releases/production/js/config.js';
import {
  buildRenderProduction,
  validateProductionBuildConfig,
  verifyProductionOutput,
} from '../scripts/build-render-production.mjs';

test('production config accepts only the approved Supabase project and publishable key', () => {
  assert.equal(validateProductionBuildConfig({
    url: PRODUCTION_SUPABASE_URL,
    publishableKey: PRODUCTION_SUPABASE_PUBLISHABLE_KEY,
  }).projectRef, 'vlfnwihjduzbfugyemjx');
  assert.throws(() => validateProductionBuildConfig({
    url: 'https://unkmykhwddwhbtuioqrg.supabase.co',
    publishableKey: PRODUCTION_SUPABASE_PUBLISHABLE_KEY,
  }), /project Supabase production/);
  assert.throws(() => validateProductionBuildConfig({
    url: PRODUCTION_SUPABASE_URL,
    publishableKey: 'sb_secret_not_allowed',
  }), /Publishable Key/);
});

test('production output is built atomically, verified and reused only when identical', async (t) => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'warungpintar-prod-build-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const output = path.join(parent, 'dist-production');
  const first = await buildRenderProduction(output);
  const second = await buildRenderProduction(output);
  assert.equal(first.buildId, second.buildId);
  const verified = await verifyProductionOutput(output);
  assert.deepEqual(verified, {
    environment: 'production',
    projectRef: 'vlfnwihjduzbfugyemjx',
    buildId: first.buildId,
  });
  const html = await readFile(path.join(output, 'index.html'), 'utf8');
  assert.match(html, /name="wp-environment" content="production"/);
  assert.match(html, new RegExp('name="wp-build-id" content="' + first.buildId + '"'));
  assert.match(html, /rel="preload"[^>]+as="image"/);
  assert.match(html, /rel="modulepreload"[^>]+js\/app\.js/);
  assert.match(html, /id="app-loading"/);
  assert.match(html, /<script type="module" src="js\/app\.js\?v=[a-f0-9]{12}"><\/script>/);
  for (const elementId of ['toko', 'judul', 'view', 'nav', 'dlg', 'toast']) {
    assert.ok(html.includes('id="' + elementId + '"'), 'production shell must include #' + elementId);
  }
  const brokenLegacyShell = '<!doctype html><html><head><meta name="wp-environment" content="production"><meta name="wp-build-id" content="' + first.buildId + '"><script src="js/app.js?v=legacy"></script></head><body><div id="app"></div></body></html>';
  await writeFile(path.join(output, 'index.html'), brokenLegacyShell);
  await assert.rejects(verifyProductionOutput(output), /index.html production harus memuat js\/app\.js sebagai ES module/);
  await writeFile(path.join(output, 'index.html'), html);
  assert.deepEqual(await verifyProductionOutput(output), {
    environment: 'production',
    projectRef: 'vlfnwihjduzbfugyemjx',
    buildId: first.buildId,
  });
  assert.match(await readFile(path.join(output, 'css', 'style.css'), 'utf8'), /@keyframes boot-spin/);
  assert.match(html, /rel="preload"[^>]+as="image"/);
  assert.match(html, /rel="modulepreload"[^>]+js\/app\.js/);
  assert.match(html, /id="app-loading"/);
  assert.match(await readFile(path.join(output, 'css', 'style.css'), 'utf8'), /@keyframes boot-spin/);
});
