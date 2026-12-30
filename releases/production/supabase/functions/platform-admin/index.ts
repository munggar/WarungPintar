import { createClient } from 'npm:@supabase/supabase-js@2';
import postgres from 'npm:postgres@3.4.7';
import { guardRequest } from '../_shared/http.ts';

const databaseUrl = Deno.env.get('SUPABASE_DB_URL');
if (!databaseUrl) throw new Error('SUPABASE_DB_URL is not configured.');

const createSqlClient = () => postgres(databaseUrl, {
  prepare: false,
  max: 1,
  connect_timeout: 8,
  idle_timeout: 15,
  max_lifetime: 120,
});
let sql = createSqlClient();
let connectionCheck: Promise<void> | null = null;

function withTimeout<T>(operation: Promise<T>, milliseconds: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    operation,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), milliseconds);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/**
 * Edge Function isolates can be frozen between invocations, leaving a stale
 * TCP socket in a module-scoped postgres.js pool. Probe before DB work and
 * recycle the client once when the previous socket no longer responds.
 */
function ensureDatabaseConnection(): Promise<void> {
  if (connectionCheck) return connectionCheck;

  connectionCheck = (async () => {
    const current = sql;
    try {
      await withTimeout(current`select 1`, 2500, 'Database preflight timed out.');
      return;
    } catch (firstError) {
      console.warn('Admin database connection is stale; recycling client.', firstError instanceof Error ? firstError.message : String(firstError));
      try {
        await withTimeout(current.end({ timeout: 1 }), 1500, 'Closing stale database client timed out.');
      } catch {
        // The old socket may already be unusable. Replace it below regardless.
      }

      if (sql === current) sql = createSqlClient();
      const replacement = sql;
      try {
        await withTimeout(replacement`select 1`, 4000, 'Database reconnect timed out.');
      } catch (retryError) {
        try {
          await withTimeout(replacement.end({ timeout: 1 }), 1500, 'Closing failed database client timed out.');
        } catch {
          // Keep the request failure visible; the next invocation gets a fresh client.
        }
        if (sql === replacement) sql = createSqlClient();
        throw new Error('Database Supabase tidak merespons setelah koneksi dibuat ulang.');
      }
    }
  })().finally(() => {
    connectionCheck = null;
  });

  return connectionCheck;
}

