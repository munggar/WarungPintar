import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.121.0';
import { guardRequest, readPayload } from '../_shared/http.ts';

Deno.serve(async (request) => {
  const { headers, response } = guardRequest(request);
  if (response) return response;
  const url = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !anonKey || !serviceKey) {
    return Response.json({ error: 'Fungsi undangan belum dikonfigurasi.' }, { status: 500, headers });
  }

  const authorization = request.headers.get('Authorization');
  if (!authorization) return Response.json({ error: 'Sesi login diperlukan.' }, { status: 401, headers });

  try {
    const payload = await readPayload(request);
    const email = String(payload.email ?? '').trim().toLowerCase();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return Response.json({ error: 'Alamat email tidak valid.' }, { status: 400, headers });
    }

    const userClient = createClient(url, anonKey, { global: { headers: { Authorization: authorization } } });
    const { data: { user }, error: userError } = await userClient.auth.getUser();
    if (userError || !user) return Response.json({ error: 'Sesi login tidak valid.' }, { status: 401, headers });

    const admin = createClient(url, serviceKey, { auth: { persistSession: false } });
    const { data: memberships, error: membershipError } = await admin
      .from('store_members').select('store_id, role').eq('user_id', user.id).eq('role', 'owner').limit(1);
    if (membershipError) throw membershipError;
    const membership = memberships?.[0];
    if (!membership) return Response.json({ error: 'Hanya pemilik toko yang dapat mengundang asisten.' }, { status: 403, headers });

    const { error: expiredError } = await admin.from('store_invites').delete().eq('store_id', membership.store_id).eq('email', email).is('accepted_at', null).lt('expires_at', new Date().toISOString());
    if (expiredError) throw expiredError;

    const { data: invite, error: inviteError } = await admin.from('store_invites').insert({
      store_id: membership.store_id,
      email,
      invited_by: user.id,
    }).select('id').single();
    if (inviteError) {
      if (inviteError.code === '23505') {
        return Response.json({ error: 'Undangan aktif untuk email tersebut sudah ada.' }, { status: 409, headers });
      }
      throw inviteError;
    }

    const redirectTo = Deno.env.get('APP_URL') || 'https://warungpintar-jjd1.onrender.com';
    if (!redirectTo) throw new Error('APP_URL belum diatur pada secrets fungsi.');
    const { error: sendError } = await admin.auth.admin.inviteUserByEmail(email, { redirectTo });
    if (sendError) {
      await admin.from('store_invites').delete().eq('id', invite.id);
      console.error('Email undangan asisten gagal dikirim:', sendError);
      const message = /rate limit|over_email_send_rate_limit/i.test(`${sendError.code || ''} ${sendError.message || ''}`)
        ? 'Batas pengiriman email tercapai. Tunggu beberapa saat sebelum mencoba lagi.'
        : 'Email undangan gagal dikirim. Periksa konfigurasi SMTP produksi di Supabase pada Authentication > SMTP Settings, lalu coba lagi.';
      return Response.json({ error: message }, { status: 502, headers });
    }
    return Response.json({ invited: true }, { headers });
  } catch (error) {
    console.error('Undangan asisten gagal:', error);
    return Response.json({ error: 'Permintaan undangan gagal.' }, { status: 500, headers });
  }
});
