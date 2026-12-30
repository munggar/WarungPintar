import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

test('versioned asset requests use the installed release and unknown files never receive HTML', async () => {
  const handlers = {};
  const cached = new Map([['./index.html', 'HTML'], ['./js/app.js', 'JAVASCRIPT'], ['./js/barcode-scanner.js', 'SCANNER']]);
  const context = {
    URL,
    self: { registration: { scope: 'https://app.example/' }, addEventListener: (name, fn) => { handlers[name] = fn; } },
    location: { origin: 'https://app.example' },
    caches: { open: async () => ({ match: async (key) => cached.get(key) }) },
    fetch: async () => { throw new Error('Offline'); },
  };
  vm.runInNewContext(await readFile(new URL('../sw.js', import.meta.url), 'utf8'), context);
  const request = async (path) => {
    let result;
    handlers.fetch({ request: { method: 'GET', url: `https://app.example${path}` }, respondWith: (response) => { result = response; } });
    return result;
  };
  assert.equal(await request('/js/app.js?v=46'), 'JAVASCRIPT');
  assert.equal(await request('/js/barcode-scanner.js'), 'SCANNER');
  assert.equal(await request('/missing.js'), undefined);
  assert.equal(await request('/supabase/config.toml'), undefined);
});
