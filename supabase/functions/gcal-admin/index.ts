// gcal-admin: Google Calendar connection and settings for the business.
// Deployed with JWT verification on (the default).
//
// Actions (POST body {action, ...}):
//   status      any active admin: is the business connected, which calendars
//   start       owner/authorized admin: returns the Google consent URL
//   finish      owner/authorized admin: exchanges the code, stores the token
//   calendars   owner/authorized admin: the account's calendar list
//   select      owner/authorized admin: saves the training calendars
//   events      any active admin: events of the chosen calendars in a range
//   disconnect  owner/authorized admin: revokes and deletes the token
//   set_sync    owner/authorized admin: two-way sync on/off and its calendars
//   relink      owner/authorized admin: re-create an event deleted in Google
//
// This function never writes to Google; gcal-sync does. The refresh token stays in Vault and never
// leaves this function. Trainees get 403 on every action. Logs carry no
// tokens, emails or event text.
//
// Secrets: GCAL_CLIENT_ID, GCAL_CLIENT_SECRET.
// Provided by Supabase: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
// Optional: GCAL_ALLOWED_ORIGINS (comma separated).

import { createClient } from "npm:@supabase/supabase-js@2.110.0";

const DEFAULT_ORIGINS = ["https://rk-fitness-six.vercel.app", "http://localhost:5173"];
const ALLOWED_ORIGINS = (Deno.env.get("GCAL_ALLOWED_ORIGINS") ?? DEFAULT_ORIGINS.join(","))
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const SCOPE_EVENTS = "https://www.googleapis.com/auth/calendar.events";
const SCOPE_LIST = "https://www.googleapis.com/auth/calendar.calendarlist.readonly";
const SCOPES = ["openid", "email", SCOPE_EVENTS, SCOPE_LIST];
const REQUIRED_SCOPES = [SCOPE_EVENTS, SCOPE_LIST];
const CALLBACK_PATH = "/oauth/google";
const MAX_CALENDARS = 5;
const MAX_RANGE_DAYS = 62;
const MAX_EVENTS_PER_CALENDAR = 1000;

type Context = { business_owner_id: string; can_manage: boolean };
type Connection = {
  google_email: string;
  calendars: { id: string; summary: string; access_role: string }[];
  status: string;
  last_sync_at: string | null;
  last_error_code: string | null;
  refresh_token: string | null;
  // From migration 036 (two-way sync); absent before it.
  sync_enabled?: boolean;
  target_calendar_id?: string | null;
  home_calendar_id?: string | null;
  last_sync_run_at?: string | null;
  last_sync_result?: Record<string, unknown> | null;
};

class GoogleError extends Error {
  constructor(public code: string, public status = 502) {
    super(code);
  }
}

function corsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    Vary: "Origin",
  };
  if (origin && ALLOWED_ORIGINS.includes(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function json(body: unknown, status: number, origin: string | null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(origin), "Content-Type": "application/json" },
  });
}

function base64Url(bytes: Uint8Array) {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomToken(size: number) {
  return base64Url(crypto.getRandomValues(new Uint8Array(size)));
}

async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return new Uint8Array(digest);
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const part = token.split(".")[1] ?? "";
  const padded = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
  return JSON.parse(atob(padded));
}

// Access tokens live about an hour. Cached per business inside this worker.
const accessTokens = new Map<string, { token: string; expiresAt: number }>();

async function accessTokenFor(ownerId: string, refreshToken: string) {
  const cached = accessTokens.get(ownerId);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: Deno.env.get("GCAL_CLIENT_ID")!,
      client_secret: Deno.env.get("GCAL_CLIENT_SECRET")!,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.access_token) {
    // invalid_grant: revoked, password change, or a Testing-mode 7-day expiry.
    throw new GoogleError(body.error === "invalid_grant" ? "invalid_grant" : "token_refresh_failed");
  }
  accessTokens.set(ownerId, { token: body.access_token, expiresAt: Date.now() + Number(body.expires_in ?? 3000) * 1000 });
  return body.access_token as string;
}

