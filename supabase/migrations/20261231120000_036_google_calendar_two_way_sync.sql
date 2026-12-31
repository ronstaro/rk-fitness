begin;

-- 036: Google Calendar two-way sync (stage 2). Requires 035.
--
-- Model: level-triggered reconciliation, no trigger on training_sessions.
-- Every run of the gcal-sync Edge Function computes the wanted Google event
-- of each upcoming session and compares it with the last synced snapshot and
-- with Google. So any write path (schedule form, approve RPC, hard delete,
-- trainee deletion, manual SQL) is picked up the same way, and a failed run
-- loses nothing: the next run recomputes.
--
-- Safety:
--   * Off until the owner turns it on (sync_enabled) and picks a calendar.
--   * The app only creates, changes or deletes events it created itself:
--     event id "rk" + session uuid, marked rk_app=1. Roni's other events are
--     never written.
--   * A deletion in Google never deletes a session; the link is marked and
--     shown in Settings.
--   * Time changes from Google are applied only if the session did not change
--     meanwhile (updated_at guard) and do not overlap another session.
--   * Links have no foreign key on purpose: they survive a hard delete of the
--     session, so its event can be removed.

alter table private.google_calendar_connections
  add column if not exists sync_enabled boolean not null default false,
  add column if not exists target_calendar_id text,
  add column if not exists home_calendar_id text,
  add column if not exists sync_lease_until timestamptz,
  add column if not exists last_sync_run_at timestamptz,
  add column if not exists last_sync_result jsonb;

create table private.gcal_event_links (
  session_id        uuid primary key,
  business_owner_id uuid not null references public.profiles(id) on delete cascade,
  calendar_id       text not null,
  event_id          text not null,
  etag              text,
  snapshot          jsonb not null,
  status            text not null default 'active',
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint gcal_event_links_event_once unique (calendar_id, event_id),
  constraint gcal_event_links_status_check check (status in ('active', 'deleted_in_google'))
);

comment on table private.gcal_event_links is
  'One Google event per training session created by the app. snapshot = the event fields as last agreed between the app and Google.';

create index gcal_event_links_owner_idx on private.gcal_event_links (business_owner_id);

create trigger gcal_event_links_updated_at
  before update on private.gcal_event_links
  for each row execute function public.set_updated_at();

alter table private.gcal_event_links enable row level security;
revoke all on private.gcal_event_links from public, anon, authenticated, service_role;

