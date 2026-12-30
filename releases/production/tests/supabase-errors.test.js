import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { PROJECT_REF } from '../js/config.js';
import {
  pendingRegistrationEmail,
  resendConfirmation,
  restoreSession,
  translateAuthError,
} from '../js/supabase.js';

test('email delivery failures explain the SMTP requirement in Indonesian', () => {
  const message = translateAuthError({ message: 'Error sending confirmation email' }, 500);

  assert.match(message, /Email konfirmasi gagal dikirim/);
  assert.match(message, /SMTP produksi/);
  assert.doesNotMatch(message, /Error sending confirmation email/);
});

test('email rate limits, unconfirmed sign-in, and common login errors are shown in Indonesian', () => {
  assert.match(
    translateAuthError({ code: 'over_email_send_rate_limit' }, 429),
    /Batas pengiriman email tercapai/,
  );
  assert.equal(
    translateAuthError({ message: 'Invalid login credentials' }, 400),
    'Email atau kata sandi tidak sesuai.',
  );
  assert.equal(
    translateAuthError({ code: 'email_not_confirmed' }, 400),
    'Email belum dikonfirmasi. Periksa kotak masuk email Anda.',
  );
});

test('resend confirmation normalizes the email and uses the production redirect URL', async () => {
  const previousFetch = globalThis.fetch;
  const previousStorage = globalThis.localStorage;
  const previousLocation = globalThis.location;
  const storage = new Map();
  let captured;
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: (key) => storage.delete(key),
  };
  globalThis.location = {
    origin: 'https://warungpintar-jjd1.onrender.com',
    pathname: '/',
    hash: '',
    search: '',
  };
  globalThis.fetch = async (url, options) => {
    captured = { url, options };
    return Response.json({});
  };

  try {
    await resendConfirmation(' Owner@Example.TEST ');
    assert.match(captured.url, /\/auth\/v1\/resend$/);
    assert.equal(captured.options.method, 'POST');
    assert.equal(captured.options.headers.get('apikey')?.startsWith('sb_publishable_'), true);
    assert.deepEqual(JSON.parse(captured.options.body), {
      type: 'signup',
      email: 'owner@example.test',
      options: { emailRedirectTo: 'https://warungpintar-jjd1.onrender.com/' },
    });
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.localStorage = previousStorage;
    globalThis.location = previousLocation;
  }
});

test('signup confirmation callback returns the user to login with the pending email prefilled', async () => {
  const previousStorage = globalThis.localStorage;
  const previousLocation = globalThis.location;
  const previousHistory = globalThis.history;
  const storage = new Map();
  const registrationKey = `warungpintar:${PROJECT_REF}:new-registration-email`;
  storage.set(registrationKey, 'owner@example.test');
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: (key) => storage.delete(key),
  };
  globalThis.location = {
    origin: 'https://warungpintar-jjd1.onrender.com',
    pathname: '/',
    search: '',
    hash: '#access_token=signup-token&refresh_token=signup-refresh&type=signup',
  };
  let cleanedUrl = '';
  globalThis.history = { replaceState: (_state, _title, url) => { cleanedUrl = url; } };

  try {
    const state = await restoreSession();
    assert.deepEqual(state, { emailConfirmed: true, email: 'owner@example.test' });
    assert.equal(pendingRegistrationEmail(), 'owner@example.test');
    assert.equal(cleanedUrl, '/');
    assert.equal(storage.has(`warungpintar:${PROJECT_REF}:supabase-session`), false);
  } finally {
    globalThis.localStorage = previousStorage;
    globalThis.location = previousLocation;
    globalThis.history = previousHistory;
  }
});

test('production login UI explains the email gate and offers a resend control', async () => {
  const app = await readFile(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.match(app, /Konfirmasi alamat email terlebih dahulu/);
  assert.match(app, /email_not_confirmed/);
  assert.match(app, /data-act="resend-confirmation"/);
  assert.match(app, /Email berhasil dikonfirmasi/);
});

test('authentication email templates are Indonesian and keep Supabase action links', async () => {
  for (const template of ['confirmation', 'recovery', 'invite']) {
    const html = await readFile(new URL(`../supabase/templates/${template}.html`, import.meta.url), 'utf8');
    assert.match(html, /<html lang="id">/);
    assert.ok(html.includes('{{ .ConfirmationURL }}'));
  }
});
