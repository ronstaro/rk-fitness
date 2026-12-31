import { supabase } from "../lib/supabase.js";

// Google Calendar (migration 035, Edge Function gcal-admin). The browser
// never sees a Google token: every call goes through the function, which
// checks that the caller is an admin of the business.

async function call(action, payload = {}) {
  const { data, error } = await supabase.functions.invoke("gcal-admin", {
    body: { action, ...payload },
  });
  if (error) {
    let code = "server_error";
    try {
      const body = await error.context?.json?.();
      if (body?.error) code = body.error;
    } catch {
      // Network failure or a non-JSON answer.
    }
    const failure = new Error(code);
    failure.code = code;
    throw failure;
  }
  return data;
}

export function fetchGoogleCalendarStatus() {
  return call("status");
}

export async function startGoogleCalendarConnect() {
  const data = await call("start");
  if (!data?.url) throw Object.assign(new Error("server_error"), { code: "server_error" });
  return data.url;
}

export function finishGoogleCalendarConnect(code, state) {
  return call("finish", { code, state });
}

export async function fetchGoogleCalendarList() {
  const data = await call("calendars");
  return data?.calendars ?? [];
}

export function selectGoogleCalendars(calendarIds) {
  return call("select", { calendar_ids: calendarIds });
}

export function disconnectGoogleCalendar() {
  return call("disconnect");
}

// Events of the chosen calendars between two Date objects (at most 62 days).
export async function fetchGoogleEvents(from, to) {
  const data = await call("events", { time_min: from.toISOString(), time_max: to.toISOString() });
  return data?.events ?? [];
}

export function googleCalendarErrorMessage(error) {
  switch (error?.code) {
    case "forbidden":
      return "רק בעלת העסק או מנהל מורשה יכולים לשנות את החיבור ליומן.";
    case "invalid_grant":
      return "החיבור ל-Google פג. צריך להתחבר מחדש.";
    case "missing_scopes":
      return "לא אושרה גישה ליומן. מתחברים שוב ומסמנים את כל ההרשאות במסך של Google.";
    case "state_invalid":
      return "תוקף ההתחברות פג. לוחצים שוב על \"חיבור ליומן Google\".";
    case "code_exchange_failed":
    case "no_refresh_token":
    case "no_identity":
      return "Google לא השלימה את החיבור. נסו שוב.";
    case "not_connected":
      return "היומן עוד לא מחובר.";
    case "not_configured":
      return "החיבור ליומן עוד לא הוגדר בשרת.";
    case "google_rate_or_permission":
      return "Google חסמה את הבקשה לרגע. נסו שוב בעוד דקה.";
    case "calendar_not_found":
      return "אחד היומנים כבר לא זמין בחשבון הזה.";
    default:
      return "לא ניתן להתחבר ל-Google כרגע. נסו שוב.";
  }
}

// Overlap with a busy, timed Google event. Returns the event or null.
// date "YYYY-MM-DD", startTime "HH:MM", duration in minutes, Israel time.
export function findGoogleConflict(events, date, startTime, duration) {
  if (!events?.length || !date || !startTime) return null;
  const start = new Date(`${date}T${startTime}:00`).getTime();
  const end = start + Number(duration) * 60_000;
  return (
    events.find((event) => {
      if (event.all_day || !event.busy) return false;
      const eventStart = new Date(event.start).getTime();
      const eventEnd = new Date(event.end).getTime();
      return start < eventEnd && end > eventStart;
    }) ?? null
  );
}

// Two-way sync (migration 036). Settings: on/off and where sessions go.
export function setGoogleSync({ enabled, targetCalendarId, homeCalendarId }) {
  return call("set_sync", {
    enabled,
    target_calendar_id: targetCalendarId || null,
    home_calendar_id: homeCalendarId || null,
  });
}

// An event deleted in Google: forget it so the next run creates it again.
export function relinkGoogleEvent(sessionId) {
  return call("relink", { session_id: sessionId });
}

// Runs the sync now instead of waiting for the next 5-minute run. Safe to
// call after every save: it does nothing while the sync is off.
export async function syncGoogleNow() {
  const { data, error } = await supabase.functions.invoke("gcal-sync", { body: {} });
  if (error) throw Object.assign(new Error("sync_failed"), { code: "sync_failed" });
  return data;
}

// Fire and forget, for save handlers.
export function kickGoogleSync() {
  syncGoogleNow().catch(() => {
    // The 5-minute run catches up.
  });
}
