import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.121.0';
import { guardRequest, readPayload } from '../_shared/http.ts';

Deno.serve(async (request) => {
  const { headers, response } = guardRequest(request);
  if (response) return response;
  const url = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const authorization = request.headers.get('Authorization');
  if (!url || !anonKey || !serviceKey || !authorization) {
    return Response.json({ error: 'Fungsi akses asisten belum dikonfigurasi atau sesi tidak ada.' }, { status: 401, headers: headers });
  }

  try {
    const { action, user_id: targetId } = await readPayload(request);
    if (!['list', 'remove'].includes(action)) {
      return Response.json({ error: 'Aksi anggota tidak valid.' }, { status: 400, headers: headers });
    }
    const callerClient = createClient(url, anonKey, { global: { headers: { Authorization: authorization } } });
    const { data: { user }, error: userError } = await callerClient.auth.getUser();
    if (userError || !user) return Response.json({ error: 'Sesi login tidak valid.' }, { status: 401, headers: headers });

    const admin = createClient(url, serviceKey, { auth: { persistSession: false } });
    const { data: owners, error: ownerError } = await admin.from('store_members')
      .select('store_id').eq('user_id', user.id).eq('role', 'owner').limit(1);
    if (ownerError) throw ownerError;
    if (!owners?.length) return Response.json({ error: 'Hanya pemilik yang dapat mengelola asisten.' }, { status: 403, headers: headers });
    const storeId = owners[0].store_id;

    if (action === 'remove') {
      if (!targetId || targetId === user.id) return Response.json({ error: 'Asisten tidak valid.' }, { status: 400, headers: headers });
      const { data: target, error: targetError } = await admin.from('store_members').select('user_id')
        .eq('store_id', storeId).eq('user_id', targetId).eq('role', 'assistant').maybeSingle();
      if (targetError) throw targetError;
      if (!target) return Response.json({ error: 'Asisten tidak ditemukan.' }, { status: 404, headers: headers });
      const { data: removed, error: removeError } = await admin.rpc('remove_store_assistant', { target_store: storeId, target_user: targetId });
      if (removeError) throw removeError;
      if (!removed) return Response.json({ error: 'Asisten tidak ditemukan.' }, { status: 404, headers });
      return Response.json({ removed: true }, { headers: headers });
    }

    const { data: assistants, error: listError } = await admin.from('store_members')
      .select('user_id, joined_at').eq('store_id', storeId).eq('role', 'assistant');
    if (listError) throw listError;
    const records = await Promise.all((assistants || []).map(async (assistant) => {
      const { data, error } = await admin.auth.admin.getUserById(assistant.user_id);
      if (error) throw error;
      return { user_id: assistant.user_id, email: data.user.email, joined_at: assistant.joined_at };
    }));
    return Response.json({ assistants: records }, { headers: headers });
  } catch (error) {
    console.error('Pengelolaan asisten gagal:', error);
    return Response.json({ error: 'Permintaan pengelolaan asisten gagal.' }, { status: 500, headers: headers });
  }
});
