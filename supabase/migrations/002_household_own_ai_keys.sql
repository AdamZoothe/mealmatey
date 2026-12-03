-- Applied to the live project as "household_own_ai_keys".
-- Each kitchen can bring its own AI key (Anthropic, OpenAI or Google), stored encrypted in Supabase Vault.
-- Only the service role (the edge function) can store, read or remove keys; the app sees provider + last 4 only.
create table public.household_ai (
  household_id uuid primary key references public.households(id) on delete cascade,
  provider text not null check (provider in ('anthropic','openai','google')),
  hint text not null,
  vault_id uuid not null,
  updated_at timestamptz not null default now()
);
alter table public.household_ai enable row level security;
revoke all on public.household_ai from anon, authenticated;

create or replace function public.set_household_ai(p_household uuid, p_provider text, p_key text)
returns void language plpgsql security definer set search_path = public, vault as $$
declare vid uuid;
begin
  select vault_id into vid from public.household_ai where household_id = p_household;
  if vid is null then
    vid := vault.create_secret(p_key, 'household_ai_' || p_household::text, 'Meal Matey kitchen AI key');
  else
    perform vault.update_secret(vid, p_key);
  end if;
  insert into public.household_ai(household_id, provider, hint, vault_id)
    values (p_household, p_provider, right(p_key, 4), vid)
    on conflict (household_id) do update set provider = excluded.provider, hint = excluded.hint, vault_id = excluded.vault_id, updated_at = now();
end $$;

create or replace function public.get_household_ai(p_household uuid)
returns table(provider text, api_key text) language sql stable security definer set search_path = public, vault as $$
  select a.provider, s.decrypted_secret
  from public.household_ai a join vault.decrypted_secrets s on s.id = a.vault_id
  where a.household_id = p_household
$$;

create or replace function public.clear_household_ai(p_household uuid)
returns void language plpgsql security definer set search_path = public, vault as $$
declare vid uuid;
begin
  select vault_id into vid from public.household_ai where household_id = p_household;
  delete from public.household_ai where household_id = p_household;
  if vid is not null then delete from vault.secrets where id = vid; end if;
end $$;

revoke all on function public.set_household_ai(uuid, text, text) from public, anon, authenticated;
revoke all on function public.get_household_ai(uuid) from public, anon, authenticated;
revoke all on function public.clear_household_ai(uuid) from public, anon, authenticated;
grant execute on function public.set_household_ai(uuid, text, text) to service_role;
grant execute on function public.get_household_ai(uuid) to service_role;
grant execute on function public.clear_household_ai(uuid) to service_role;
