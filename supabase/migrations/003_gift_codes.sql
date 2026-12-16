-- Applied to the live project as "gift_codes".
-- Gift codes: each one makes one kitchen free for good (comp), using Meal Matey's AI key.
-- Create one:  insert into public.gift_codes(code, note) values ('ABCD2345', 'Who it is for');
create table public.gift_codes (
  code text primary key check (code ~ '^[A-Z0-9]{8}$'),
  note text,
  created_at timestamptz not null default now(),
  redeemed_household uuid references public.households(id) on delete set null,
  redeemed_at timestamptz
);
alter table public.gift_codes enable row level security;
revoke all on public.gift_codes from anon, authenticated;

create or replace function public.redeem_gift(p_code text)
returns text language plpgsql security definer set search_path = public as $$
declare hid uuid; hname text; c text := upper(regexp_replace(coalesce(p_code,''), '[^A-Za-z0-9]', '', 'g'));
begin
  select m.household_id, h.name into hid, hname from public.members m join public.households h on h.id = m.household_id
    where m.user_id = auth.uid() order by m.created_at nulls last limit 1;
  if hid is null then raise exception 'no kitchen yet'; end if;
  perform 1 from public.gift_codes where code = c and redeemed_at is null for update;
  if not found then raise exception 'gift code not valid'; end if;
  update public.gift_codes set redeemed_household = hid, redeemed_at = now() where code = c;
  update public.households set comp = true where id = hid;
  return hname;
end $$;
revoke all on function public.redeem_gift(text) from public, anon;
grant execute on function public.redeem_gift(text) to authenticated;
