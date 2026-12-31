// gcal-sync: two-way sync between training sessions and Google Calendar
// (migration 036). Deployed with JWT verification OFF, because the cron job
// calls it with a shared secret from Vault. A browser "sync now" call is
// accepted too, but only with the JWT of an active admin of the business.
//
// Each run, per business with the sync on:
//   1. Reads the upcoming sessions, the links and the app's own events in
//      the chosen calendars (events marked rk_app=1 only).
//   2. Google -> app: a linked event whose time, length or place changed in
//      Google updates the session, unless the session changed meanwhile or
//      the new time overlaps another session. A deleted event never deletes a
//      session; the link is marked for Settings.
//   3. App -> Google: creates, updates or deletes the app's events so that
//      each upcoming session has exactly one matching event. Cancelled or
//      deleted sessions lose their event.
// Every write uses sendUpdates=none, so attendees are never notified. Only
// events with id "rk"+session uuid are ever written.
//
// Secrets: GCAL_CLIENT_ID, GCAL_CLIENT_SECRET.
// Provided by Supabase: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
// Logs carry counts and error codes only.

import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.110.0";

const DEFAULT_ORIGINS = ["https://rk-fitness-six.vercel.app", "http://localhost:5173"];
const ALLOWED_ORIGINS = (Deno.env.get("GCAL_ALLOWED_ORIGINS") ?? DEFAULT_ORIGINS.join(","))
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
const TIME_ZONE = "Asia/Jerusalem";
const MAX_WRITES_PER_RUN = 60;

type Session = {
  id: string;
  trainee_name: string;
  session_date: string;
  start_time: string;
  duration_minutes: number;
  training_type: string;
  location: string;
  status: string;
  updated_at: string;
};
type Snapshot = { summary: string; date: string; start: string; duration: number; location: string };
type Link = { session_id: string; calendar_id: string; event_id: string; etag: string | null; snapshot: Snapshot; status: string };
type State = {
  target_calendar_id: string | null;
  home_calendar_id: string | null;
  calendar_ids: string[];
  today: string;
  sessions: Session[];
  linked_sessions: { id: string; session_date: string; status: string }[];
  links: Link[];
};
type GoogleEvent = {
  id: string;
  etag: string;
  status?: string;
  summary?: string;
  location?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
};

