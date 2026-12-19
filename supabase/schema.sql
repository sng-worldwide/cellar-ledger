-- Cellar Ledger database setup.
-- Paste all of this into Supabase: SQL Editor > New query > Run.
-- Before running, replace YOUR-EMAIL@example.com at the bottom with the email you will sign in with.

-- Who may use the app. Add a row here for each friend you invite.
create table if not exists public.allowed_emails (
  email text primary key check (email = lower(email))
);
alter table public.allowed_emails enable row level security;
-- No policies: only you, in the Supabase dashboard, can read or change this list.

create or replace function public.is_invited()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.allowed_emails where email = lower(auth.jwt() ->> 'email'));
$$;

-- Every cellar, bottle and settings record, one row each, private to its owner.
create table if not exists public.items (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  kind text not null check (kind in ('cellars', 'bottles', 'settings')),
  id text not null,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, kind, id)
);
alter table public.items enable row level security;
drop policy if exists "own items" on public.items;
create policy "own items" on public.items for all to authenticated
  using (user_id = auth.uid() and public.is_invited())
  with check (user_id = auth.uid() and public.is_invited());

-- Claude usage per person per day, to cap spending and let you see costs.
create table if not exists public.usage (
  user_id uuid not null references auth.users on delete cascade,
  day date not null default current_date,
  calls int not null default 0,
  input_tokens bigint not null default 0,
  output_tokens bigint not null default 0,
  searches int not null default 0,
  primary key (user_id, day)
);
alter table public.usage enable row level security;
drop policy if exists "read own usage" on public.usage;
create policy "read own usage" on public.usage for select to authenticated using (user_id = auth.uid());

-- Called by the server function before each Claude request.
-- Change 150 to raise or lower the daily limit per person.
create or replace function public.claim_call()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  if auth.uid() is null or not public.is_invited() then
    return jsonb_build_object('ok', false, 'reason', 'not_invited');
  end if;
  insert into public.usage (user_id, day, calls) values (auth.uid(), current_date, 1)
  on conflict (user_id, day) do update set calls = public.usage.calls + 1
  returning calls into n;
  if n > 150 then
    return jsonb_build_object('ok', false, 'reason', 'daily_limit');
  end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.record_usage(p_input bigint, p_output bigint, p_searches int)
returns void language sql security definer set search_path = '' as $$
  update public.usage
     set input_tokens = input_tokens + greatest(p_input, 0),
         output_tokens = output_tokens + greatest(p_output, 0),
         searches = searches + greatest(p_searches, 0)
   where user_id = auth.uid() and day = current_date;
$$;

-- Label photos, in a private bucket. Each person can only reach their own folder.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('labels', 'labels', false, 5242880, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;

drop policy if exists "own label photos" on storage.objects;
create policy "own label photos" on storage.objects for all to authenticated
  using (bucket_id = 'labels' and (storage.foldername(name))[1] = auth.uid()::text and public.is_invited())
  with check (bucket_id = 'labels' and (storage.foldername(name))[1] = auth.uid()::text and public.is_invited());

-- A readable usage summary for you: Table Editor > usage_summary (or run: select * from usage_summary;)
create or replace view public.usage_summary with (security_invoker = true) as
select u.email, s.day, s.calls, s.searches, s.input_tokens, s.output_tokens
from public.usage s join auth.users u on u.id = s.user_id
order by s.day desc, u.email;
revoke all on public.usage_summary from anon, authenticated;

-- Newer Supabase projects don't give signed-in users table access automatically, so grant it here.
grant select, insert, update, delete on public.items to authenticated;
grant select on public.usage to authenticated;
grant execute on function public.is_invited(), public.claim_call(), public.record_usage(bigint, bigint, int) to authenticated;

-- Invite yourself. To invite a friend later, run the same line with their email.
insert into public.allowed_emails (email) values (lower('YOUR-EMAIL@example.com'))
on conflict do nothing;