async function googleGet(path: string, params: Record<string, string>, accessToken: string) {
  const url = new URL(`https://www.googleapis.com/calendar/v3/${path}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const response = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (response.status === 401) throw new GoogleError("invalid_grant");
  if (response.status === 403 || response.status === 429) throw new GoogleError("google_rate_or_permission");
  if (response.status === 404) throw new GoogleError("calendar_not_found");
  if (!response.ok) throw new GoogleError("google_error");
  return await response.json();
}

async function listCalendars(accessToken: string) {
  const items: Record<string, unknown>[] = [];
  let pageToken = "";
  do {
    const page = await googleGet("users/me/calendarList", {
      minAccessRole: "reader",
      maxResults: "250",
      fields: "items(id,summary,summaryOverride,primary,accessRole,backgroundColor),nextPageToken",
      ...(pageToken ? { pageToken } : {}),
    }, accessToken);
    items.push(...(page.items ?? []));
    pageToken = page.nextPageToken ?? "";
  } while (pageToken);
  return items.map((item) => ({
    id: String(item.id),
    summary: String(item.summaryOverride ?? item.summary ?? ""),
    primary: item.primary === true,
    access_role: String(item.accessRole ?? "reader"),
    color: typeof item.backgroundColor === "string" ? item.backgroundColor : null,
  }));
}

type EventItem = {
  id: string;
  status?: string;
  summary?: string;
  location?: string;
  transparency?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
};

async function listEvents(calendarId: string, timeMin: string, timeMax: string, accessToken: string) {
  const events: EventItem[] = [];
  let pageToken = "";
  do {
    const page = await googleGet(`calendars/${encodeURIComponent(calendarId)}/events`, {
      timeMin,
      timeMax,
      singleEvents: "true",
      orderBy: "startTime",
      maxResults: "250",
      timeZone: "Asia/Jerusalem",
      fields: "items(id,status,summary,location,transparency,start,end),nextPageToken",
      ...(pageToken ? { pageToken } : {}),
    }, accessToken);
    events.push(...(page.items ?? []));
    pageToken = page.nextPageToken ?? "";
  } while (pageToken && events.length < MAX_EVENTS_PER_CALENDAR);
  return events
    .filter((event) => event.status !== "cancelled" && (event.start?.dateTime || event.start?.date))
    .map((event) => ({
      id: event.id,
      calendar_id: calendarId,
      title: (event.summary ?? "").slice(0, 200),
      location: (event.location ?? "").slice(0, 200),
      all_day: !event.start?.dateTime,
      start: event.start?.dateTime ?? event.start?.date ?? "",
      end: event.end?.dateTime ?? event.end?.date ?? "",
      busy: event.transparency !== "transparent",
    }));
}

function publicStatus(connection: Connection | null, canManage: boolean, issues: unknown[] = []) {
  return {
    sync_available: connection ? "sync_enabled" in connection : false,
    sync_enabled: connection?.sync_enabled ?? false,
    target_calendar_id: connection?.target_calendar_id ?? null,
    home_calendar_id: connection?.home_calendar_id ?? null,
    last_sync_run_at: connection?.last_sync_run_at ?? null,
    last_sync_ok: connection?.last_sync_result ? connection.last_sync_result.ok === true : null,
    sync_issues: issues,
    connected: Boolean(connection),
    can_manage: canManage,
    google_email: connection?.google_email ?? null,
    calendars: connection?.calendars ?? [],
    status: connection?.status ?? null,
    last_sync_at: connection?.last_sync_at ?? null,
    last_error_code: connection?.last_error_code ?? null,
  };
}

Deno.serve(async (req) => {
  const origin = req.headers.get("Origin");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405, origin);

  if (!Deno.env.get("GCAL_CLIENT_ID") || !Deno.env.get("GCAL_CLIENT_SECRET")) {
    console.error(JSON.stringify({ fn: "gcal-admin", error: "not_configured" }));
    return json({ error: "not_configured" }, 503, origin);
  }

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: userData, error: userError } = await admin.auth.getUser(token);
  const memberId = userData?.user?.id;
  if (userError || !memberId) return json({ error: "unauthorized" }, 401, origin);

  const { data: contextRows, error: contextError } = await admin.rpc("gcal_member_context", { p_member_id: memberId });
  if (contextError) {
    console.error(JSON.stringify({ fn: "gcal-admin", error: "context_failed" }));
    return json({ error: "server_error" }, 500, origin);
  }
  const context = (contextRows ?? [])[0] as Context | undefined;
  if (!context) return json({ error: "forbidden" }, 403, origin);
  const ownerId = context.business_owner_id;

  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    return json({ error: "bad_request" }, 400, origin);
  }
  const action = String(body.action ?? "");
  const managing = ["start", "finish", "calendars", "select", "disconnect", "set_sync", "relink"].includes(action);
  if (managing && !context.can_manage) return json({ error: "forbidden" }, 403, origin);

  async function loadConnection(): Promise<Connection | null> {
    const { data, error } = await admin.rpc("gcal_get_connection", { p_business_owner_id: ownerId });
    if (error) throw new Error("connection_read_failed");
    return ((data ?? [])[0] as Connection | undefined) ?? null;
  }

  async function recordResult(code: string | null) {
    await admin.rpc("gcal_record_result", { p_business_owner_id: ownerId, p_error_code: code });
  }

  try {
    if (action === "status") {
      const connection = await loadConnection();
      let issues: unknown[] = [];
      if (connection?.sync_enabled) {
        const { data } = await admin.rpc("gcal_sync_issues", { p_business_owner_id: ownerId });
        issues = data ?? [];
      }
      return json(publicStatus(connection, context.can_manage, issues), 200, origin);
    }

    if (action === "set_sync") {
      const enabled = body.enabled === true;
      const target = typeof body.target_calendar_id === "string" && body.target_calendar_id ? body.target_calendar_id : null;
      const home = typeof body.home_calendar_id === "string" && body.home_calendar_id ? body.home_calendar_id : null;
      const { error } = await admin.rpc("gcal_set_sync", {
        p_business_owner_id: ownerId,
        p_enabled: enabled,
        p_target_calendar_id: target,
        p_home_calendar_id: home,
      });
      if (error) return json({ error: error.code === "22023" ? "bad_calendar" : "server_error" }, error.code === "22023" ? 400 : 500, origin);
      console.log(JSON.stringify({ fn: "gcal-admin", action, member: memberId, enabled }));
      return json(publicStatus(await loadConnection(), true), 200, origin);
    }

    if (action === "relink") {
      const sessionId = String(body.session_id ?? "");
      if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return json({ error: "bad_request" }, 400, origin);
      // Forget the deleted event; the next sync run creates it again.
      const { error } = await admin.rpc("gcal_link_delete", { p_business_owner_id: ownerId, p_session_id: sessionId });
      if (error) throw new Error("relink_failed");
      return json({ ok: true }, 200, origin);
    }

    if (action === "start") {
      if (!origin || !ALLOWED_ORIGINS.includes(origin)) return json({ error: "bad_origin" }, 400, origin);
      const redirectUri = `${origin}${CALLBACK_PATH}`;
      const state = randomToken(32);
      const verifier = randomToken(48);
      const { error } = await admin.rpc("gcal_create_oauth_state", {
        p_member_id: memberId,
        p_state_hash: base64Url(await sha256(state)),
        p_code_verifier: verifier,
        p_redirect_uri: redirectUri,
      });
      if (error) throw new Error("state_failed");
      const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      url.search = new URLSearchParams({
        client_id: Deno.env.get("GCAL_CLIENT_ID")!,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: SCOPES.join(" "),
        access_type: "offline",
        prompt: "consent select_account",
        include_granted_scopes: "true",
        state,
        code_challenge: base64Url(await sha256(verifier)),
        code_challenge_method: "S256",
      }).toString();
      return json({ url: url.toString() }, 200, origin);
    }

    if (action === "finish") {
      const code = String(body.code ?? "");
      const state = String(body.state ?? "");
      if (!code || !state) return json({ error: "bad_request" }, 400, origin);
      const { data: stateRows, error: stateError } = await admin.rpc("gcal_consume_oauth_state", {
        p_member_id: memberId,
        p_state_hash: base64Url(await sha256(state)),
      });
      if (stateError) throw new Error("state_failed");
      const saved = (stateRows ?? [])[0] as { business_owner_id: string; code_verifier: string; redirect_uri: string } | undefined;
      if (!saved || saved.business_owner_id !== ownerId) return json({ error: "state_invalid" }, 400, origin);

      const response = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: Deno.env.get("GCAL_CLIENT_ID")!,
          client_secret: Deno.env.get("GCAL_CLIENT_SECRET")!,
          code,
          code_verifier: saved.code_verifier,
          redirect_uri: saved.redirect_uri,
          grant_type: "authorization_code",
        }),
      });
      const tokens = await response.json().catch(() => ({}));
      if (!response.ok || !tokens.access_token) {
        console.error(JSON.stringify({ fn: "gcal-admin", action, error: "code_exchange_failed", google: tokens.error ?? null }));
        return json({ error: "code_exchange_failed" }, 400, origin);
      }
      const granted = String(tokens.scope ?? "").split(" ");
      if (!REQUIRED_SCOPES.every((scope) => granted.includes(scope))) {
        return json({ error: "missing_scopes" }, 400, origin);
      }
      if (!tokens.refresh_token) return json({ error: "no_refresh_token" }, 400, origin);
      const identity = tokens.id_token ? decodeJwtPayload(tokens.id_token) : {};
      if (!identity.sub || !identity.email) return json({ error: "no_identity" }, 400, origin);

      const { error: saveError } = await admin.rpc("gcal_save_connection", {
        p_business_owner_id: ownerId,
        p_member_id: memberId,
        p_google_sub: String(identity.sub),
        p_google_email: String(identity.email),
        p_refresh_token: tokens.refresh_token,
        p_scopes: granted,
      });
      if (saveError) throw new Error("save_failed");
      accessTokens.set(ownerId, { token: tokens.access_token, expiresAt: Date.now() + Number(tokens.expires_in ?? 3000) * 1000 });
      console.log(JSON.stringify({ fn: "gcal-admin", action, member: memberId, connected: true }));
      return json(publicStatus(await loadConnection(), true), 200, origin);
    }

    const connection = await loadConnection();
    if (action === "disconnect") {
      if (connection?.refresh_token) {
        await fetch("https://oauth2.googleapis.com/revoke", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: connection.refresh_token }),
        }).catch(() => null);
      }
      const { error } = await admin.rpc("gcal_delete_connection", { p_business_owner_id: ownerId });
      if (error) throw new Error("delete_failed");
      accessTokens.delete(ownerId);
      console.log(JSON.stringify({ fn: "gcal-admin", action, member: memberId }));
      return json(publicStatus(null, true), 200, origin);
    }

    if (!connection || !connection.refresh_token) return json({ error: "not_connected" }, 409, origin);

    if (action === "calendars") {
      const accessToken = await accessTokenFor(ownerId, connection.refresh_token);
      return json({ calendars: await listCalendars(accessToken) }, 200, origin);
    }

    if (action === "select") {
      const ids = Array.isArray(body.calendar_ids) ? body.calendar_ids.map(String) : [];
      if (ids.length > MAX_CALENDARS || new Set(ids).size !== ids.length) return json({ error: "bad_request" }, 400, origin);
      const accessToken = await accessTokenFor(ownerId, connection.refresh_token);
      const available = await listCalendars(accessToken);
      const chosen = ids.map((id) => available.find((calendar) => calendar.id === id));
      if (chosen.some((calendar) => !calendar)) return json({ error: "calendar_not_found" }, 400, origin);
      const { error } = await admin.rpc("gcal_set_calendars", {
        p_business_owner_id: ownerId,
        p_calendars: chosen.map((calendar) => ({
          id: calendar!.id,
          summary: calendar!.summary,
          access_role: calendar!.access_role,
          color: calendar!.color,
        })),
      });
      if (error) throw new Error("select_failed");
      return json(publicStatus(await loadConnection(), true), 200, origin);
    }

    if (action === "events") {
      const timeMin = new Date(String(body.time_min ?? ""));
      const timeMax = new Date(String(body.time_max ?? ""));
      const range = timeMax.getTime() - timeMin.getTime();
      if (!Number.isFinite(range) || range <= 0 || range > MAX_RANGE_DAYS * 86_400_000) {
        return json({ error: "bad_range" }, 400, origin);
      }
      if (connection.calendars.length === 0) return json({ events: [], calendars: [] }, 200, origin);
      const accessToken = await accessTokenFor(ownerId, connection.refresh_token);
      const results = await Promise.all(
        connection.calendars.map((calendar) =>
          listEvents(calendar.id, timeMin.toISOString(), timeMax.toISOString(), accessToken)
        ),
      );
      await recordResult(null);
      return json({ events: results.flat(), calendars: connection.calendars }, 200, origin);
    }

    return json({ error: "unknown_action" }, 400, origin);
  } catch (error) {
    const code = error instanceof GoogleError ? error.code : "server_error";
    if (error instanceof GoogleError) {
      accessTokens.delete(ownerId);
      await recordResult(code).catch(() => null);
    }
    console.error(JSON.stringify({ fn: "gcal-admin", action, error: code }));
    return json({ error: code }, error instanceof GoogleError ? error.status : 500, origin);
  }
});