class GoogleError extends Error {
  code: string;
  status: number;
  constructor(code: string, status = 0) {
    super(code);
    this.code = code;
    this.status = status;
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

// ── Pure helpers (exported for tests) ──────────────────────────────────

export function eventIdFor(sessionId: string) {
  // Google ids allow 0-9 and a-v; a uuid without dashes is 0-9a-f.
  return `rk${sessionId.replace(/-/g, "").toLowerCase()}`;
}

export function wanted(session: Session): Snapshot {
  return {
    summary: `${session.trainee_name} - אימון ${session.training_type}`,
    date: session.session_date,
    start: session.start_time.slice(0, 5),
    duration: Number(session.duration_minutes),
    location: session.location ?? "",
  };
}

function addMinutesLocal(date: string, time: string, minutes: number) {
  const [h, m] = time.split(":").map(Number);
  const base = Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), h, m);
  const value = new Date(base + minutes * 60_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${value.getUTCFullYear()}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())}T${pad(value.getUTCHours())}:${pad(value.getUTCMinutes())}:00`;
}

export function eventBody(sessionId: string, snapshot: Snapshot) {
  return {
    summary: snapshot.summary,
    location: snapshot.location || undefined,
    start: { dateTime: `${snapshot.date}T${snapshot.start}:00`, timeZone: TIME_ZONE },
    end: { dateTime: addMinutesLocal(snapshot.date, snapshot.start, snapshot.duration), timeZone: TIME_ZONE },
    extendedProperties: { private: { rk_app: "1", rk_session_id: sessionId } },
    reminders: { useDefault: true },
  };
}

// Google returns times in TIME_ZONE because every request passes timeZone.
// "2027-01-03T18:00:00+02:00" -> date 2027-01-03, start 18:00.
export function fromGoogle(event: GoogleEvent): Snapshot | null {
  const start = event.start?.dateTime;
  const end = event.end?.dateTime;
  if (!start || !end) return null;
  const duration = Math.round((new Date(end).getTime() - new Date(start).getTime()) / 60_000);
  return {
    summary: event.summary ?? "",
    date: start.slice(0, 10),
    start: start.slice(11, 16),
    duration,
    location: event.location ?? "",
  };
}

const TIME_FIELDS = ["date", "start", "duration"] as const;

export function sameEvent(a: Snapshot, b: Snapshot) {
  return a.summary === b.summary && a.date === b.date && a.start === b.start && a.duration === b.duration && a.location === b.location;
}

// What Google changed compared with the last agreed snapshot. Only time,
// length and place travel back to the app; the title is the app's.
export function googleChanges(snapshot: Snapshot, google: Snapshot) {
  const time = TIME_FIELDS.some((field) => snapshot[field] !== google[field]);
  const location = snapshot.location !== google.location;
  return { time, location };
}

export function calendarFor(session: Session, state: Pick<State, "target_calendar_id" | "home_calendar_id">) {
  if (state.home_calendar_id && /בית/.test(session.location ?? "")) return state.home_calendar_id;
  return state.target_calendar_id!;
}

// ── Google client ──────────────────────────────────────────────────────

async function accessToken(refreshToken: string) {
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
    throw new GoogleError(body.error === "invalid_grant" ? "invalid_grant" : "token_refresh_failed");
  }
  return body.access_token as string;
}

export function makeGoogle(token: string) {
  async function request(method: string, path: string, params: Record<string, string> = {}, body?: unknown, etag?: string | null) {
    const url = new URL(`https://www.googleapis.com/calendar/v3/${path}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (body) headers["Content-Type"] = "application/json";
    if (etag) headers["If-Match"] = etag;
    const response = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (response.status === 204) return null;
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401) throw new GoogleError("invalid_grant", 401);
      throw new GoogleError(response.status === 429 || response.status === 403 ? "google_rate_or_permission" : `http_${response.status}`, response.status);
    }
    return data;
  }
  const events = (calendarId: string) => `calendars/${encodeURIComponent(calendarId)}/events`;
  return {
    async listOwn(calendarId: string, timeMin: string) {
      const items: GoogleEvent[] = [];
      let pageToken = "";
      do {
        const page = await request("GET", events(calendarId), {
          privateExtendedProperty: "rk_app=1",
          timeMin,
          showDeleted: "true",
          singleEvents: "true",
          maxResults: "250",
          timeZone: TIME_ZONE,
          fields: "items(id,etag,status,summary,location,start,end),nextPageToken",
          ...(pageToken ? { pageToken } : {}),
        });
        items.push(...(page?.items ?? []));
        pageToken = page?.nextPageToken ?? "";
      } while (pageToken);
      return items;
    },
    get: (calendarId: string, eventId: string) =>
      request("GET", `${events(calendarId)}/${eventId}`, { timeZone: TIME_ZONE }) as Promise<GoogleEvent>,
    insert: (calendarId: string, body: unknown) =>
      request("POST", events(calendarId), { sendUpdates: "none" }, body) as Promise<GoogleEvent>,
    patch: (calendarId: string, eventId: string, body: unknown, etag: string | null) =>
      request("PATCH", `${events(calendarId)}/${eventId}`, { sendUpdates: "none", timeZone: TIME_ZONE }, body, etag) as Promise<GoogleEvent>,
    remove: (calendarId: string, eventId: string) =>
      request("DELETE", `${events(calendarId)}/${eventId}`, { sendUpdates: "none" }),
    move: (calendarId: string, eventId: string, destination: string) =>
      request("POST", `${events(calendarId)}/${eventId}/move`, { destination, sendUpdates: "none", timeZone: TIME_ZONE }) as Promise<GoogleEvent>,
  };
}

