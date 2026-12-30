create extension if not exists supabase_vault with schema vault;

create table private.qris_merchants (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  secret_id uuid not null unique references vault.secrets(id),
  active boolean not null default true,
  unique (store_id, id)
);
create unique index qris_one_active_merchant on private.qris_merchants(store_id) where active;
alter table private.qris_merchants enable row level security;
revoke all on private.qris_merchants from public, anon, authenticated, service_role;

-- Existing invoices keep using their original per-store deployment secret.
alter table public.qris_invoices add column merchant_version uuid,
  add foreign key (store_id, merchant_version) references private.qris_merchants(store_id, id)
  deferrable initially deferred;

create function private.delete_qris_merchant_secret() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from vault.secrets where id = old.secret_id;
  return old;
end;
$$;
revoke all on function private.delete_qris_merchant_secret() from public, anon, authenticated, service_role;
create trigger delete_qris_merchant_secret after delete on private.qris_merchants
  for each row execute function private.delete_qris_merchant_secret();