-- Clearing calendars or disconnecting also stops the sync.
create or replace function public.gcal_set_calendars(p_business_owner_id uuid, p_calendars jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update private.google_calendar_connections
  set calendars = p_calendars,
      target_calendar_id = case when p_calendars @> jsonb_build_array(jsonb_build_object('id', target_calendar_id)) then target_calendar_id end,
      home_calendar_id = case when p_calendars @> jsonb_build_array(jsonb_build_object('id', home_calendar_id)) then home_calendar_id end
  where business_owner_id = p_business_owner_id;
  if not found then
    raise exception using errcode = 'P0002', message = 'Not connected';
  end if;
  update private.google_calendar_connections
  set sync_enabled = false
  where business_owner_id = p_business_owner_id and target_calendar_id is null;
end;
$$;

create or replace function public.gcal_delete_connection(p_business_owner_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from vault.secrets where name = 'gcal_refresh_' || p_business_owner_id::text;
  delete from private.google_calendar_connections where business_owner_id = p_business_owner_id;
  -- Events stay in Google; the links go, so a new connection starts clean.
  delete from private.gcal_event_links where business_owner_id = p_business_owner_id;
end;
$$;

-- Sync settings. The target must be one of the chosen calendars.
create or replace function public.gcal_set_sync(
  p_business_owner_id uuid,
  p_enabled boolean,
  p_target_calendar_id text,
  p_home_calendar_id text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_calendars jsonb;
begin
  select calendars into v_calendars
  from private.google_calendar_connections
  where business_owner_id = p_business_owner_id
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'Not connected';
  end if;
  if p_target_calendar_id is not null
     and not v_calendars @> jsonb_build_array(jsonb_build_object('id', p_target_calendar_id)) then
    raise exception using errcode = '22023', message = 'Unknown calendar';
  end if;
  if p_home_calendar_id is not null
     and not v_calendars @> jsonb_build_array(jsonb_build_object('id', p_home_calendar_id)) then
    raise exception using errcode = '22023', message = 'Unknown calendar';
  end if;
  if p_enabled and p_target_calendar_id is null then
    raise exception using errcode = '22023', message = 'Target calendar required';
  end if;
  update private.google_calendar_connections
  set sync_enabled = p_enabled,
      target_calendar_id = p_target_calendar_id,
      home_calendar_id = p_home_calendar_id
  where business_owner_id = p_business_owner_id;
end;
$$;

-- One run at a time per business: a lease of two minutes.
create or replace function public.gcal_sync_claim(p_business_owner_id uuid)
returns boolean
language sql
security definer
set search_path = ''
as $$
  with claimed as (
    update private.google_calendar_connections
    set sync_lease_until = now() + interval '2 minutes'
    where business_owner_id = p_business_owner_id
      and sync_enabled
      and status = 'active'
      and (sync_lease_until is null or sync_lease_until < now())
    returning 1
  )
  select exists (select 1 from claimed);
$$;

create or replace function public.gcal_sync_release(p_business_owner_id uuid, p_result jsonb)
returns void
language sql
security definer
set search_path = ''
as $$
  update private.google_calendar_connections
  set sync_lease_until = null,
      last_sync_run_at = now(),
      last_sync_result = p_result
  where business_owner_id = p_business_owner_id;
$$;

-- Businesses whose sync is on (for the cron run).
create or replace function public.gcal_sync_businesses()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select business_owner_id
  from private.google_calendar_connections
  where sync_enabled and status = 'active' and target_calendar_id is not null;
$$;

-- Everything one run needs: settings, upcoming sessions (yesterday to 120
-- days ahead) with trainee names, and every link of the business.
create or replace function public.gcal_sync_state(p_business_owner_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'target_calendar_id', connection.target_calendar_id,
    'home_calendar_id', connection.home_calendar_id,
    'calendar_ids', (select coalesce(jsonb_agg(item->>'id'), '[]'::jsonb) from jsonb_array_elements(connection.calendars) as item),
    'today', (now() at time zone 'Asia/Jerusalem')::date,
    'sessions', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', session.id,
        'trainee_name', btrim(trainee.full_name),
        'session_date', session.session_date,
        'start_time', to_char(session.start_time, 'HH24:MI'),
        'duration_minutes', session.duration_minutes,
        'training_type', session.training_type,
        'location', session.location,
        'status', session.status,
        'updated_at', session.updated_at
      )), '[]'::jsonb)
      from public.training_sessions as session
      join public.trainees as trainee on trainee.id = session.trainee_id
      where session.owner_id = p_business_owner_id
        and session.session_date between (now() at time zone 'Asia/Jerusalem')::date - 1
                                     and (now() at time zone 'Asia/Jerusalem')::date + 120
    ),
    'linked_sessions', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', session.id,
        'session_date', session.session_date,
        'status', session.status
      )), '[]'::jsonb)
      from private.gcal_event_links as link
      join public.training_sessions as session on session.id = link.session_id
      where link.business_owner_id = p_business_owner_id
    ),
    'links', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'session_id', link.session_id,
        'calendar_id', link.calendar_id,
        'event_id', link.event_id,
        'etag', link.etag,
        'snapshot', link.snapshot,
        'status', link.status
      )), '[]'::jsonb)
      from private.gcal_event_links as link
      where link.business_owner_id = p_business_owner_id
    )
  )
  from private.google_calendar_connections as connection
  where connection.business_owner_id = p_business_owner_id;
$$;