// ── One run for one business ───────────────────────────────────────────

export type Google = ReturnType<typeof makeGoogle>;

export async function syncBusiness(db: SupabaseClient, ownerId: string, google: Google) {
  const counts = { created: 0, updated: 0, deleted: 0, pulled: 0, google_deleted: 0, conflicts: 0, errors: 0 };
  const { data: stateData, error: stateError } = await db.rpc("gcal_sync_state", { p_business_owner_id: ownerId });
  if (stateError || !stateData) throw new Error("state_failed");
  const state = stateData as State;
  if (!state.target_calendar_id) return counts;

  // The app's own events in every chosen calendar, from two days back.
  const timeMin = `${addMinutesLocal(state.today, "00:00", -2 * 24 * 60)}+02:00`;
  const ownEvents = new Map<string, { calendarId: string; event: GoogleEvent }>();
  const calendars = new Set([...state.calendar_ids, state.target_calendar_id, state.home_calendar_id].filter(Boolean) as string[]);
  for (const calendarId of calendars) {
    for (const event of await google.listOwn(calendarId, timeMin)) {
      if (!event.id?.startsWith("rk")) continue;
      const existing = ownEvents.get(event.id);
      // A moved event shows as cancelled in the old calendar.
      if (!existing || existing.event.status === "cancelled") ownEvents.set(event.id, { calendarId, event });
    }
  }

  const sessions = new Map(state.sessions.map((session) => [session.id, session]));
  const linkedSessions = new Map(state.linked_sessions.map((session) => [session.id, session]));
  const links = new Map(state.links.map((link) => [link.session_id, link]));
  let writes = 0;
  const canWrite = () => writes < MAX_WRITES_PER_RUN;

  // Guard: if most links suddenly point to missing sessions, something is
  // wrong with the read, not with the sessions. Delete nothing this run.
  const vanished = state.links.filter((link) => !linkedSessions.has(link.session_id)).length;
  const deletionsAllowed = vanished <= 3 || vanished <= state.links.length / 2;
  if (!deletionsAllowed) console.error(JSON.stringify({ fn: "gcal-sync", warning: "mass_delete_guard", vanished }));

  async function save(sessionId: string, calendarId: string, event: GoogleEvent, snapshot: Snapshot, status = "active") {
    const { error } = await db.rpc("gcal_link_save", {
      p_business_owner_id: ownerId,
      p_session_id: sessionId,
      p_calendar_id: calendarId,
      p_event_id: event.id,
      p_etag: event.etag ?? null,
      p_snapshot: snapshot,
      p_status: status,
    });
    if (error) throw new Error("link_save_failed");
  }

  async function dropLink(sessionId: string) {
    const { error } = await db.rpc("gcal_link_delete", { p_business_owner_id: ownerId, p_session_id: sessionId });
    if (error) throw new Error("link_delete_failed");
  }

  async function removeEvent(link: Link) {
    if (link.event_id !== eventIdFor(link.session_id)) return; // never touch other events
    const found = ownEvents.get(link.event_id);
    try {
      writes++;
      await google.remove(found?.calendarId ?? link.calendar_id, link.event_id);
    } catch (error) {
      if (!(error instanceof GoogleError && (error.status === 404 || error.status === 410))) throw error;
    }
    await dropLink(link.session_id);
    counts.deleted++;
  }

  // 1. Existing links.
  for (const link of links.values()) {
    try {
      const session = sessions.get(link.session_id);
      const linked = linkedSessions.get(link.session_id);

      // Session gone (hard delete) or cancelled: the event goes.
      if (!linked || linked.status === "בוטל") {
        if (canWrite() && (linked || deletionsAllowed)) await removeEvent(link);
        continue;
      }
      // Older sessions stay as they are in both places.
      if (!session) continue;
      if (link.status === "deleted_in_google") continue;

      const found = ownEvents.get(link.event_id);
      if (!found || found.event.status === "cancelled") {
        // Deleted in Google. Never delete the session; Settings shows it.
        await save(link.session_id, link.calendar_id, { id: link.event_id, etag: link.etag ?? "" }, link.snapshot, "deleted_in_google");
        counts.google_deleted++;
        continue;
      }

      let current = session;
      let agreed = link.snapshot;
      let calendarId = found.calendarId;
      const googleState = fromGoogle(found.event);

      if (found.event.etag !== link.etag && googleState) {
        // Google changed. Bring time and place back, if the app did not
        // change the same session since the last agreement.
        const appState = wanted(session);
        const changed = googleChanges(link.snapshot, googleState);
        const appChangedTime = TIME_FIELDS.some((field) => appState[field] !== link.snapshot[field]);
        const appChangedPlace = appState.location !== link.snapshot.location;
        const takeTime = changed.time && !appChangedTime;
        const takePlace = changed.location && !appChangedPlace;
        if ((changed.time && appChangedTime) || (changed.location && appChangedPlace)) counts.conflicts++;
        if (takeTime || takePlace) {
          const next = {
            date: takeTime ? googleState.date : session.session_date,
            start: takeTime ? googleState.start : session.start_time.slice(0, 5),
            duration: takeTime ? googleState.duration : session.duration_minutes,
            location: takePlace ? googleState.location : session.location,
          };
          const { data: outcome, error } = await db.rpc("gcal_apply_google_change", {
            p_business_owner_id: ownerId,
            p_session_id: session.id,
            p_expected_updated_at: session.updated_at,
            p_session_date: next.date,
            p_start_time: next.start,
            p_duration_minutes: next.duration,
            p_location: next.location,
          });
          if (error) throw new Error("apply_failed");
          if (outcome === "applied") {
            current = { ...session, session_date: next.date, start_time: next.start, duration_minutes: next.duration, location: next.location || session.location };
            counts.pulled++;
          } else if (outcome === "changed") {
            continue; // the next run merges again with fresh data
          } else {
            counts.conflicts++; // overlap: the app's time wins below
          }
        }
        agreed = googleState;
      }

      const target = wanted(current);
      let event = found.event;
      // The place now belongs to the other calendar (studio <-> home).
      const wantedCalendar = calendarFor(current, state);
      if (wantedCalendar !== calendarId && state.calendar_ids.includes(wantedCalendar) && canWrite()) {
        writes++;
        event = await google.move(calendarId, link.event_id, wantedCalendar);
        calendarId = wantedCalendar;
      }
      const eventState = fromGoogle(event);
      if (!eventState || !sameEvent(target, eventState)) {
        if (!canWrite()) continue;
        writes++;
        try {
          const updated = await google.patch(calendarId, link.event_id, eventBody(current.id, target), event.etag);
          await save(current.id, calendarId, updated, target);
          counts.updated++;
        } catch (error) {
          if (error instanceof GoogleError && error.status === 412) continue; // changed again; next run
          throw error;
        }
      } else if (event.etag !== link.etag || !sameEvent(agreed, link.snapshot) || calendarId !== link.calendar_id) {
        await save(current.id, calendarId, event, target);
      }
    } catch (error) {
      counts.errors++;
      if (error instanceof GoogleError && error.code === "invalid_grant") throw error;
      console.error(JSON.stringify({ fn: "gcal-sync", step: "link", error: error instanceof Error ? error.message : "unknown" }));
    }
  }

  // 2. Sessions without a link: create their event.
  for (const session of sessions.values()) {
    if (links.has(session.id) || session.status === "בוטל" || session.session_date < state.today) continue;
    if (!canWrite()) break;
    const calendarId = calendarFor(session, state);
    const target = wanted(session);
    const eventId = eventIdFor(session.id);
    try {
      writes++;
      let event: GoogleEvent;
      try {
        event = await google.insert(calendarId, { id: eventId, ...eventBody(session.id, target) });
      } catch (error) {
        // 409: created before but the link was not saved (or it was deleted
        // in Google). Same id, so no duplicate: bring it back in line.
        if (!(error instanceof GoogleError && error.status === 409)) throw error;
        const existing = ownEvents.get(eventId);
        const where = existing?.calendarId ?? calendarId;
        event = await google.patch(where, eventId, { ...eventBody(session.id, target), status: "confirmed" }, null);
        await save(session.id, where, event, target);
        counts.updated++;
        continue;
      }
      await save(session.id, calendarId, event, target);
      counts.created++;
    } catch (error) {
      counts.errors++;
      if (error instanceof GoogleError && error.code === "invalid_grant") throw error;
      console.error(JSON.stringify({ fn: "gcal-sync", step: "create", error: error instanceof Error ? error.message : "unknown" }));
    }
  }

  return counts;
}

