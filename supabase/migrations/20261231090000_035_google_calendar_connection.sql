begin;

-- 035: Google Calendar connection, stage 1 (read only).
--
-- The business connects one Google account. The app reads the chosen
-- calendars (Roni's training calendars) to show them in the schedule and to
-- warn about overlaps. Nothing is written to Google and training_sessions is
-- not touched.
--
-- Security:
--   * Everything lives in schema private and is closed to anon,
--     authenticated and service_role. The gcal-admin Edge Function reaches it
--     only through the public.gcal_* functions below, which are granted to
--     service_role alone (the same pattern as push_targets_for_member).
--   * The Google refresh token is stored in Vault, never in a table.
--   * Connecting, switching calendars and disconnecting are limited to the
--     business owner or an admin explicitly marked can_manage_integrations.
--     Any active admin of the business may read the calendars.

alter table public.business_admins
  add column if not exists can_manage_integrations boolean not null default false;

comment on column public.business_admins.can_manage_integrations is
  'Allows a non-owner admin to connect, change or disconnect integrations such as Google Calendar. Set by SQL only.';

create table private.google_calendar_connections (
  business_owner_id      uuid primary key references public.profiles(id) on delete cascade,
  connected_by           uuid references public.profiles(id) on delete set null,
  google_sub             text not null,
  google_email           text not null,
  refresh_token_secret_id uuid not null,
  granted_scopes         text[] not null default '{}',
  calendars              jsonb not null default '[]'::jsonb,
  status                 text not null default 'active',
  last_sync_at           timestamptz,
  last_error_code        text,
  last_error_at          timestamptz,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  constraint google_calendar_connections_status_check
    check (status in ('active', 'needs_reconnect')),
  constraint google_calendar_connections_calendars_check
    check (jsonb_typeof(calendars) = 'array' and jsonb_array_length(calendars) <= 5)
);

comment on table private.google_calendar_connections is
  'One Google account per business. calendars = [{id, summary, access_role}] chosen as training calendars. Refresh token in Vault.';

create trigger google_calendar_connections_updated_at
  before update on private.google_calendar_connections
  for each row execute function public.set_updated_at();

create table private.google_oauth_states (
  state_hash        text primary key,
  member_id         uuid not null references public.profiles(id) on delete cascade,
  business_owner_id uuid not null references public.profiles(id) on delete cascade,
  code_verifier     text not null,
  redirect_uri      text not null,
  expires_at        timestamptz not null,
  used_at           timestamptz,
  created_at        timestamptz not null default now()
);

comment on table private.google_oauth_states is
  'One-time OAuth state for the Google connect flow (hashed, 10 minutes, bound to the admin who started it).';

alter table private.google_calendar_connections enable row level security;
alter table private.google_oauth_states enable row level security;
revoke all on private.google_calendar_connections from public, anon, authenticated, service_role;
revoke all on private.google_oauth_states from public, anon, authenticated, service_role;

-- ── Helpers (service_role only) ─────────────────────────────────────────

-- Business and permissions of an admin. No row = not an active admin.
create or replace function public.gcal_member_context(p_member_id uuid)
returns table (business_owner_id uuid, can_manage boolean)
language sql
stable
security definer
set search_path = ''
as $$
  select membership.business_owner_id,
         (membership.member_id = membership.business_owner_id
           or membership.can_manage_integrations) as can_manage
  from public.business_admins as membership
  join public.profiles as profile
    on profile.id = membership.member_id
   and profile.role = 'admin'
  where membership.member_id = p_member_id
    and membership.is_active = true;
$$;

create or replace function public.gcal_create_oauth_state(
  p_member_id uuid,
  p_state_hash text,
  p_code_verifier text,
  p_redirect_uri text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
begin
  select context.business_owner_id into v_owner
  from public.gcal_member_context(p_member_id) as context
  where context.can_manage;

  if v_owner is null then
    raise exception using errcode = '42501', message = 'Not authorized';
  end if;

  delete from private.google_oauth_states
  where expires_at < now() - interval '1 day';

  insert into private.google_oauth_states (
    state_hash, member_id, business_owner_id, code_verifier, redirect_uri, expires_at
  ) values (
    p_state_hash, p_member_id, v_owner, p_code_verifier, p_redirect_uri, now() + interval '10 minutes'
  );
end;
$$;

-- Marks the state used and returns its verifier. Fails for another admin,
-- an expired state or a second use.
create or replace function public.gcal_consume_oauth_state(p_member_id uuid, p_state_hash text)
returns table (business_owner_id uuid, code_verifier text, redirect_uri text)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  update private.google_oauth_states as state
  set used_at = now()
  where state.state_hash = p_state_hash
    and state.member_id = p_member_id
    and state.used_at is null
    and state.expires_at > now()
    and exists (
      select 1 from public.gcal_member_context(p_member_id) as context
      where context.can_manage and context.business_owner_id = state.business_owner_id
    )
  returning state.business_owner_id, state.code_verifier, state.redirect_uri;
end;
$$;

-- Saves (or replaces) the connection. The same Google account keeps the
-- chosen calendars; another account starts with none.
create or replace function public.gcal_save_connection(
  p_business_owner_id uuid,
  p_member_id uuid,
  p_google_sub text,
  p_google_email text,
  p_refresh_token text,
  p_scopes text[]
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_secret_name text := 'gcal_refresh_' || p_business_owner_id::text;
  v_secret_id uuid;
  v_existing private.google_calendar_connections%rowtype;
begin
  if p_refresh_token is null or length(p_refresh_token) < 10 then
    raise exception using errcode = 'P0001', message = 'Missing refresh token';
  end if;

  select id into v_secret_id from vault.secrets where name = v_secret_name;
  if v_secret_id is null then
    v_secret_id := vault.create_secret(p_refresh_token, v_secret_name, 'Google Calendar refresh token');
  else
    perform vault.update_secret(v_secret_id, p_refresh_token);
  end if;

  select * into v_existing
  from private.google_calendar_connections
  where business_owner_id = p_business_owner_id
  for update;

  if found then
    update private.google_calendar_connections
    set connected_by = p_member_id,
        google_sub = p_google_sub,
        google_email = p_google_email,
        refresh_token_secret_id = v_secret_id,
        granted_scopes = coalesce(p_scopes, '{}'),
        calendars = case when v_existing.google_sub = p_google_sub then v_existing.calendars else '[]'::jsonb end,
        status = 'active',
        last_error_code = null,
        last_error_at = null
    where business_owner_id = p_business_owner_id;
  else
    insert into private.google_calendar_connections (
      business_owner_id, connected_by, google_sub, google_email, refresh_token_secret_id, granted_scopes
    ) values (
      p_business_owner_id, p_member_id, p_google_sub, p_google_email, v_secret_id, coalesce(p_scopes, '{}')
    );
  end if;
end;
$$;

-- Connection with its refresh token, for the Edge Function only.
create or replace function public.gcal_get_connection(p_business_owner_id uuid)
returns table (
  google_email text,
  calendars jsonb,
  status text,
  last_sync_at timestamptz,
  last_error_code text,
  refresh_token text
)
language sql
stable
security definer
set search_path = ''
as $$
  select connection.google_email, connection.calendars, connection.status,
         connection.last_sync_at, connection.last_error_code, secret.decrypted_secret
  from private.google_calendar_connections as connection
  left join vault.decrypted_secrets as secret
    on secret.id = connection.refresh_token_secret_id
  where connection.business_owner_id = p_business_owner_id;
$$;

create or replace function public.gcal_set_calendars(p_business_owner_id uuid, p_calendars jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update private.google_calendar_connections
  set calendars = p_calendars
  where business_owner_id = p_business_owner_id;
  if not found then
    raise exception using errcode = 'P0002', message = 'Not connected';
  end if;
end;
$$;

-- p_error_code null = a successful read.
create or replace function public.gcal_record_result(p_business_owner_id uuid, p_error_code text)
returns void
language sql
security definer
set search_path = ''
as $$
  update private.google_calendar_connections
  set last_sync_at = case when p_error_code is null then now() else last_sync_at end,
      last_error_code = p_error_code,
      last_error_at = case when p_error_code is null then null else now() end,
      status = case when p_error_code = 'invalid_grant' then 'needs_reconnect' else status end
  where business_owner_id = p_business_owner_id;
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
end;
$$;

revoke all on function public.gcal_member_context(uuid) from public, anon, authenticated;
revoke all on function public.gcal_create_oauth_state(uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.gcal_consume_oauth_state(uuid, text) from public, anon, authenticated;
revoke all on function public.gcal_save_connection(uuid, uuid, text, text, text, text[]) from public, anon, authenticated;
revoke all on function public.gcal_get_connection(uuid) from public, anon, authenticated;
revoke all on function public.gcal_set_calendars(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.gcal_record_result(uuid, text) from public, anon, authenticated;
revoke all on function public.gcal_delete_connection(uuid) from public, anon, authenticated;

grant execute on function public.gcal_member_context(uuid) to service_role;
grant execute on function public.gcal_create_oauth_state(uuid, text, text, text) to service_role;
grant execute on function public.gcal_consume_oauth_state(uuid, text) to service_role;
grant execute on function public.gcal_save_connection(uuid, uuid, text, text, text, text[]) to service_role;
grant execute on function public.gcal_get_connection(uuid) to service_role;
grant execute on function public.gcal_set_calendars(uuid, jsonb) to service_role;
grant execute on function public.gcal_record_result(uuid, text) to service_role;
grant execute on function public.gcal_delete_connection(uuid) to service_role;

commit;