create or replace function public.gcal_link_save(
  p_business_owner_id uuid,
  p_session_id uuid,
  p_calendar_id text,
  p_event_id text,
  p_etag text,
  p_snapshot jsonb,
  p_status text default 'active'
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into private.gcal_event_links (session_id, business_owner_id, calendar_id, event_id, etag, snapshot, status)
  values (p_session_id, p_business_owner_id, p_calendar_id, p_event_id, p_etag, p_snapshot, p_status)
  on conflict (session_id) do update
  set calendar_id = excluded.calendar_id,
      event_id = excluded.event_id,
      etag = excluded.etag,
      snapshot = excluded.snapshot,
      status = excluded.status
  where private.gcal_event_links.business_owner_id = p_business_owner_id;
$$;

create or replace function public.gcal_link_delete(p_business_owner_id uuid, p_session_id uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from private.gcal_event_links
  where business_owner_id = p_business_owner_id and session_id = p_session_id;
$$;

-- Applies a time/place change made in Google. Returns:
--   'applied', 'changed' (the session changed meanwhile), 'conflict' (it
--   would overlap another session), 'missing'.
create or replace function public.gcal_apply_google_change(
  p_business_owner_id uuid,
  p_session_id uuid,
  p_expected_updated_at timestamptz,
  p_session_date date,
  p_start_time time,
  p_duration_minutes integer,
  p_location text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.training_sessions%rowtype;
begin
  select * into v_session
  from public.training_sessions
  where id = p_session_id and owner_id = p_business_owner_id
  for update;
  if not found then
    return 'missing';
  end if;
  if v_session.updated_at <> p_expected_updated_at then
    return 'changed';
  end if;
  if p_duration_minutes is null or p_duration_minutes <= 0 or p_duration_minutes > 24 * 60 then
    return 'conflict';
  end if;
  if exists (
    select 1
    from public.training_sessions as other
    where other.owner_id = p_business_owner_id
      and other.id <> p_session_id
      and other.session_date = p_session_date
      and other.status <> 'בוטל'
      and extract(epoch from other.start_time) / 60 < extract(epoch from p_start_time) / 60 + p_duration_minutes
      and extract(epoch from other.start_time) / 60 + other.duration_minutes > extract(epoch from p_start_time) / 60
  ) then
    return 'conflict';
  end if;
  update public.training_sessions
  set session_date = p_session_date,
      start_time = p_start_time,
      duration_minutes = p_duration_minutes,
      location = coalesce(nullif(btrim(p_location), ''), location)
  where id = p_session_id;
  return 'applied';
end;
$$;

-- For Settings: sessions whose event was deleted in Google.
create or replace function public.gcal_sync_issues(p_business_owner_id uuid)
returns table (session_id uuid, trainee_name text, session_date date, start_time text)
language sql
stable
security definer
set search_path = ''
as $$
  select link.session_id, btrim(trainee.full_name), session.session_date, to_char(session.start_time, 'HH24:MI')
  from private.gcal_event_links as link
  join public.training_sessions as session on session.id = link.session_id
  join public.trainees as trainee on trainee.id = session.trainee_id
  where link.business_owner_id = p_business_owner_id
    and link.status = 'deleted_in_google'
    and session.status <> 'בוטל'
    and session.session_date >= (now() at time zone 'Asia/Jerusalem')::date - 1
  order by session.session_date, session.start_time;
$$;

create or replace function public.gcal_sync_secret_ok(p_secret text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(p_secret, '') <> ''
     and exists (
       select 1 from vault.decrypted_secrets
       where name = 'gcal_sync_secret' and decrypted_secret = p_secret
     );
$$;

do $$
begin
  if not exists (select 1 from vault.secrets where name = 'gcal_sync_url') then
    perform vault.create_secret(
      'https://zvnekifaklymgfvfnphh.supabase.co/functions/v1/gcal-sync',
      'gcal_sync_url',
      'gcal-sync Edge Function URL, called by the gcal-sync cron job'
    );
  end if;
  if not exists (select 1 from vault.secrets where name = 'gcal_sync_secret') then
    perform vault.create_secret(
      replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
      'gcal_sync_secret',
      'Shared secret between the gcal-sync cron job and the gcal-sync Edge Function'
    );
  end if;
end;
$$;

-- Called by cron every 5 minutes. One SELECT and nothing else while no
-- business has the sync on.
create or replace function private.gcal_sync_tick()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_url text;
  v_secret text;
begin
  if not exists (
    select 1 from private.google_calendar_connections
    where sync_enabled and status = 'active' and target_calendar_id is not null
  ) then
    return;
  end if;
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'gcal_sync_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'gcal_sync_secret';
  if v_url is null or v_secret is null then
    return;
  end if;
  perform net.http_post(
    url := v_url,
    body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-gcal-sync-secret', v_secret),
    timeout_milliseconds := 30000
  );
end;
$$;

revoke all on function private.gcal_sync_tick() from public, anon, authenticated, service_role;

revoke all on function public.gcal_set_sync(uuid, boolean, text, text) from public, anon, authenticated;
revoke all on function public.gcal_sync_claim(uuid) from public, anon, authenticated;
revoke all on function public.gcal_sync_release(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.gcal_sync_businesses() from public, anon, authenticated;
revoke all on function public.gcal_sync_state(uuid) from public, anon, authenticated;
revoke all on function public.gcal_link_save(uuid, uuid, text, text, text, jsonb, text) from public, anon, authenticated;
revoke all on function public.gcal_link_delete(uuid, uuid) from public, anon, authenticated;
revoke all on function public.gcal_apply_google_change(uuid, uuid, timestamptz, date, time, integer, text) from public, anon, authenticated;
revoke all on function public.gcal_sync_issues(uuid) from public, anon, authenticated;
revoke all on function public.gcal_sync_secret_ok(text) from public, anon, authenticated;

grant execute on function public.gcal_set_sync(uuid, boolean, text, text) to service_role;
grant execute on function public.gcal_sync_claim(uuid) to service_role;
grant execute on function public.gcal_sync_release(uuid, jsonb) to service_role;
grant execute on function public.gcal_sync_businesses() to service_role;
grant execute on function public.gcal_sync_state(uuid) to service_role;
grant execute on function public.gcal_link_save(uuid, uuid, text, text, text, jsonb, text) to service_role;
grant execute on function public.gcal_link_delete(uuid, uuid) to service_role;
grant execute on function public.gcal_apply_google_change(uuid, uuid, timestamptz, date, time, integer, text) to service_role;
grant execute on function public.gcal_sync_issues(uuid) to service_role;
grant execute on function public.gcal_sync_secret_ok(text) to service_role;

-- Status for Settings: extend the connection read with the sync fields.
drop function if exists public.gcal_get_connection(uuid);
create function public.gcal_get_connection(p_business_owner_id uuid)
returns table (
  google_email text,
  calendars jsonb,
  status text,
  last_sync_at timestamptz,
  last_error_code text,
  refresh_token text,
  sync_enabled boolean,
  target_calendar_id text,
  home_calendar_id text,
  last_sync_run_at timestamptz,
  last_sync_result jsonb
)
language sql
stable
security definer
set search_path = ''
as $$
  select connection.google_email, connection.calendars, connection.status,
         connection.last_sync_at, connection.last_error_code, secret.decrypted_secret,
         connection.sync_enabled, connection.target_calendar_id, connection.home_calendar_id,
         connection.last_sync_run_at, connection.last_sync_result
  from private.google_calendar_connections as connection
  left join vault.decrypted_secrets as secret
    on secret.id = connection.refresh_token_secret_id
  where connection.business_owner_id = p_business_owner_id;
$$;
revoke all on function public.gcal_get_connection(uuid) from public, anon, authenticated;
grant execute on function public.gcal_get_connection(uuid) to service_role;

-- Every 5 minutes. pg_cron lives in its own schema on Supabase.
create extension if not exists pg_cron;
select cron.schedule('gcal-sync', '*/5 * * * *', 'select private.gcal_sync_tick()');

commit;