// ── Entry point ────────────────────────────────────────────────────────

export async function runFor(db: SupabaseClient, ownerId: string) {
  const { data: claimed, error: claimError } = await db.rpc("gcal_sync_claim", { p_business_owner_id: ownerId });
  if (claimError) throw new Error("claim_failed");
  if (!claimed) return { skipped: true };

  let result: Record<string, unknown> = {};
  try {
    const { data: rows, error } = await db.rpc("gcal_get_connection", { p_business_owner_id: ownerId });
    const connection = (rows ?? [])[0] as { refresh_token: string | null } | undefined;
    if (error || !connection?.refresh_token) throw new Error("connection_read_failed");
    const token = await accessToken(connection.refresh_token);
    const google = makeGoogle(token);
    result = { ok: true, ...(await syncBusiness(db, ownerId, google)) };
    await db.rpc("gcal_record_result", { p_business_owner_id: ownerId, p_error_code: null });
  } catch (error) {
    const code = error instanceof GoogleError ? error.code : error instanceof Error ? error.message : "unknown";
    result = { ok: false, error: code };
    if (error instanceof GoogleError) await db.rpc("gcal_record_result", { p_business_owner_id: ownerId, p_error_code: code });
  } finally {
    await db.rpc("gcal_sync_release", { p_business_owner_id: ownerId, p_result: result });
  }
  return result;
}

