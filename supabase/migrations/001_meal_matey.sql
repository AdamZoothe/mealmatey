-- Meal Matey: households, members, the app's documents, and AI usage.

create table public.households (
  id uuid primary key default gen_random_uuid(),
  name text not null default 'My kitchen',
  invite_code text not null unique default upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6)),
  comp boolean not null default false,              -- free for life (family, close friends)
  plan text not null default 'trial',               -- trial | active | past_due | cancelled
  trial_ends timestamptz not null default now() + interval '30 days',
  stripe_customer_id text,
  created_at timestamptz not null default now()
);

create table public.members (
  household_id uuid not null references public.households(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'member',              -- owner | member
  created_at timestamptz not null default now(),
  primary key (household_id, user_id)
);
create index members_user_idx on public.members(user_id);

create table public.docs (
  household_id uuid not null references public.households(id) on delete cascade,
  path text not null,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (household_id, path)
);

create table public.ai_usage (
  id bigserial primary key,
  household_id uuid not null references public.households(id) on delete cascade,
  user_id uuid,
  kind text,
  model text,
  input_tokens int,
  output_tokens int,
  created_at timestamptz not null default now()
);
create index ai_usage_household_time_idx on public.ai_usage(household_id, created_at desc);

-- Which households the signed-in person belongs to (security definer avoids RLS recursion).
create or replace function public.my_household_ids()
returns setof uuid language sql stable security definer set search_path = public as $$
  select household_id from public.members where user_id = auth.uid()
$$;

alter table public.households enable row level security;
alter table public.members enable row level security;
alter table public.docs enable row level security;
alter table public.ai_usage enable row level security;

create policy "members read their households" on public.households
  for select using (id in (select public.my_household_ids()));
create policy "owners rename their household" on public.households
  for update using (id in (select household_id from public.members where user_id = auth.uid() and role = 'owner'))
  with check (id in (select household_id from public.members where user_id = auth.uid() and role = 'owner'));

create policy "see fellow members" on public.members
  for select using (household_id in (select public.my_household_ids()));
create policy "leave a household" on public.members
  for delete using (user_id = auth.uid());

create policy "household reads docs" on public.docs
  for select using (household_id in (select public.my_household_ids()));
create policy "household writes docs" on public.docs
  for insert with check (household_id in (select public.my_household_ids()));
create policy "household updates docs" on public.docs
  for update using (household_id in (select public.my_household_ids()))
  with check (household_id in (select public.my_household_ids()));
create policy "household deletes docs" on public.docs
  for delete using (household_id in (select public.my_household_ids()));

create policy "household sees its usage" on public.ai_usage
  for select using (household_id in (select public.my_household_ids()));

-- Plan, trial and billing fields are only changed by the server.
revoke insert, update, delete on public.households from authenticated, anon;
grant update (name) on public.households to authenticated;
revoke insert, update on public.members from authenticated, anon;
revoke insert, update, delete on public.ai_usage from authenticated, anon;

create or replace function public.create_household(p_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare hid uuid;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if exists (select 1 from public.members where user_id = auth.uid()) then
    select household_id into hid from public.members where user_id = auth.uid() limit 1;
    return hid;
  end if;
  insert into public.households(name) values (coalesce(nullif(trim(p_name), ''), 'My kitchen')) returning id into hid;
  insert into public.members(household_id, user_id, role) values (hid, auth.uid(), 'owner');
  return hid;
end $$;

create or replace function public.join_household(p_code text)
returns uuid language plpgsql security definer set search_path = public as $$
declare hid uuid;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select id into hid from public.households where invite_code = upper(trim(p_code));
  if hid is null then raise exception 'no kitchen with that code'; end if;
  insert into public.members(household_id, user_id, role)
    values (hid, auth.uid(), case when exists (select 1 from public.members where household_id = hid) then 'member' else 'owner' end)
    on conflict do nothing;
  return hid;
end $$;

revoke all on function public.create_household(text) from public, anon;
revoke all on function public.join_household(text) from public, anon;
grant execute on function public.create_household(text) to authenticated;
grant execute on function public.join_household(text) to authenticated;
revoke all on function public.my_household_ids() from public, anon;
grant execute on function public.my_household_ids() to authenticated;

-- Live sync between devices in the same kitchen.
alter publication supabase_realtime add table public.docs;