const auth = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {auth:{persistSession:false}}).auth;
Deno.serve(async req => {
  const {headers,response} = guardRequest(req);
  if (response) return response;
  const reply = (value: unknown,status=200) => Response.json(value,{status,headers});
  let requestAction = 'unknown';
  try {
    const token=req.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1];
    if (!token) return reply({error:'Silakan masuk.'},401);
    const {data:{user}}=await auth.getUser(token);
    if (!user) return reply({error:'Sesi tidak valid.'},401);
    const body=await req.json();
    requestAction = typeof body?.action === 'string' ? body.action : 'unknown';
    if(body.action==='grant'){
      await ensureDatabaseConnection();
      if(typeof body.key!=='string'||!/^[A-Za-z0-9+/]{43}=$/.test(body.key)) return reply({error:'Kunci tidak valid.'},400);
      const done=await sql.begin(async tx=>{
        const [store]=await tx`select id from public.stores where id=${body.id} and owner_id=${user.id} for update`;
        if(!store) return false;
        const name='wp-admin-store:'+store.id;
        const [existing]=await tx`select id from vault.secrets where name=${name}`;
        if(existing) await tx`select vault.update_secret(${existing.id}::uuid,${body.key}::text)`;
        else await tx`select vault.create_secret(${body.key}::text,${name}::text)`;
        return true;
      });
      return done?reply({ok:true}):reply({error:'Akses pemilik diperlukan.'},403);
    }
    if (user.app_metadata.platform_admin !== true || !user.email_confirmed_at) return reply({error:'Akses admin diperlukan.'},403);
    if (!['enable','disable','delete'].includes(body.action)) await ensureDatabaseConnection();
    const {action,id,revision,iv,ciphertext}=body;
    if(action==='summary'){
      const [summary]=await sql`select (select count(*) from auth.users)::int as users,(select count(*) from public.stores)::int as stores,(select count(*) from public.store_invites where accepted_at is null and expires_at>now())::int as invites`;
      return reply({...summary,self:user.id});
    }
    if(action==='page'){
      const {collection,page,query=''}=body;
      if(!['users','stores','invites'].includes(collection)||!Number.isSafeInteger(page)||page<1||typeof query!=='string'||query.length>160) return reply({error:'Halaman tidak valid.'},400);
      const result=await sql.begin('isolation level repeatable read read only',async tx=>{
        const source=collection==='users'
          ?tx`select u.id,u.email,u.email_confirmed_at is not null as confirmed,u.banned_until>now() as disabled,m.role,s.name as store,u.created_at from auth.users u left join public.store_members m on m.user_id=u.id left join public.stores s on s.id=m.store_id where strpos(lower(concat_ws(' ',u.email,s.name)),lower(${query}::text))>0`
          :collection==='invites'
          ?tx`select i.id,i.email,s.name as store,i.created_at from public.store_invites i join public.stores s on s.id=i.store_id where accepted_at is null and expires_at>now() and strpos(lower(concat_ws(' ',i.email,s.name)),lower(${query}::text))>0`
          :tx`select id,name from public.stores where strpos(lower(name),lower(${query}::text))>0`;
        const [count]=await tx`select count(*)::int as total from (${source}) r`;
        const current=Math.min(page,Math.max(1,Math.ceil(count.total/20)));
        const order=collection==='stores'?tx`name,id`:tx`created_at desc,id`;
        const rows=await tx`select * from (${source}) r order by ${order} limit 20 offset ${(current-1)*20}`;
        return {rows,total:count.total,page:current};
      });
      return reply(result);
    }
    if (action==='list') return reply({
      users:await sql`select u.id,u.email,u.email_confirmed_at is not null as confirmed,u.banned_until>now() as disabled,m.role,s.name as store from auth.users u left join public.store_members m on m.user_id=u.id left join public.stores s on s.id=m.store_id order by u.created_at desc`,
      invites:await sql`select i.id,i.email,s.name as store from public.store_invites i join public.stores s on s.id=i.store_id where accepted_at is null and expires_at>now()`,
      stores:await sql`select id,name from public.stores order by name`,self:user.id
    });
    if (typeof id!=='string' || !/^[0-9a-f-]{36}$/i.test(id) || id===user.id) return reply({error:'Target tidak valid.'},400);
    if (action==='read') {
      const [row]=await sql`select (select decrypted_secret from vault.decrypted_secrets where name='wp-admin-store:'||store_id::text) as admin_key,revision,iv,ciphertext,recovery_salt,recovery_iv,recovery_wrapped_key from public.store_data where store_id=${id}`;
      return row?reply(row):reply({error:'Belum ada data tersinkron.'},404);
    }
    if (action==='save') {
      if (!Number.isSafeInteger(revision)||typeof ciphertext!=='string'||typeof iv!=='string'||iv.length!==16) return reply({error:'Data tidak valid.'},400);
      const [original]=await sql`select d.iv,d.ciphertext,(select decrypted_secret from vault.decrypted_secrets where name='wp-admin-store:'||d.store_id::text) as vault_key from public.store_data d where d.store_id=${id} and d.revision=${revision}`;
      if(!original) return reply({error:'Data berubah. Buka kembali toko.'},409);
      const bytes=(value:string)=>Uint8Array.from(atob(value),c=>c.charCodeAt(0));
      const key=await crypto.subtle.importKey('raw',bytes(original.vault_key || body.proofKey),'AES-GCM',false,['decrypt']);
      const prices=async (iv:string,cipher:string)=>{
        const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes(iv)},key,bytes(cipher));
        const data=JSON.parse(new TextDecoder().decode(plain));
        return JSON.stringify(data.products.map((p:{id:string,hargaBeli:number,hargaJual:number})=>[p.id,p.hargaBeli,p.hargaJual]).sort((a:unknown[],b:unknown[])=>String(a[0]).localeCompare(String(b[0]))));
      };
      if(await prices(original.iv,original.ciphertext)!==await prices(iv,ciphertext)) return reply({error:'Admin tidak dapat mengubah harga produk.'},403);
      const rows=await sql`update public.store_data set ciphertext=${ciphertext},iv=${iv},revision=revision+1,updated_at=now(),updated_by=${user.id} where store_id=${id} and revision=${revision} returning revision`;
      return rows.length?reply(rows[0]):reply({error:'Data toko berubah. Buka kembali transaksi.'},409);
    }
    if(action==='revoke') {
      const revoked=await sql`delete from public.store_invites where id=${id} and accepted_at is null returning id`;
      if(!revoked.length) return reply({error:'Undangan sudah diproses. Muat ulang daftar.'},409);
    }
    else if(action==='remove') await sql.begin(async tx=>{
      const [m]=await tx`select store_id from public.store_members where user_id=${id} and role='assistant' for update`;
      if(!m) throw Error();
      await tx`delete from public.key_envelopes where user_id=${id} and store_id=${m.store_id}`;
      await tx`delete from public.store_invites where store_id=${m.store_id} and lower(email)=(select lower(email) from auth.users where id=${id})`;
      await tx`delete from public.store_members where user_id=${id} and role='assistant'`;
    });
    else if (['enable','disable','delete'].includes(action)) {
      const result=action==='delete'?await auth.admin.deleteUser(id):await auth.admin.updateUserById(id,{ban_duration:action==='disable'?'876000h':'none'});
      if(result.error) return reply({error:'Supabase menolak perubahan akun. Periksa kepemilikan data dan berkas.'},409);
    } else return reply({error:'Aksi tidak dikenal.'},400);
    return reply({ok:true});
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('platform-admin request failed', { action: requestAction, message });
    const databaseUnavailable = /database supabase tidak merespons/i.test(message);
    return databaseUnavailable
      ? reply({error:'Database admin sedang tidak merespons. Silakan coba lagi.'},503)
      : reply({error:'Permintaan admin gagal.'},400);
  }
});
