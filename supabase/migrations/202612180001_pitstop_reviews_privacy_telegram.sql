-- PITSTOP MX additions: moderated buyer reviews, consent audit and Telegram status notifications.
-- Run in Supabase SQL Editor after reviewing the deployed project's existing schema.

create table if not exists public.pitstop_reviews (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  bike_id text not null,
  bike_title text not null,
  rating smallint not null check (rating between 1 and 5),
  review_text text not null check (char_length(review_text) between 5 and 3000),
  photo_path text,
  publish_consent_at timestamptz not null,
  status text not null default 'pending' check (status in ('pending','published','rejected')),
  moderated_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists pitstop_reviews_public_idx
  on public.pitstop_reviews (status, created_at desc);
create index if not exists pitstop_reviews_user_idx
  on public.pitstop_reviews (user_id, created_at desc);

alter table public.pitstop_reviews enable row level security;
grant select on public.pitstop_reviews to anon, authenticated;
grant insert on public.pitstop_reviews to authenticated;
grant update on public.pitstop_reviews to authenticated;

drop policy if exists "Public can read published PITSTOP reviews" on public.pitstop_reviews;
create policy "Public can read published PITSTOP reviews"
  on public.pitstop_reviews for select to anon, authenticated
  using (status = 'published');

drop policy if exists "Admins can read all PITSTOP reviews" on public.pitstop_reviews;
create policy "Admins can read all PITSTOP reviews"
  on public.pitstop_reviews for select to authenticated
  using (public.is_pitstop_admin());

drop policy if exists "Users can submit own PITSTOP reviews" on public.pitstop_reviews;
create policy "Users can submit own PITSTOP reviews"
  on public.pitstop_reviews for insert to authenticated
  with check (
    auth.uid() = user_id
    and status = 'pending'
    and publish_consent_at is not null
  );

drop policy if exists "Admins can moderate PITSTOP reviews" on public.pitstop_reviews;
create policy "Admins can moderate PITSTOP reviews"
  on public.pitstop_reviews for update to authenticated
  using (public.is_pitstop_admin())
  with check (public.is_pitstop_admin());

-- Keep a separate audit trail of consents; no consent is bundled with marketing.
create table if not exists public.pitstop_privacy_consents (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  purpose text not null check (char_length(purpose) between 1 and 80),
  policy_version text not null,
  consented_at timestamptz not null default now(),
  context jsonb not null default '{}'::jsonb
);
create index if not exists pitstop_privacy_consents_user_idx
  on public.pitstop_privacy_consents (user_id, consented_at desc);
alter table public.pitstop_privacy_consents enable row level security;
grant insert, select on public.pitstop_privacy_consents to authenticated;
drop policy if exists "Users can write their own privacy consent" on public.pitstop_privacy_consents;
create policy "Users can write their own privacy consent"
  on public.pitstop_privacy_consents for insert to authenticated
  with check (auth.uid() = user_id);
drop policy if exists "Users can read their own privacy consent" on public.pitstop_privacy_consents;
create policy "Users can read their own privacy consent"
  on public.pitstop_privacy_consents for select to authenticated
  using (auth.uid() = user_id);
drop policy if exists "Admins can read privacy consent audit" on public.pitstop_privacy_consents;
create policy "Admins can read privacy consent audit"
  on public.pitstop_privacy_consents for select to authenticated
  using (public.is_pitstop_admin());

-- The review bucket is public-read so moderated review photos can be rendered on the catalogue.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('pitstop-review-photos', 'pitstop-review-photos', true, 5242880, array['image/jpeg','image/png','image/webp'])
on conflict (id) do update set public = true, file_size_limit = 5242880,
  allowed_mime_types = array['image/jpeg','image/png','image/webp'];

drop policy if exists "Anyone can read PITSTOP review photos" on storage.objects;
create policy "Anyone can read PITSTOP review photos"
  on storage.objects for select to anon, authenticated
  using (bucket_id = 'pitstop-review-photos');
drop policy if exists "Users can upload own PITSTOP review photos" on storage.objects;
create policy "Users can upload own PITSTOP review photos"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'pitstop-review-photos'
    and (storage.foldername(name))[1] = auth.uid()::text
  );
drop policy if exists "Users can delete own PITSTOP review photos" on storage.objects;
create policy "Users can delete own PITSTOP review photos"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'pitstop-review-photos'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

-- Durable queue for status-change messages. The Edge Function drains it with service_role.
create table if not exists public.pitstop_telegram_notification_queue (
  id bigint generated always as identity primary key,
  order_id text not null,
  user_id uuid,
  order_status text not null,
  order_type text not null default 'booking',
  bike_title text,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  attempts integer not null default 0,
  last_error text
);
create index if not exists pitstop_tg_queue_unsent_idx
  on public.pitstop_telegram_notification_queue (created_at)
  where sent_at is null;
alter table public.pitstop_telegram_notification_queue enable row level security;
revoke all on public.pitstop_telegram_notification_queue from anon, authenticated;
grant all on public.pitstop_telegram_notification_queue to service_role;

create or replace function public.enqueue_pitstop_telegram_order_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  status_changed boolean := false;
begin
  if tg_op = 'INSERT' then
    status_changed := true;
  elsif tg_op = 'UPDATE' then
    status_changed := coalesce(new.payload->>'orderStatus', '') <> coalesce(old.payload->>'orderStatus', '');
  end if;
  if status_changed
     and new.owner_user_id is not null
     and coalesce(new.payload->>'orderStatus', '') <> '' then
    insert into public.pitstop_telegram_notification_queue
      (order_id, user_id, order_status, order_type, bike_title)
    values (
      new.id::text,
      new.owner_user_id,
      new.payload->>'orderStatus',
      coalesce(new.order_type, new.payload->>'type', 'booking'),
      coalesce(new.payload->>'bikeTitle', 'Заявка PITSTOP MX')
    );
  end if;
  return new;
end;
$$;

drop trigger if exists pitstop_order_status_telegram_notify on public.pitstop_orders;
create trigger pitstop_order_status_telegram_notify
after insert or update of payload on public.pitstop_orders
for each row execute function public.enqueue_pitstop_telegram_order_change();

-- The function uses a configurable public PDF URL in the purchase-email Edge Function;
-- upload docs/PITSTOP-MX-quick-start.pdf to a public Supabase Storage bucket or another HTTPS location.


-- Idempotency/audit record for purchase congratulations; only Edge Functions can access it.
create table if not exists public.pitstop_purchase_email_log (
  order_id text primary key,
  recipient text not null,
  status text not null default 'processing' check (status in ('processing','sent','failed')),
  provider_message_id text,
  last_error text,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
alter table public.pitstop_purchase_email_log enable row level security;
revoke all on public.pitstop_purchase_email_log from anon, authenticated;
grant all on public.pitstop_purchase_email_log to service_role;
