import { useEffect, useState } from "react";
import AppIcon from "./AppIcon.jsx";
import GoogleSyncSection from "./GoogleSyncSection.jsx";
import { takeGoogleOAuthCallback } from "../lib/googleOAuthCallback.js";
import {
  disconnectGoogleCalendar,
  fetchGoogleCalendarList,
  fetchGoogleCalendarStatus,
  finishGoogleCalendarConnect,
  googleCalendarErrorMessage,
  selectGoogleCalendars,
  startGoogleCalendarConnect,
} from "../services/googleCalendarService.js";

const MAX_CALENDARS = 5;
const ROLE_LABELS = { owner: "בעלים", writer: "עריכה", reader: "צפייה", freeBusyReader: "פנוי/תפוס" };

function formatSync(value) {
  if (!value) return "";
  return new Date(value).toLocaleString("he-IL", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
}

// The Google callback is finished once per page load, even when StrictMode
// mounts the card twice: both mounts wait for the same promise.
let pendingFinish = null;

function takeFinishing() {
  if (pendingFinish) return pendingFinish;
  const callback = takeGoogleOAuthCallback();
  if (!callback) return null;
  if (callback.error || !callback.code) {
    pendingFinish = Promise.resolve({
      message: callback.error === "access_denied" ? "החיבור בוטל במסך של Google." : "Google לא השלימה את החיבור. נסו שוב.",
    });
  } else {
    pendingFinish = finishGoogleCalendarConnect(callback.code, callback.state).then(
      (status) => ({ status }),
      (error) => {
        console.warn("Google connect finish failed:", error?.code);
        return { message: googleCalendarErrorMessage(error) };
      },
    );
  }
  return pendingFinish;
}

// Settings card: connects the business to one Google account and chooses the
// training calendars. Stage 1 only reads: the schedule shows the calendar
// and session approval warns about overlaps. Nothing is written to Google.
export default function GoogleCalendarSettings() {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [picker, setPicker] = useState(null); // { calendars, selected } while choosing
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let active = true;
    const finishing = takeFinishing();

    async function load() {
      setLoading(true);
      setLoadError("");
      try {
        if (finishing) {
          setBusy("finish");
          const outcome = await finishing;
          if (!active) return;
          pendingFinish = null;
          setBusy("");
          if (outcome.status) {
            setStatus(outcome.status);
            setNotice(`החשבון ${outcome.status.google_email} חובר. נשאר לבחור את יומני האימונים.`);
            await openPicker(outcome.status);
            return;
          }
          setError(outcome.message);
        }
        const next = await fetchGoogleCalendarStatus();
        if (active) setStatus(next);
      } catch (loadFailure) {
        console.warn("Google Calendar status failed:", loadFailure?.code);
        if (active) setLoadError(googleCalendarErrorMessage(loadFailure));
      } finally {
        if (active) setLoading(false);
      }
    }

    load();
    return () => {
      active = false;
    };
    // openPicker only reads state setters; reloadKey is the retry trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadKey]);

  async function openPicker(current = status) {
    setError("");
    setBusy("calendars");
    try {
      const calendars = await fetchGoogleCalendarList();
      const chosen = new Set((current?.calendars ?? []).map((calendar) => calendar.id));
      setPicker({ calendars, selected: chosen });
    } catch (pickerError) {
      console.warn("Google calendar list failed:", pickerError?.code);
      setError(googleCalendarErrorMessage(pickerError));
    } finally {
      setBusy("");
    }
  }

  function togglePick(id) {
    setPicker((current) => {
      const selected = new Set(current.selected);
      if (selected.has(id)) selected.delete(id);
      else if (selected.size < MAX_CALENDARS) selected.add(id);
      return { ...current, selected };
    });
  }

  async function savePicker() {
    if (busy) return;
    setError("");
    setNotice("");
    setBusy("select");
    try {
      const ids = picker.calendars.filter((calendar) => picker.selected.has(calendar.id)).map((calendar) => calendar.id);
      const next = await selectGoogleCalendars(ids);
      setStatus(next);
      setPicker(null);
      setNotice(ids.length ? "היומנים נשמרו. האימונים מהם יופיעו בלוח הזמנים." : "לא נבחר יומן. לוח הזמנים לא יציג אירועים מ-Google.");
    } catch (saveError) {
      console.warn("Google calendar select failed:", saveError?.code);
      setError(googleCalendarErrorMessage(saveError));
    } finally {
      setBusy("");
    }
  }

  async function handleConnect() {
    if (busy) return;
    setError("");
    setNotice("");
    setBusy("start");
    try {
      const url = await startGoogleCalendarConnect();
      window.location.assign(url);
    } catch (startError) {
      console.warn("Google connect start failed:", startError?.code);
      setError(googleCalendarErrorMessage(startError));
      setBusy("");
    }
  }

  async function handleDisconnect() {
    if (busy) return;
    setError("");
    setNotice("");
    setBusy("disconnect");
    try {
      const next = await disconnectGoogleCalendar();
      setStatus(next);
      setPicker(null);
      setConfirmDisconnect(false);
      setNotice("החיבור ל-Google נותק. שום דבר ביומן לא נמחק.");
    } catch (disconnectError) {
      console.warn("Google disconnect failed:", disconnectError?.code);
      setError(googleCalendarErrorMessage(disconnectError));
    } finally {
      setBusy("");
    }
  }

  let body;
  if (loading || busy === "finish") {
    body = <div className="push-settings-hint">{busy === "finish" ? "משלימה את החיבור ל-Google..." : "בודקת את החיבור ליומן..."}</div>;
  } else if (loadError) {
    body = (
      <>
        <div className="push-settings-status off">
          <span className="push-settings-dot" />
          <div>
            <strong>לא ניתן לבדוק את החיבור כרגע</strong>
            <span>{loadError}</span>
          </div>
        </div>
        <button type="button" className="btn btn-outline push-settings-button" onClick={() => setReloadKey((key) => key + 1)}>
          נסו שוב
        </button>
      </>
    );
  } else if (picker) {
    body = (
      <>
        <p className="gcal-settings-lead">בחרי את היומנים שבהם נמצאים האימונים (עד {MAX_CALENDARS}).</p>
        {picker.calendars.length === 0 ? (
          <div className="push-settings-hint">לא נמצאו יומנים בחשבון הזה.</div>
        ) : (
          <ul className="gcal-calendar-list">
            {picker.calendars.map((calendar) => {
              const checked = picker.selected.has(calendar.id);
              return (
                <li key={calendar.id}>
                  <label>
                    <input type="checkbox" checked={checked} onChange={() => togglePick(calendar.id)} disabled={busy === "select"} />
                    <span className="gcal-calendar-color" style={{ background: calendar.color || "#7C2D3E" }} />
                    <span className="gcal-calendar-name">
                      <strong>{calendar.summary || "יומן ללא שם"}</strong>
                      <small>{calendar.primary ? "היומן הראשי · " : ""}{ROLE_LABELS[calendar.access_role] || calendar.access_role}</small>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}
        <div className="push-settings-actions">
          <button type="button" className="btn btn-primary push-settings-button" disabled={Boolean(busy)} onClick={savePicker}>
            {busy === "select" ? "שומרת..." : "שמירת היומנים"}
          </button>
          {status?.calendars?.length > 0 && (
            <button type="button" className="btn btn-outline push-settings-button" disabled={Boolean(busy)} onClick={() => setPicker(null)}>
              ביטול
            </button>
          )}
        </div>
      </>
    );
  } else if (status?.connected) {
    const needsReconnect = status.status === "needs_reconnect";
    body = (
      <>
        <div className={`push-settings-status ${needsReconnect ? "blocked" : "on"}`}>
          <span className="push-settings-dot" />
          <div>
            <strong>{needsReconnect ? "החיבור ל-Google פג" : <><AppIcon e="✅" /> מחובר ל-Google</>}</strong>
            <span dir="ltr" className="gcal-settings-email">{status.google_email}</span>
          </div>
        </div>
        {status.calendars.length > 0 ? (
          <ul className="push-settings-devices">
            {status.calendars.map((calendar) => (
              <li key={calendar.id}>
                <div>
                  <span><span className="gcal-calendar-color" style={{ background: calendar.color || "#7C2D3E" }} /> {calendar.summary || "יומן ללא שם"}</span>
                  <small>{ROLE_LABELS[calendar.access_role] || calendar.access_role}</small>
                </div>
                <span className="push-settings-tag">מוצג בלוח הזמנים</span>
              </li>
            ))}
          </ul>
        ) : (
          <div className="push-settings-hint gcal-settings-warning">עוד לא נבחרו יומני אימונים.</div>
        )}
        {status.last_sync_at && !needsReconnect && (
          <p className="push-settings-hint">נקרא לאחרונה: {formatSync(status.last_sync_at)}</p>
        )}
        {!needsReconnect && status.calendars.length > 0 && (
          <GoogleSyncSection status={status} onStatus={setStatus} />
        )}
        {status.can_manage ? (
          confirmDisconnect ? (
            <div className="gcal-disconnect-confirm" role="alertdialog" aria-label="ניתוק היומן">
              <p>לנתק את החיבור ל-Google? האירועים ביומן לא יימחקו, והם פשוט יפסיקו להופיע באפליקציה.</p>
              <div className="push-settings-actions">
                <button type="button" className="btn btn-danger push-settings-button" disabled={Boolean(busy)} onClick={handleDisconnect}>
                  {busy === "disconnect" ? "מנתקת..." : "כן, לנתק"}
                </button>
                <button type="button" className="btn btn-outline push-settings-button" disabled={Boolean(busy)} onClick={() => setConfirmDisconnect(false)}>
                  ביטול
                </button>
              </div>
            </div>
          ) : (
            <div className="push-settings-actions">
              {needsReconnect ? (
                <button type="button" className="btn btn-primary push-settings-button" disabled={Boolean(busy)} onClick={handleConnect}>
                  {busy === "start" ? "פותחת את Google..." : "התחברות מחדש"}
                </button>
              ) : (
                <button type="button" className="btn btn-outline push-settings-button test" disabled={Boolean(busy)} onClick={() => openPicker()}>
                  {busy === "calendars" ? "טוענת יומנים..." : "בחירת יומנים"}
                </button>
              )}
              <button type="button" className="btn btn-outline push-settings-button" disabled={Boolean(busy)} onClick={() => setConfirmDisconnect(true)}>
                ניתוק
              </button>
            </div>
          )
        ) : (
          <p className="push-settings-hint">רק בעלת העסק יכולה לשנות את החיבור.</p>
        )}
      </>
    );
  } else {
    body = (
      <>
        <div className="push-settings-status off">
          <span className="push-settings-dot" />
          <div>
            <strong>היומן לא מחובר</strong>
            <span>האימונים מ-Google יופיעו בלוח הזמנים, ותקבלי אזהרה כשבקשה חופפת לאימון קיים</span>
          </div>
        </div>
        {status?.can_manage ? (
          <>
            <button type="button" className="btn btn-primary push-settings-button" disabled={Boolean(busy)} onClick={handleConnect}>
              {busy === "start" ? "פותחת את Google..." : "חיבור ליומן Google"}
            </button>
            <p className="push-settings-hint">
              בוחרים את חשבון ה-Gmail של היומן. אם מופיע "Google לא אימתה את האפליקציה", לוחצים "מתקדם" ואז "המשך". זו אפליקציה פרטית של העסק.
            </p>
          </>
        ) : (
          <p className="push-settings-hint">רק בעלת העסק יכולה לחבר את היומן.</p>
        )}
      </>
    );
  }

  return (
    <section className="push-settings card gcal-settings" aria-labelledby="gcal-settings-title">
      <h3 id="gcal-settings-title"><AppIcon e="📅" /> יומן Google</h3>
      <p className="push-settings-description">
        {status?.sync_enabled
          ? "האימונים מהיומן מוצגים בלוח הזמנים, ואימונים מהאפליקציה נכנסים ליומן."
          : "האימונים מהיומן מוצגים בלוח הזמנים. עד שמפעילים סנכרון, האפליקציה רק קוראת מהיומן ולא משנה בו דבר."}
      </p>
      {body}
      {notice && <p className="push-settings-notice" role="status">{notice}</p>}
      {error && <p className="push-settings-error" role="alert">{error}</p>}
      <p className="push-settings-hint"><a href="/privacy">מדיניות פרטיות</a></p>
    </section>
  );
}
