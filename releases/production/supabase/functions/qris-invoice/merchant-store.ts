import postgres from 'npm:postgres@3.4.7';

// Only the Edge Function's database connection can access the private mapping.
const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, {
  prepare: false, max: 1, idle_timeout: 10, connect_timeout: 5,
});

export async function storeMemberRole(storeId: string, userId: string) {
  const [member] = await sql`select role from public.store_members
    where store_id = ${storeId} and user_id = ${userId}`;
  return member?.role as string | undefined;
}

export async function storeName(storeId: string) {
  const [store] = await sql`select name from public.stores where id = ${storeId}`;
  return store?.name as string | undefined;
}

export async function currentVersion(storeId: string) {
  const [row] = await sql`select id from private.qris_merchants where store_id = ${storeId} and active`;
  return row?.id as string | undefined;
}

export async function merchantKeys(storeId: string, version: string) {
  const [row] = await sql`select s.decrypted_secret from private.qris_merchants m
    join vault.decrypted_secrets s on s.id = m.secret_id
    where m.store_id = ${storeId} and m.id = ${version}`;
  return row ? JSON.parse(row.decrypted_secret) : null;
}

export async function saveMerchant(storeId: string, userId: string, keys: { environment: string; serverKey: string; signatureSecret: string }) {
  return await sql.begin(async tx => {
    // Serialize concurrent edits and check ownership again at the point of writing.
    const [owner] = await tx`select s.id from public.stores s join public.store_members m on m.store_id = s.id
      where s.id = ${storeId} and m.user_id = ${userId} and m.role = 'owner' for update of s, m`;
    if (!owner) return false;
    const previous = await tx`select s.decrypted_secret from private.qris_merchants m
      join vault.decrypted_secrets s on s.id = m.secret_id where m.store_id = ${storeId} and m.active`;
    const secret = JSON.stringify(keys);
    if (previous[0]?.decrypted_secret === secret) return true;
    await tx`update private.qris_merchants set active = false where store_id = ${storeId} and active`;
    await tx`insert into private.qris_merchants(store_id, secret_id)
      values (${storeId}, vault.create_secret(${secret}::text))`;
    return true;
  });
}
