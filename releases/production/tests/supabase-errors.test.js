import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { translateAuthError } from '../js/supabase.js';

test('email delivery failures explain the SMTP requirement in Indonesian', () => {
  const message = translateAuthError({ message: 'Error sending confirmation email' }, 500);

  assert.match(message, /Email konfirmasi gagal dikirim/);
  assert.match(message, /SMTP produksi/);
  assert.doesNotMatch(message, /Error sending confirmation email/);
});

test('email rate limits and common login errors are shown in Indonesian', () => {
  assert.match(
    translateAuthError({ code: 'over_email_send_rate_limit' }, 429),
    /Batas pengiriman email tercapai/,
  );
  assert.equal(
    translateAuthError({ message: 'Invalid login credentials' }, 400),
    'Email atau kata sandi tidak sesuai.',
  );
});

test('authentication email templates are Indonesian and keep Supabase action links', async () => {
  for (const template of ['confirmation', 'recovery', 'invite']) {
    const html = await readFile(new URL(`../supabase/templates/${template}.html`, import.meta.url), 'utf8');
    assert.match(html, /<html lang="id">/);
    assert.ok(html.includes('{{ .ConfirmationURL }}'));
  }
});
