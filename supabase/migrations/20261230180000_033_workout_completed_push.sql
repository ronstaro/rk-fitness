-- ============================================================
-- R.K Fitness — 033: push to admins when a trainee completes a workout
-- ============================================================
-- When a workout_logs row goes from in_progress to completed:
--   1. an AFTER UPDATE trigger writes one event to private.notification_events
--      (unique per workout, so a workout can never notify twice);
--   2. the same trigger queues one HTTP call (pg_net, sent after COMMIT) to
--      the push-dispatch Edge Function with only the event id;
--   3. push-dispatch claims the event, decides whether to send (the
--      training types filter lives there, default: online only), sends the
--      notification to the business admins' devices and records the result.
--
-- Safety:
--   * Completing a workout can never fail because of this: every step in the
--     trigger is wrapped, and a problem only skips the notification.
--   * If the transaction rolls back, pg_net sends nothing.
--   * The URL and a random shared secret live in Vault. The secret is
--     generated here, inside the database; nobody has to copy it anywhere.
--   * The event table is in schema private with RLS on and no grants. The
--     Edge Function only gets four narrow service_role functions.
--   * No existing table, policy, function or row is changed.

begin;

create extension if not exists pg_net with schema extensions;

create table private.notification_events (
  id uuid primary key default gen_random_uuid(),
  event_type text not null check (event_type in ('workout_completed')),
  entity_id uuid not null,
  owner_id uuid not null,
  status text not null default 'pending'
    check (status in ('pending', 'sending', 'sent', 'skipped', 'failed')),
  attempts integer not null default 0 check (attempts >= 0),
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  finished_at timestamptz,
  result jsonb,
  constraint notification_events_once unique (event_type, entity_id)
);

comment on table private.notification_events is
  'Outbox for push notifications. One row per event and entity; written by triggers, processed by the push-dispatch Edge Function.';

create index notification_events_open_idx
  on private.notification_events (created_at)
  where status in ('pending', 'sending');

alter table private.notification_events enable row level security;
revoke all on private.notification_events from public, anon, authenticated, service_role;

-- Vault entries used by the trigger. Created only if missing, so re-running
-- the migration never rotates the secret.
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'push_dispatch_url') then
    perform vault.create_secret(
      'https://zvnekifaklymgfvfnphh.supabase.co/functions/v1/push-dispatch',
      'push_dispatch_url',
      'push-dispatch Edge Function URL, called by the workout_completed trigger'
    );
  end if;
  if not exists (select 1 from vault.secrets where name = 'push_dispatch_secret') then
    perform vault.create_secret(
      replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
      'push_dispatch_secret',
      'Shared secret between the workout_completed trigger and push-dispatch'
    );
  end if;
end;
$$;

create or replace function private.enqueue_workout_completed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_id uuid;
  v_url text;
  v_secret text;
begin
  begin
    insert into private.notification_events (event_type, entity_id, owner_id)
    values ('workout_completed', new.id, new.owner_id)
    on conflict on constraint notification_events_once do nothing
    returning id into v_event_id;

    if v_event_id is null then
      return null;
    end if;

    select decrypted_secret into v_url from vault.decrypted_secrets where name = 'push_dispatch_url';
    select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'push_dispatch_secret';
    if v_url is null or v_secret is null then
      return null;
    end if;

    perform net.http_post(
      url := v_url,
      body := jsonb_build_object('event_id', v_event_id),
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-dispatch-secret', v_secret),
      timeout_milliseconds := 5000
    );
  exception when others then
    -- Never block completing a workout. The event (if written) is rolled
    -- back with this block; the workout update itself goes on.
    raise warning 'workout_completed notification skipped (%)', sqlstate;
  end;
  return null;
end;
$$;

revoke all on function private.enqueue_workout_completed() from public, anon, authenticated, service_role;