// Tests import this file without Deno.serve; the Edge runtime always has it.
if (typeof Deno.serve === "function") {
  Deno.serve(async (req) => {
    const origin = req.headers.get("Origin");
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
    if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405, origin);
    if (!Deno.env.get("GCAL_CLIENT_ID") || !Deno.env.get("GCAL_CLIENT_SECRET")) return json({ error: "not_configured" }, 503, origin);

    const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    let owners: string[] = [];
    const secret = req.headers.get("x-gcal-sync-secret");
    if (secret) {
      const { data: ok } = await db.rpc("gcal_sync_secret_ok", { p_secret: secret });
      if (ok !== true) return json({ error: "unauthorized" }, 401, origin);
      const { data } = await db.rpc("gcal_sync_businesses");
      owners = (data ?? []) as string[];
    } else {
      const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
      const { data: userData, error: userError } = await db.auth.getUser(token);
      const memberId = userData?.user?.id;
      if (userError || !memberId) return json({ error: "unauthorized" }, 401, origin);
      const { data: context } = await db.rpc("gcal_member_context", { p_member_id: memberId });
      const owner = (context ?? [])[0]?.business_owner_id as string | undefined;
      if (!owner) return json({ error: "forbidden" }, 403, origin);
      owners = [owner];
    }

    const results = [];
    for (const owner of owners) {
      try {
        results.push(await runFor(db, owner));
      } catch {
        results.push({ ok: false, error: "server_error" });
      }
    }
    console.log(JSON.stringify({ fn: "gcal-sync", trigger: secret ? "cron" : "app", results }));
    return json({ results }, 200, origin);
  });
}
