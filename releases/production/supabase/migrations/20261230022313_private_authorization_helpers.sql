begin;
create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated, service_role;
alter function public.is_store_member(uuid) set schema private;
alter function public.is_store_owner(uuid) set schema private;
create or replace function public.guard_store_data_update()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    if new.revision <> 1 then raise exception 'Initial revision must be 1'; end if;
    if auth.uid() is not null and not private.is_store_owner(new.store_id) then
      raise exception 'Only the owner can initialize store data' using errcode = '42501';
    end if;
  else
    if new.store_id <> old.store_id or new.revision <> old.revision + 1 then
      raise exception 'Invalid store or revision';
    end if;
    if (new.recovery_salt, new.recovery_iv, new.recovery_wrapped_key)
      is distinct from (old.recovery_salt, old.recovery_iv, old.recovery_wrapped_key)
      and auth.uid() is not null and not private.is_store_owner(old.store_id) then
      raise exception 'Only the owner can update recovery metadata' using errcode = '42501';
    end if;
  end if;
  if octet_length(new.ciphertext) > 20971520 or length(new.iv) > 64
    or length(new.recovery_salt) > 128 or length(new.recovery_iv) > 64
    or length(new.recovery_wrapped_key) > 1024 then raise exception 'Store payload exceeds limits'; end if;
  return new;
end;
$$;
commit;