create trigger workout_logs_notify_completed
  after update of status on public.workout_logs
  for each row
  when (old.status = 'in_progress' and new.status = 'completed')
  execute function private.enqueue_workout_completed();

-- ---------- Server side: service_role only ----------

-- True when the header value matches the Vault secret.
create or replace function public.push_dispatch_secret_ok(p_secret text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(p_secret, '') <> ''
     and exists (
       select 1 from vault.decrypted_secrets
       where name = 'push_dispatch_secret' and decrypted_secret = p_secret
     );
$$;

-- Atomically moves the requested event, plus any event left pending or stuck
-- for over two minutes (at most 10, at most 3 attempts each), to 'sending',
-- and returns what the sender needs. A second caller gets nothing for the
-- same event.
create or replace function public.claim_notification_events(p_event_id uuid default null)
returns table (
  event_id uuid,
  event_type text,
  entity_id uuid,
  owner_id uuid,
  attempts integer,
  trainee_first_name text,
  training_type text
)
language sql
security definer
set search_path = ''
as $$
  with picked as (
    select event.id
    from private.notification_events as event
    where event.attempts < 3
      and (
        (event.id = p_event_id and event.status = 'pending')
        or (event.status = 'pending' and event.created_at < now() - interval '2 minutes')
        or (event.status = 'sending' and event.claimed_at < now() - interval '2 minutes')
      )
    order by event.created_at
    limit 10
    for update skip locked
  ),
  claimed as (
    update private.notification_events as event
    set status = 'sending', attempts = event.attempts + 1, claimed_at = now()
    from picked
    where event.id = picked.id
    returning event.id, event.event_type, event.entity_id, event.owner_id, event.attempts
  )
  select claimed.id, claimed.event_type, claimed.entity_id, claimed.owner_id, claimed.attempts,
         split_part(btrim(trainee.full_name), ' ', 1),
         trainee.training_type
  from claimed
  left join public.workout_logs as log
    on log.id = claimed.entity_id and log.owner_id = claimed.owner_id
  left join public.trainees as trainee
    on trainee.id = log.trainee_id and trainee.owner_id = log.owner_id;
$$;

-- Active devices of every active admin of one business.
create or replace function public.push_targets_for_owner(p_owner_id uuid)
returns table (id uuid, endpoint text, p256dh text, auth_secret text)
language sql
stable
security definer
set search_path = ''
as $$
  select subscription.id, subscription.endpoint, subscription.p256dh, subscription.auth_secret
  from public.push_subscriptions as subscription
  join public.business_admins as membership
    on membership.member_id = subscription.member_id
   and membership.business_owner_id = subscription.owner_id
   and membership.is_active = true
  join public.profiles as profile
    on profile.id = subscription.member_id
   and profile.role = 'admin'
  where subscription.owner_id = p_owner_id
    and subscription.revoked_at is null;
$$;

-- Final state of a claimed event. Only a 'sending' event can be finished.
create or replace function public.finish_notification_event(p_event_id uuid, p_status text, p_result jsonb default null)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if p_status not in ('sent', 'skipped', 'failed', 'pending') then
    raise exception using errcode = 'P0001', message = 'Invalid notification status';
  end if;

  update private.notification_events
  set status = p_status,
      finished_at = case when p_status = 'pending' then null else now() end,
      result = p_result
  where id = p_event_id and status = 'sending';

  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;

revoke all on function public.push_dispatch_secret_ok(text) from public, anon, authenticated;
revoke all on function public.claim_notification_events(uuid) from public, anon, authenticated;
revoke all on function public.push_targets_for_owner(uuid) from public, anon, authenticated;
revoke all on function public.finish_notification_event(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.push_dispatch_secret_ok(text) to service_role;
grant execute on function public.claim_notification_events(uuid) to service_role;
grant execute on function public.push_targets_for_owner(uuid) to service_role;
grant execute on function public.finish_notification_event(uuid, text, jsonb) to service_role;

commit;
