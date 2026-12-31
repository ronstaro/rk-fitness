import { useState } from "react";
import {
  fetchGoogleCalendarStatus,
  googleCalendarErrorMessage,
  relinkGoogleEvent,
  setGoogleSync,
  syncGoogleNow,
} from "../services/googleCalendarService.js";

const WRITABLE = new Set(["owner", "writer"]);

function formatWhen(value) {
  if (!value) return "";
  return new Date(value).toLocaleString("he-IL", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
}

function formatSessionDate(date, time) {
  return `${new Date(`${date}T12:00:00`).toLocaleDateString("he-IL", { weekday: "short", day: "numeric", month: "numeric" })} · ${time}`;
}

// Part of the Google Calendar card: two-way sync of training sessions.
// Off by default; the owner turns it on and chooses where sessions go.
export default function GoogleSyncSection({ status, onStatus }) {
  const writable = status.calendars.filter((calendar) => WRITABLE.has(calendar.access_role));
  const [target, setTarget] = useState(status.target_calendar_id || writable[0]?.id || "");
  const [home, setHome] = useState(status.home_calendar_id || "");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function refresh() {
    onStatus(await fetchGoogleCalendarStatus());
  }

  async function save(enabled) {
    if (busy) return;
    setError("");
    setNotice("");
    setBusy(enabled ? "enable" : "disable");
    try {
      onStatus(await setGoogleSync({ enabled, targetCalendarId: target, homeCalendarId: home }));
      if (enabled) {
        await syncGoogleNow().catch(() => null);
        await refresh();
        setNotice("הסנכרון פעיל. אימונים מהאפליקציה נכנסים ליומן, ושינויי שעה ביומן חוזרים לאפליקציה.");
      } else {
        setNotice("הסנכרון כבוי. האירועים שכבר ביומן נשארים שם.");
      }
    } catch (saveError) {
      console.warn("Google sync settings failed:", saveError?.code);
      setError(saveError?.code === "bad_calendar" ? "צריך לבחור יומן מתוך היומנים המחוברים." : googleCalendarErrorMessage(saveError));
    } finally {
      setBusy("");
    }
  }

  async function syncNow() {
    if (busy) return;
    setError("");
    setNotice("");
    setBusy("sync");
    try {
      await syncGoogleNow();
      await refresh();
      setNotice("הסנכרון הסתיים.");
    } catch {
      setError("לא ניתן לסנכרן כרגע. הסנכרון האוטומטי ינסה שוב בעוד כמה דקות.");
    } finally {
      setBusy("");
    }
  }

  async function relink(sessionId) {
    if (busy) return;
    setError("");
    setNotice("");
    setBusy(`relink:${sessionId}`);
    try {
      await relinkGoogleEvent(sessionId);
      await syncGoogleNow().catch(() => null);
      await refresh();
      setNotice("האימון הוחזר ליומן.");
    } catch (relinkError) {
      setError(googleCalendarErrorMessage(relinkError));
    } finally {
      setBusy("");
    }
  }

  if (!status.sync_available) return null;

  const canManage = status.can_manage;
  const issues = status.sync_issues ?? [];

  return (
    <div className="gcal-sync">
      <div className="gcal-sync-head">
        <strong>סנכרון אימונים ליומן</strong>
        <span className={`push-settings-tag ${status.sync_enabled ? "" : "off"}`}>{status.sync_enabled ? "פעיל" : "כבוי"}</span>
      </div>
      <p className="gcal-sync-text">
        אימון שנקבע, משתנה או מבוטל באפליקציה מתעדכן ביומן. אם מזיזים אימון ביומן, השעה מתעדכנת גם באפליקציה. אירועים אחרים ביומן לא משתנים, ולמתאמנים לא נשלחות הזמנות.
      </p>

      {canManage && !status.sync_enabled && (
        <div className="gcal-sync-form">
          {writable.length === 0 ? (
            <p className="push-settings-hint gcal-settings-warning">אין יומן עם הרשאת עריכה. בוחרים יומן אחר ב"בחירת יומנים".</p>
          ) : (
            <>
              <label className="form-group">
                <span className="form-label">אימונים חדשים ייכנסו ליומן</span>
                <select className="form-select" value={target} onChange={(event) => setTarget(event.target.value)} disabled={Boolean(busy)}>
                  {writable.map((calendar) => (
                    <option value={calendar.id} key={calendar.id}>{calendar.summary || calendar.id}</option>
                  ))}
                </select>
              </label>
              <label className="form-group">
                <span className="form-label">אימונים בבית המתאמן</span>
                <select className="form-select" value={home} onChange={(event) => setHome(event.target.value)} disabled={Boolean(busy)}>
                  <option value="">לאותו יומן</option>
                  {writable.filter((calendar) => calendar.id !== target).map((calendar) => (
                    <option value={calendar.id} key={calendar.id}>{calendar.summary || calendar.id}</option>
                  ))}
                </select>
              </label>
              <button type="button" className="btn btn-primary push-settings-button" disabled={Boolean(busy) || !target} onClick={() => save(true)}>
                {busy === "enable" ? "מפעילה..." : "הפעלת סנכרון"}
              </button>
            </>
          )}
        </div>
      )}

      {status.sync_enabled && (
        <>
          <ul className="push-settings-devices">
            <li>
              <div>
                <span>אימונים חדשים</span>
                <small>{status.calendars.find((calendar) => calendar.id === status.target_calendar_id)?.summary || "יומן"}</small>
              </div>
            </li>
            {status.home_calendar_id && (
              <li>
                <div>
                  <span>אימונים בבית המתאמן</span>
                  <small>{status.calendars.find((calendar) => calendar.id === status.home_calendar_id)?.summary || "יומן"}</small>
                </div>
              </li>
            )}
          </ul>
          {status.last_sync_run_at && (
            <p className="push-settings-hint">
              {status.last_sync_ok === false ? "הסנכרון האחרון לא הצליח. ננסה שוב אוטומטית. " : "סונכרן לאחרונה: "}
              {formatWhen(status.last_sync_run_at)}
            </p>
          )}
          {issues.length > 0 && (
            <div className="gcal-sync-issues" role="status">
              <strong>נמחקו מהיומן ב-Google, אבל עדיין קיימים באפליקציה</strong>
              <ul>
                {issues.map((issue) => (
                  <li key={issue.session_id}>
                    <span>{issue.trainee_name} · {formatSessionDate(issue.session_date, issue.start_time)}</span>
                    {canManage && (
                      <button type="button" className="btn btn-outline btn-sm" disabled={Boolean(busy)} onClick={() => relink(issue.session_id)}>
                        {busy === `relink:${issue.session_id}` ? "מחזירה..." : "להחזיר ליומן"}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              <small>אם האימון בוטל, מבטלים אותו בלוח הזמנים של האפליקציה.</small>
            </div>
          )}
          <div className="push-settings-actions">
            <button type="button" className="btn btn-outline push-settings-button test" disabled={Boolean(busy)} onClick={syncNow}>
              {busy === "sync" ? "מסנכרנת..." : "סנכרון עכשיו"}
            </button>
            {canManage && (
              <button type="button" className="btn btn-outline push-settings-button" disabled={Boolean(busy)} onClick={() => save(false)}>
                {busy === "disable" ? "מכבה..." : "כיבוי הסנכרון"}
              </button>
            )}
          </div>
        </>
      )}

      {notice && <p className="push-settings-notice" role="status">{notice}</p>}
      {error && <p className="push-settings-error" role="alert">{error}</p>}
    </div>
  );
}
