import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchTrainees, createTrainee, updateTrainee, updateTraineeStatus, deleteTrainee, deleteTraineeErrorMessage } from "./services/traineesService.js";
import AppIcon from "./components/AppIcon.jsx";
import { fetchSessions } from "./services/sessionsService.js";
import { fetchActivePrograms } from "./services/programsService.js";
import { fetchPaidPayments } from "./services/financeService.js";
import { PAYMENT_METHODS, onlinePaymentState, onlinePaymentText, paymentMethodLabel } from "./lib/payments.js";
import { countWorkoutsByProgram, groupProgramsByTrainee, programNamesLabel, weeklyTargetOf } from "./lib/activePrograms.js";
import { currentWeekRange, fetchTraineeHomeData, fetchTraineeProfile, fetchTraineeProgramData } from "./services/traineeHomeService.js";
import { deleteWorkoutLog, fetchCompletedWorkouts, fetchExerciseHistory, fetchOpenWorkout, finishWorkout, saveWorkoutReview, startWorkout, updateWorkoutExercise, updateWorkoutSet, uploadExerciseVideo } from "./services/workoutExecutionService.js";
import Dashboard from "./components/Dashboard.jsx";
import Finance from "./components/Finance.jsx";
import Leads from "./components/Leads.jsx";
import Programs from "./components/Programs.jsx";
import Schedule, { SessionRequestsView } from "./components/Schedule.jsx";
import WeeklyGoals from "./components/WeeklyGoals.jsx";
import TraineeInviteCard from "./components/TraineeInviteCard.jsx";
import ExerciseDemoVideo from "./components/ExerciseDemoVideo.jsx";
import ExerciseHistorySheet from "./components/ExerciseHistorySheet.jsx";
import NotificationSettings from "./components/NotificationSettings.jsx";
import { TraineeSessionRequests } from "./components/SessionRequests.jsx";
import { fetchMySessionRequests, fetchPendingSessionRequestCount } from "./services/sessionRequestsService.js";
import {
  claimNavigationMemory,
  clearNavigationMemory,
  readNavigation,
  useRememberedState,
  writeNavigation,
} from "./lib/navigationMemory.js";
import { syncPushSubscription } from "./lib/pushNotifications.js";
import { onNotificationReviewClick, takePendingReview } from "./lib/reviewLink.js";
import { buildExerciseHistory, buildWorkoutComparisons, compareTopSets, comparisonTagText, detectRecord, exerciseNameKey, latestTrainerFeedback, recordText, topSet, topSetText } from "./lib/exerciseProgress.js";
import { MAX_SPEED_KMH, cardioTargetText, isCardio, roundsText, speedText } from "./lib/cardio.js";
import { GROUP_LETTERS, buildRoundUnits, groupLabel, groupRestSeconds, roundProgress } from "./lib/exerciseGroups.js";
import {
  autoFocusUnitKey,
  currentSetId,
  isExerciseDone,
  isUnitDone,
  previousSummary,
  roundSummary,
  topSpeed,
  topWeight,
  unitKey,
  unitSetCounts,
} from "./lib/workoutFocus.js";
import {
  ADD_REST_SECONDS,
  effectiveRestSeconds,
  extendRest,
  formatRestClock,
  restAfterCompletion,
  restoreRest,
  restPhase,
  restRemainingMs,
  saveStoredRest,
  startRest,
  withSetCompletion,
} from "./lib/restTimer.js";

// Superset / triple set blocks of the trainee screens. A program exercise runs
// for its `sets` rounds, a logged one for its saved set rows; anything that
// is not a valid block comes back as standalone exercises.
const programRoundUnits = (exercises) => buildRoundUnits(exercises, (exercise) => exercise.sets);
const loggedRoundUnits = (exercises) => buildRoundUnits(exercises, (exercise) => exercise.sets.length);

function formatRest(seconds) {
  return seconds == null ? "" : `${seconds} שנ׳`;
}

function groupSummary(unit) {
  const rest = effectiveRestSeconds(groupRestSeconds(unit));
  return `${unit.rounds} סבבים${rest > 0 ? ` · מנוחה אחרי סבב: ${formatRest(rest)}` : ""}`;
}

// The rest timer pinned to the top of the live workout. Guidance only: it
// covers nothing, nothing waits for it, and its buttons are shortcuts. The
// time always comes from the end timestamp, so a phone that was locked or a
// tab in the background shows the right value as soon as it is seen again.
function RestTimerBar({ timer, onAdd, onSkip, onExpire }) {
  const [now, setNow] = useState(() => Date.now());
  const vibratedRef = useRef(null);

  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const interval = window.setInterval(tick, 250);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [timer]);

  const phase = restPhase(timer, now);

  useEffect(() => {
    if (phase === "none") onExpire();
    // One short buzz when the rest ends while the screen is open (Android only).
    if (phase === "done" && vibratedRef.current !== timer.endsAt && document.visibilityState === "visible") {
      vibratedRef.current = timer.endsAt;
      if (now - timer.endsAt < 1500) {
        try { navigator.vibrate?.([180, 90, 180]); } catch { /* not supported */ }
      }
    }
  }, [phase, timer, now, onExpire]);

  if (phase === "none") return null;

  if (phase === "done") {
    return (
      <section className="rest-timer done" role="status" aria-label="זמן המנוחה הסתיים">
        <span className="rest-timer-done-text">✅ אפשר להתחיל · הבא: <b>{timer.nextLabel}</b></span>
        <button type="button" className="rest-timer-close" aria-label="סגירת הודעת המנוחה" onClick={onSkip}>✕</button>
      </section>
    );
  }

  // One thin pinned line: the clock, what comes next and the two shortcuts.
  // The time, the triggers and the stored end time are unchanged.
  const remaining = restRemainingMs(timer, now);
  const progress = timer.durationMs > 0 ? Math.min(100, (remaining / timer.durationMs) * 100) : 0;
  return (
    <section className="rest-timer" aria-label={timer.title}>
      <div className="rest-timer-row">
        <span className="rest-timer-clock" role="timer" aria-label="זמן מנוחה שנותר">{formatRestClock(remaining)}</span>
        <div className="rest-timer-text">
          <strong>{timer.kind === "rounds" ? "מנוחה בין סבבים" : "מנוחה"}</strong>
          <span>הבא: <b>{timer.nextLabel}</b></span>
        </div>
        <div className="rest-timer-actions">
          <button type="button" aria-label={`+${ADD_REST_SECONDS} שנ׳`} onClick={onAdd}>+{ADD_REST_SECONDS}</button>
          <button type="button" className="rest-timer-skip" aria-label="דלג על המנוחה" onClick={onSkip}>דלג</button>
        </div>
      </div>
      <div className="rest-timer-track" aria-hidden="true"><div style={{ width: `${progress}%` }} /></div>
    </section>
  );
}

function activeProgramsLabel(count) {
  return count > 1 ? `${count} תוכניות פעילות` : "תוכנית פעילה";
}

// The program the trainee last opened on the program screen; Home writes it
// when navigating so "פתיחת התוכנית" lands on that program.
const WORKOUT_PROGRAM_KEY = "workout:program";

function isRememberedId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 64;
}

function whatsappLink(phone) {
  let digits = phone.replace(/\D/g, "");

  if (digits.startsWith("00")) {
    digits = digits.slice(2);
  }

  if (digits.startsWith("0")) {
    digits = `972${digits.slice(1)}`;
  }

  return `https://wa.me/${digits}`;
}

function Trainees({ onOpenPrograms }) {
  const STORAGE_KEY = "rk-fitness-trainees";
  const emptyTraineeForm = () => ({
    fullName: "",
    phone: "",
    birthDate: "",
    startDate: "",
    trainingType: "אישי",
    status: "פעיל",
    mainGoal: "",
    successMetric: "",
    notes: "",
    packageName: "",
    packagePrice: "",
    paymentMethod: "",
    paymentStatus: "",
    nextPaymentDate: "",
  });

  const [trainees, setTrainees] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [hasLoadedTrainees, setHasLoadedTrainees] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [formError, setFormError] = useState("");
  const [filter, setFilter] = useState("הכל");
  const [form, setForm] = useState(emptyTraineeForm);
  const [editingTraineeId, setEditingTraineeId] = useState(null);
  const [saving, setSaving] = useState(false);
  const [rowActionId, setRowActionId] = useState(null);
  const [rowError, setRowError] = useState("");
  const [activeProgramsByTrainee, setActiveProgramsByTrainee] = useState({});
  const [sessions, setSessions] = useState([]);
  const [selectedTraineeId, setSelectedTraineeId] = useRememberedState("trainees:selected", "", isRememberedId);
  const [paidPayments, setPaidPayments] = useState([]);
  const [paidPaymentsError, setPaidPaymentsError] = useState(false);
  const actionLockRef = useRef(false);

  async function handleRetry() {
    setLoading(true);
    setLoadError("");

    try {
      const [traineeRows, activePrograms, sessionRows] = await Promise.all([
        fetchTrainees(),
        fetchActivePrograms(),
        fetchSessions(),
      ]);
      setTrainees(traineeRows);
      setSessions(sessionRows);
      setActiveProgramsByTrainee(groupProgramsByTrainee(activePrograms));
      setHasLoadedTrainees(true);
    } catch (err) {
      console.error("Trainees fetch error:", err);
      setLoadError("לא ניתן לטעון את המתאמנים כרגע.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    let active = true;

    async function load() {
      try {
        const [traineeRows, activePrograms, sessionRows] = await Promise.all([
          fetchTrainees(),
          fetchActivePrograms(),
          fetchSessions(),
        ]);
        if (active) {
          setTrainees(traineeRows);
          setSessions(sessionRows);
          setActiveProgramsByTrainee(groupProgramsByTrainee(activePrograms));
          setLoadError("");
          setHasLoadedTrainees(true);
        }
      } catch (err) {
        console.error("Trainees fetch error:", err);
        if (active) {
          setLoadError("לא ניתן לטעון את המתאמנים כרגע.");
        }
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    }

    load();

    return () => {
      active = false;
    };
  }, []);

  // Received payments of online trainees, for their next expected payment.
  const onlineTraineeIds = trainees
    .filter((t) => t.training_type === "אונליין")
    .map((t) => t.id)
    .join(",");
  useEffect(() => {
    if (!hasLoadedTrainees) return;
    let active = true;
    fetchPaidPayments(onlineTraineeIds ? onlineTraineeIds.split(",") : [])
      .then((rows) => {
        if (!active) return;
        setPaidPayments(rows);
        setPaidPaymentsError(false);
      })
      .catch((err) => {
        console.error("Paid payments fetch error:", err);
        if (active) setPaidPaymentsError(true);
      });
    return () => {
      active = false;
    };
  }, [hasLoadedTrainees, onlineTraineeIds]);

  // A remembered trainee that was deleted meanwhile falls back to the list.
  useEffect(() => {
    if (hasLoadedTrainees && selectedTraineeId && !trainees.some((t) => t.id === selectedTraineeId)) {
      setSelectedTraineeId("");
    }
  }, [hasLoadedTrainees, selectedTraineeId, setSelectedTraineeId, trainees]);

  useEffect(() => {
    if (!hasLoadedTrainees) return;

    // Keep the legacy localStorage mirror for backward compatibility.
    // Schedule now reads trainees directly from Supabase.
    const legacyShape = trainees.map((t) => ({
      id: t.id,
      fullName: t.full_name,
      phone: t.phone,
      birthDate: t.birth_date,
      startDate: t.start_date,
      trainingType: t.training_type,
      status: t.status,
      mainGoal: t.main_goal,
      successMetric: t.success_metric,
      notes: t.notes,
      createdAt: t.created_at,
    }));
    localStorage.setItem(STORAGE_KEY, JSON.stringify(legacyShape));
  }, [hasLoadedTrainees, trainees]);

  function handleField(key, value) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  async function handleSave() {
    if (actionLockRef.current || saving || rowActionId) return;

    const fullName = form.fullName.trim();
    const phone = form.phone.trim();
    const startDate = form.startDate.trim();
    const mainGoal = form.mainGoal.trim();
    if (!fullName || !phone || !startDate || !mainGoal) {
      setFormError("שם מלא, טלפון, תאריך התחלה ויעד מרכזי הם שדות חובה");
      return;
    }

    actionLockRef.current = true;
    setSaving(true);
    setFormError("");

    const payload = {
      full_name: fullName,
      phone,
      birth_date: form.birthDate || null,
      start_date: startDate,
      training_type: form.trainingType,
      status: form.status,
      main_goal: mainGoal,
      success_metric: form.successMetric.trim() || null,
      notes: form.notes.trim() || null,
      package_name: form.packageName.trim() || null,
      package_price: form.packagePrice === "" ? null : Number(form.packagePrice),
      payment_method: form.paymentMethod || null,
      payment_status: form.paymentStatus || null,
      next_payment_date: form.nextPaymentDate || null,
    };

    try {
      if (editingTraineeId) {
        const row = await updateTrainee(editingTraineeId, payload);
        setTrainees((prev) =>
          prev.map((t) => (t.id === editingTraineeId ? row : t))
        );
      } else {
        const row = await createTrainee(payload);
        setTrainees((prev) => [row, ...prev]);
      }

      setForm(emptyTraineeForm());
      setEditingTraineeId(null);
      setShowForm(false);
    } catch (err) {
      console.error(editingTraineeId ? "Trainee update error:" : "Trainee create error:", err);
      setFormError(editingTraineeId ? "לא ניתן לשמור את השינויים. נסה שוב." : "לא ניתן לשמור את המתאמן. נסה שוב.");
    } finally {
      actionLockRef.current = false;
      setSaving(false);
    }
  }

  function handleEdit(trainee) {
    if (actionLockRef.current || saving || rowActionId) return;

    setEditingTraineeId(trainee.id);
    setForm({
      fullName: trainee.full_name,
      phone: trainee.phone,
      birthDate: trainee.birth_date || "",
      startDate: trainee.start_date,
      trainingType: trainee.training_type,
      status: trainee.status,
      mainGoal: trainee.main_goal,
      successMetric: trainee.success_metric || "",
      notes: trainee.notes || "",
      packageName: trainee.package_name || "",
      packagePrice: trainee.package_price ?? "",
      paymentMethod: trainee.payment_method || "",
      paymentStatus: trainee.payment_status || "",
      nextPaymentDate: trainee.next_payment_date || "",
    });
    setShowForm(true);
    setFormError("");
  }

  async function handleStatusChange(id, newStatus) {
    if (actionLockRef.current || saving || rowActionId) return;

    actionLockRef.current = true;
    setRowActionId(id);
    setRowError("");

    try {
      const updated = await updateTraineeStatus(id, newStatus);
      setTrainees((prev) =>
        prev.map((t) => (t.id === id ? updated : t))
      );
    } catch (err) {
      console.error("Trainee status update error:", err);
      setRowError("לא ניתן לעדכן את הסטטוס.");
    } finally {
      actionLockRef.current = false;
      setRowActionId(null);
    }
  }

  async function handleDelete(id) {
    if (actionLockRef.current || saving || rowActionId) return;

    const trainee = trainees.find((t) => t.id === id);
    const confirmText = [
      "למחוק את המתאמן לצמיתות?",
      "המתאמן וכל הנתונים הקשורים אליו (אימונים, תוכניות אימון, יומני אימון והזמנות) יימחקו לצמיתות. היסטוריית הכספים תישמר ללא קישור למתאמן.",
      trainee?.user_id
        ? "למתאמן יש חשבון התחברות מקושר: גם החשבון וההרשמה עם כתובת האימייל יימחקו."
        : null,
      "לא ניתן לבטל פעולה זו.",
    ].filter(Boolean).join("\n\n");

    if (!window.confirm(confirmText)) {
      return;
    }

    actionLockRef.current = true;
    setRowActionId(id);
    setRowError("");

    try {
      await deleteTrainee(id);
      setTrainees((prev) => prev.filter((t) => t.id !== id));
    } catch (err) {
      console.warn("Trainee delete failed:", err?.code);
      setRowError(deleteTraineeErrorMessage(err));
    } finally {
      actionLockRef.current = false;
      setRowActionId(null);
    }
  }

  function trainingYears(startDate) {
    if (!startDate) return 0;
    const start = new Date(startDate);
    const now = new Date();
    let years = now.getFullYear() - start.getFullYear();
    const m = now.getMonth() - start.getMonth();
    if (m < 0 || (m === 0 && now.getDate() < start.getDate())) years--;
    return years;
  }

  const actionsLocked = saving || rowActionId !== null;

  const filteredTrainees = filter === "אונליין"
    ? trainees.filter((t) => t.training_type === "אונליין")
    : filter === "אישי"
    ? trainees.filter((t) => t.training_type === "אישי")
    : trainees;

  const statusOptions = ["פעיל", "בהקפאה", "דורש מעקב", "הסתיים"];
  const trainingTypeOptions = ["אישי", "אונליין", "קבוצתי"];
  // A legacy value such as "Bit" stays selectable until it is changed.
  const paymentMethodOptions = form.paymentMethod && !PAYMENT_METHODS.includes(form.paymentMethod)
    ? [form.paymentMethod, ...PAYMENT_METHODS]
    : PAYMENT_METHODS;
  const paymentStatusOptions = ["שולם", "ממתין לתשלום", "באיחור"];
  const selectedTrainee = trainees.find((trainee) => trainee.id === selectedTraineeId);

  function initials(fullName) {
    return fullName
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => part[0])
      .join("");
  }

  function formatDate(value) {
    if (!value) return "לא הוזן";
    return new Date(`${value}T12:00:00`).toLocaleDateString("he-IL");
  }

  function ageFromBirthDate(value) {
    if (!value) return null;
    const birthDate = new Date(`${value}T12:00:00`);
    const today = new Date();
    let age = today.getFullYear() - birthDate.getFullYear();
    const monthDifference = today.getMonth() - birthDate.getMonth();
    if (
      monthDifference < 0 ||
      (monthDifference === 0 && today.getDate() < birthDate.getDate())
    ) {
      age -= 1;
    }
    return age;
  }

  function formatPrice(value) {
    if (value === null || value === undefined || value === "") return "לא הוזן";
    return new Intl.NumberFormat("he-IL", {
      style: "currency",
      currency: "ILS",
      maximumFractionDigits: 2,
    }).format(Number(value));
  }

  function remainingProgramDays(endDate) {
    if (!endDate) return "לא הוגדר";
    const end = new Date(`${endDate}T12:00:00`);
    const today = new Date();
    today.setHours(12, 0, 0, 0);
    const days = Math.ceil((end - today) / 86400000);
    if (days < 0) return "הסתיימה";
    if (days === 0) return "היום";
    return `${days} ימים`;
  }

  function localDateKey(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function sessionStats(traineeId) {
    const today = new Date();
    const weekStart = new Date(today);
    weekStart.setHours(12, 0, 0, 0);
    weekStart.setDate(today.getDate() - today.getDay());
    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekStart.getDate() + 6);

    const monthStart = new Date(today);
    monthStart.setHours(12, 0, 0, 0);
    monthStart.setDate(today.getDate() - 29);

    const traineeSessions = sessions.filter(
      (session) => session.trainee_id === traineeId && session.status !== "בוטל"
    );
    const weekly = traineeSessions.filter(
      (session) =>
        session.session_date >= localDateKey(weekStart) &&
        session.session_date <= localDateKey(weekEnd)
    );
    const lastThirtyDays = traineeSessions.filter(
      (session) =>
        session.session_date >= localDateKey(monthStart) &&
        session.session_date <= localDateKey(today)
    );
    const weeklyCompleted = weekly.filter(
      (session) => session.status === "הושלם"
    ).length;
    const monthlyCompleted = lastThirtyDays.filter(
      (session) => session.status === "הושלם"
    ).length;

    return {
      weeklyPlanned: weekly.length,
      weeklyCompleted,
      weeklyPercent:
        weekly.length === 0 ? 0 : Math.round((weeklyCompleted / weekly.length) * 100),
      monthlyPlanned: lastThirtyDays.length,
      monthlyCompleted,
      monthlyPercent:
        lastThirtyDays.length === 0
          ? 0
          : Math.round((monthlyCompleted / lastThirtyDays.length) * 100),
    };
  }

  function statusClass(status) {
    if (status === "פעיל") return "badge-active";
    if (status === "דורש מעקב") return "badge-danger";
    if (status === "בהקפאה") return "badge-warn";
    return "badge-inactive";
  }

  if (loading) {
    return (
      <div style={{ textAlign: "center", padding: "40px 0", color: "#6A6A6F" }}>
        טוען מתאמנים...
      </div>
    );
  }

  if (loadError) {
    return (
      <div style={{ textAlign: "center", padding: "40px 0" }}>
        <div style={{ color: "#B3261E", marginBottom: 12 }}>
          {loadError}
        </div>
        <button
          onClick={handleRetry}
          style={{
            fontSize: 13,
            padding: "8px 16px",
            borderRadius: 8,
            border: "none",
            background: "#7C2D3E",
            color: "#fff",
            cursor: "pointer",
          }}
        >
          נסה שוב
        </button>
      </div>
    );
  }

  if (selectedTrainee) {
    const activePrograms = activeProgramsByTrainee[selectedTrainee.id] ?? [];
    const stats = sessionStats(selectedTrainee.id);
    const age = ageFromBirthDate(selectedTrainee.birth_date);
    const years = trainingYears(selectedTrainee.start_date);
    const busy = rowActionId === selectedTrainee.id;
    // If the payments could not be loaded, fall back to the manual date.
    const onlinePayment = paidPaymentsError ? null : onlinePaymentState(selectedTrainee, paidPayments);

    return (
      <div className="trainee-profile slide-in">
        <button
          type="button"
          className="btn btn-ghost btn-sm trainee-back-button"
          onClick={() => setSelectedTraineeId("")}
        >
          → חזרה למתאמנים
        </button>

        <section className="trainee-profile-hero">
          <div className="trainee-profile-identity">
            <div className="avatar avatar-lg">{initials(selectedTrainee.full_name)}</div>
            <div>
              <h2>{selectedTrainee.full_name}</h2>
              <div className="trainee-card-badges">
                <span className={`badge ${statusClass(selectedTrainee.status)}`}>
                  {selectedTrainee.status}
                </span>
                <span className="badge badge-new">{selectedTrainee.training_type}</span>
                {activePrograms.length > 0 && <span className="badge badge-burg">{activeProgramsLabel(activePrograms.length)}</span>}
                {years >= 1 && (
                  <span className="badge badge-mustard">
                    {years === 1 ? "שנת אימונים" : `${years} שנות אימונים`}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="trainee-profile-actions">
            {selectedTrainee.phone && (
              <a
                href={whatsappLink(selectedTrainee.phone)}
                target="_blank"
                rel="noreferrer"
                className="btn btn-whatsapp btn-sm"
              >
                WhatsApp
              </a>
            )}
            <button
              type="button"
              className="btn btn-outline btn-sm"
              onClick={() => handleEdit(selectedTrainee)}
              disabled={actionsLocked}
            >
              עריכה
            </button>
            <select
              value={selectedTrainee.status}
              onChange={(event) =>
                handleStatusChange(selectedTrainee.id, event.target.value)
              }
              disabled={actionsLocked}
              className="form-select trainee-status-select"
              aria-label="סטטוס מתאמן"
            >
              {statusOptions.map((status) => (
                <option key={status}>{status}</option>
              ))}
            </select>
          </div>
        </section>

        {selectedTrainee.status === "דורש מעקב" && (
          <div className="alert-strip danger">
            נדרש מעקב מול המתאמן. כדאי לבדוק את האימונים האחרונים וההערות.
          </div>
        )}

        {rowError && <div className="alert-strip danger">{rowError}</div>}

        {showForm && editingTraineeId === selectedTrainee.id && (
          <section className="card trainee-edit-card">
            <div className="section-title"><AppIcon e="✏️" /> עריכת מתאמן</div>
            <div className="form-row">
              <div className="form-group">
                <label className="form-label">שם מלא *</label>
                <input className="form-input" value={form.fullName} onChange={(event) => handleField("fullName", event.target.value)} />
              </div>
              <div className="form-group">
                <label className="form-label">טלפון *</label>
                <input className="form-input" value={form.phone} onChange={(event) => handleField("phone", event.target.value)} />
              </div>
              <div className="form-group">
                <label className="form-label">תאריך לידה</label>
                <input className="form-input" type="date" value={form.birthDate} onChange={(event) => handleField("birthDate", event.target.value)} />
              </div>
              <div className="form-group">
                <label className="form-label">תאריך התחלה *</label>
                <input className="form-input" type="date" value={form.startDate} onChange={(event) => handleField("startDate", event.target.value)} />
              </div>
            </div>
            <div className="form-row">
              <div className="form-group">
                <label className="form-label">סוג אימון</label>
                <select className="form-select" value={form.trainingType} onChange={(event) => handleField("trainingType", event.target.value)}>
                  {trainingTypeOptions.map((type) => <option key={type}>{type}</option>)}
                </select>
              </div>
              <div className="form-group">
                <label className="form-label">יעד מרכזי *</label>
                <input className="form-input" value={form.mainGoal} onChange={(event) => handleField("mainGoal", event.target.value)} />
              </div>
            </div>
            <div className="form-group">
              <label className="form-label">מדד הצלחה</label>
              <input className="form-input" value={form.successMetric} onChange={(event) => handleField("successMetric", event.target.value)} />
            </div>
            <div className="form-group">
              <label className="form-label">הערות</label>
              <textarea className="form-textarea" value={form.notes} onChange={(event) => handleField("notes", event.target.value)} />
            </div>
            <div className="section-title"><AppIcon e="💳" /> חבילה ותשלום</div>
            <div className="form-row">
              <div className="form-group">
                <label className="form-label">שם החבילה</label>
                <input className="form-input" value={form.packageName} onChange={(event) => handleField("packageName", event.target.value)} placeholder="למשל: 10 אימונים אישיים" />
              </div>
              <div className="form-group">
                <label className="form-label">מחיר החבילה</label>
                <input className="form-input" type="number" min="0" step="0.01" value={form.packagePrice} onChange={(event) => handleField("packagePrice", event.target.value)} placeholder="₪" />
              </div>
              <div className="form-group">
                <label className="form-label">אמצעי תשלום רגיל</label>
                <select className="form-select" value={form.paymentMethod} onChange={(event) => handleField("paymentMethod", event.target.value)}>
                  <option value="">לא הוגדר</option>
                  {paymentMethodOptions.map((method) => <option key={method} value={method}>{paymentMethodLabel(method)}</option>)}
                </select>
              </div>
              <div className="form-group">
                <label className="form-label">סטטוס תשלום</label>
                <select className="form-select" value={form.paymentStatus} onChange={(event) => handleField("paymentStatus", event.target.value)}>
                  <option value="">לא הוגדר</option>
                  {paymentStatusOptions.map((status) => <option key={status}>{status}</option>)}
                </select>
              </div>
              <div className="form-group">
                <label className="form-label">תשלום הבא</label>
                <input className="form-input" type="date" value={form.nextPaymentDate} onChange={(event) => handleField("nextPaymentDate", event.target.value)} />
              </div>
            </div>
            {formError && <div className="alert-strip danger">{formError}</div>}
            <div className="flex-gap">
              <button type="button" className="btn btn-primary btn-sm" onClick={handleSave} disabled={actionsLocked}>
                {saving ? "שומר..." : "שמור שינויים"}
              </button>
              <button type="button" className="btn btn-outline btn-sm" onClick={() => { setShowForm(false); setEditingTraineeId(null); setFormError(""); }} disabled={saving}>
                ביטול
              </button>
            </div>
          </section>
        )}

        <div className="trainee-profile-grid">
          <div className="trainee-profile-column">
            <section className="card trainee-detail-card">
              <div className="section-title"><AppIcon e="👤" /> פרטים אישיים</div>
              <div className="trainee-detail-list">
                <div><span className="trainee-detail-icon"><AppIcon e="📞" /></span><span><small>טלפון</small><strong>{selectedTrainee.phone || "לא הוזן"}</strong></span></div>
                <div><span className="trainee-detail-icon"><AppIcon e="🎂" /></span><span><small>גיל</small><strong>{age ?? "לא הוזן"}</strong></span></div>
                <div><span className="trainee-detail-icon"><AppIcon e="📅" /></span><span><small>תאריך לידה</small><strong>{formatDate(selectedTrainee.birth_date)}</strong></span></div>
                <div><span className="trainee-detail-icon"><AppIcon e="🏁" /></span><span><small>תחילת אימון</small><strong>{formatDate(selectedTrainee.start_date)}</strong></span></div>
                <div><span className="trainee-detail-icon"><AppIcon e="🏋️" /></span><span><small>מסלול</small><strong>{selectedTrainee.training_type}</strong></span></div>
                <div><span className="trainee-detail-icon"><AppIcon e="🎯" /></span><span><small>יעד מרכזי</small><strong>{selectedTrainee.main_goal || "לא הוזן"}</strong></span></div>
                <div><span className="trainee-detail-icon"><AppIcon e="📈" /></span><span><small>מדד הצלחה</small><strong>{selectedTrainee.success_metric || "לא הוזן"}</strong></span></div>
              </div>
            </section>

            <TraineeInviteCard
              traineeId={selectedTrainee.id}
              traineeName={selectedTrainee.full_name}
              isLinked={Boolean(selectedTrainee.user_id)}
              whatsappUrl={selectedTrainee.phone ? whatsappLink(selectedTrainee.phone) : ""}
            />

            <section className="card trainee-detail-card">
              <div className="section-title"><AppIcon e="💳" /> חבילה ותשלום</div>
              <div className="trainee-detail-list">
                <div><span className="trainee-detail-icon"><AppIcon e="📦" /></span><span><small>חבילה</small><strong>{selectedTrainee.package_name || "לא הוזן"}</strong></span></div>
                <div><span className="trainee-detail-icon"><AppIcon e="💰" /></span><span><small>מחיר</small><strong>{formatPrice(selectedTrainee.package_price)}</strong></span></div>
                <div><span className="trainee-detail-icon"><AppIcon e="💳" /></span><span><small>אמצעי תשלום רגיל</small><strong>{paymentMethodLabel(selectedTrainee.payment_method) || "לא הוזן"}</strong></span></div>
                <div><span className="trainee-detail-icon"><AppIcon e="✅" /></span><span><small>סטטוס</small><strong>{selectedTrainee.payment_status || "לא הוזן"}</strong></span></div>
                {onlinePayment ? (
                  <div>
                    <span className="trainee-detail-icon"><AppIcon e="🗓️" /></span>
                    <span>
                      <small>תשלום הבא</small>
                      <strong>
                        {onlinePayment.nextDate
                          ? `${formatDate(onlinePayment.nextDate)} · ${onlinePaymentText(onlinePayment)}`
                          : "אין עדיין תשלום שהתקבל"}
                      </strong>
                      <small className={`trainee-next-payment-note${onlinePayment.status === "overdue" ? " overdue" : ""}`}>
                        {onlinePayment.source === "calculated"
                          ? `לפי התשלום האחרון שהתקבל (${formatDate(onlinePayment.anchorDate)})`
                          : onlinePayment.source === "manual"
                            ? "תאריך ידני מהפרופיל"
                            : "יחושב אוטומטית אחרי שיסומן תשלום ב״כספים״"}
                        {onlinePayment.hasFuturePaidAt && " · יש תשלום עם תאריך עתידי שלא נכלל בחישוב"}
                      </small>
                    </span>
                  </div>
                ) : (
                  <div><span className="trainee-detail-icon"><AppIcon e="🗓️" /></span><span><small>תשלום הבא</small><strong>{formatDate(selectedTrainee.next_payment_date)}</strong></span></div>
                )}
              </div>
            </section>
          </div>

          <div className="trainee-profile-column">
            <section className="card trainee-detail-card">
              <div className="section-title"><AppIcon e="📋" /> {activePrograms.length > 1 ? "תוכניות אימון" : "תוכנית אימון"}</div>
              {activePrograms.length > 0 ? (
                <>
                  {activePrograms.length > 1 && (
                    <p className="muted text-sm trainee-programs-total">
                      יעד שבועי כולל: {weeklyTargetOf(activePrograms) || "לא הוגדר"}
                    </p>
                  )}
                  {activePrograms.map((activeProgram) => (
                    <div className="trainee-profile-program" key={activeProgram.id}>
                      <div className="trainee-program-name">{activeProgram.name}</div>
                      <dl className="trainee-detail-list mt-16">
                        <div><dt>מטרת התוכנית</dt><dd>{activeProgram.goal || "לא הוזנה"}</dd></div>
                        <div><dt>התחלה</dt><dd>{formatDate(activeProgram.start_date)}</dd></div>
                        <div><dt>סיום</dt><dd>{formatDate(activeProgram.end_date)}</dd></div>
                        <div><dt>משך</dt><dd>{activeProgram.duration_weeks ? `${activeProgram.duration_weeks} שבועות` : "לא הוגדר"}</dd></div>
                        <div><dt>אימונים בשבוע</dt><dd>{activeProgram.sessions_per_week || "לא הוגדר"}</dd></div>
                        <div><dt>ימים שנותרו</dt><dd>{remainingProgramDays(activeProgram.end_date)}</dd></div>
                      </dl>
                    </div>
                  ))}
                  <button
                    type="button"
                    className="btn btn-outline btn-sm mt-16"
                    onClick={() => onOpenPrograms(selectedTrainee.id)}
                  >
                    {activePrograms.length > 1 ? "פתח תוכניות" : "פתח תוכנית"}
                  </button>
                </>
              ) : (
                <>
                  <div className="trainee-unavailable-state">אין תוכנית פעילה.</div>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm mt-16"
                    onClick={() => onOpenPrograms(selectedTrainee.id)}
                  >
                    צור תוכנית
                  </button>
                </>
              )}
            </section>

            <section className="card trainee-detail-card">
              <div className="section-title"><AppIcon e="📈" /> התקדמות</div>
              <div className="trainee-progress-row">
                <div className="flex-between">
                  <span className="muted text-sm">השלמה שבועית</span>
                  <strong>{stats.weeklyCompleted}/{stats.weeklyPlanned}</strong>
                </div>
                <div className="progress-bar">
                  <div
                    className={`progress-fill ${stats.weeklyPercent >= 75 ? "green" : stats.weeklyPercent >= 40 ? "warn" : "danger"}`}
                    style={{ width: `${stats.weeklyPercent}%` }}
                  />
                </div>
              </div>
              <div className="trainee-progress-row">
                <div className="flex-between">
                  <span className="muted text-sm">עקביות ב־30 הימים האחרונים</span>
                  <strong>
                    {stats.monthlyPlanned === 0 ? "אין נתונים" : `${stats.monthlyPercent}%`}
                  </strong>
                </div>
                <div className="progress-bar">
                  <div
                    className={`progress-fill ${stats.monthlyPercent >= 75 ? "green" : stats.monthlyPercent >= 40 ? "warn" : "danger"}`}
                    style={{ width: `${stats.monthlyPercent}%` }}
                  />
                </div>
              </div>
            </section>

            <section className="card trainee-detail-card">
              <div className="section-title"><AppIcon e="📝" /> הערות</div>
              <div className={selectedTrainee.notes ? "trainee-notes" : "trainee-unavailable-state"}>
                {selectedTrainee.notes || "אין הערות עדיין."}
              </div>
            </section>
          </div>
        </div>

        <div className="trainee-danger-zone">
          <button
            type="button"
            className="btn btn-danger btn-sm"
            onClick={() => handleDelete(selectedTrainee.id)}
            disabled={actionsLocked || busy}
          >
            מחק מתאמן
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="trainees-page slide-in">
      <div className="trainees-page-header">
        <div>
          <h2>מתאמנים</h2>
          <p>{trainees.filter((trainee) => trainee.status === "פעיל").length} מתאמנים פעילים</p>
        </div>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => {
            setEditingTraineeId(null);
            setForm(emptyTraineeForm());
            setShowForm(true);
            setFormError("");
          }}
          disabled={actionsLocked}
        >
          + הוסף מתאמן
        </button>
      </div>

      {showForm && (
        <div className="card trainees-form-card">
          <div className="section-title"><AppIcon e={editingTraineeId ? "✏️" : "👤"} /> {editingTraineeId ? "עריכת מתאמן" : "הוספת מתאמן חדש"}</div>
          <div className="form-row">
            <div className="form-group">
              <label className="form-label">שם מלא *</label>
              <input value={form.fullName} onChange={(e) => handleField("fullName", e.target.value)} className="form-input" placeholder="שם מלא" />
            </div>
            <div className="form-group">
              <label className="form-label">טלפון *</label>
              <input value={form.phone} onChange={(e) => handleField("phone", e.target.value)} className="form-input" placeholder="05X-XXXXXXX" />
            </div>
            <div className="form-group">
              <label className="form-label">תאריך לידה</label>
              <input type="date" value={form.birthDate} onChange={(e) => handleField("birthDate", e.target.value)} className="form-input" />
            </div>
            <div className="form-group">
              <label className="form-label">תאריך התחלה *</label>
              <input type="date" value={form.startDate} onChange={(e) => handleField("startDate", e.target.value)} className="form-input" />
            </div>
            <div className="form-group">
              <label className="form-label">סוג אימון</label>
              <select value={form.trainingType} onChange={(e) => handleField("trainingType", e.target.value)} className="form-select">
                {trainingTypeOptions.map((o) => <option key={o}>{o}</option>)}
              </select>
            </div>
            <div className="form-group">
              <label className="form-label">סטטוס</label>
              <select value={form.status} onChange={(e) => handleField("status", e.target.value)} className="form-select">
                {statusOptions.map((o) => <option key={o}>{o}</option>)}
              </select>
            </div>
          </div>
          <div className="form-group">
            <label className="form-label">יעד מרכזי *</label>
            <input value={form.mainGoal} onChange={(e) => handleField("mainGoal", e.target.value)} className="form-input" placeholder="יעד מרכזי" />
          </div>
          <div className="form-group">
            <label className="form-label">מדד הצלחה</label>
            <input value={form.successMetric} onChange={(e) => handleField("successMetric", e.target.value)} className="form-input" placeholder="מדד הצלחה" />
          </div>
          <div className="form-group">
            <label className="form-label">הערות</label>
            <textarea value={form.notes} onChange={(e) => handleField("notes", e.target.value)} className="form-textarea" placeholder="הערות נוספות" />
          </div>
          <div className="section-title"><AppIcon e="💳" /> חבילה ותשלום</div>
          <div className="form-row">
            <div className="form-group">
              <label className="form-label">שם החבילה</label>
              <input value={form.packageName} onChange={(e) => handleField("packageName", e.target.value)} className="form-input" placeholder="למשל: 10 אימונים אישיים" />
            </div>
            <div className="form-group">
              <label className="form-label">מחיר החבילה</label>
              <input type="number" min="0" step="0.01" value={form.packagePrice} onChange={(e) => handleField("packagePrice", e.target.value)} className="form-input" placeholder="₪" />
            </div>
            <div className="form-group">
              <label className="form-label">אמצעי תשלום רגיל</label>
              <select value={form.paymentMethod} onChange={(e) => handleField("paymentMethod", e.target.value)} className="form-select">
                <option value="">לא הוגדר</option>
                {paymentMethodOptions.map((method) => <option key={method} value={method}>{paymentMethodLabel(method)}</option>)}
              </select>
            </div>
            <div className="form-group">
              <label className="form-label">סטטוס תשלום</label>
              <select value={form.paymentStatus} onChange={(e) => handleField("paymentStatus", e.target.value)} className="form-select">
                <option value="">לא הוגדר</option>
                {paymentStatusOptions.map((status) => <option key={status}>{status}</option>)}
              </select>
            </div>
            <div className="form-group">
              <label className="form-label">תשלום הבא</label>
              <input type="date" value={form.nextPaymentDate} onChange={(e) => handleField("nextPaymentDate", e.target.value)} className="form-input" />
            </div>
          </div>
          {formError && <div className="alert-strip danger">{formError}</div>}
          <div className="flex-gap">
            <button onClick={handleSave} disabled={actionsLocked} className="btn btn-primary btn-sm">{saving ? "שומר..." : editingTraineeId ? "שמור שינויים" : "שמור מתאמן"}</button>
            <button onClick={() => { setShowForm(false); setFormError(""); setEditingTraineeId(null); setForm(emptyTraineeForm()); }} disabled={saving} className="btn btn-outline btn-sm">ביטול</button>
          </div>
        </div>
      )}

      <div className="filter-chips trainees-filters">
        {["הכל", "אונליין", "אישי"].map((option) => (
          <button
            type="button"
            key={option}
            className={`filter-chip${filter === option ? " active" : ""}`}
            onClick={() => setFilter(option)}
          >
            {option}
          </button>
        ))}
      </div>

      {rowError && <div className="alert-strip danger">{rowError}</div>}

      {filteredTrainees.length === 0 ? (
        <div className="card empty-state">אין מתאמנים להצגה עדיין</div>
      ) : (
        <div className="trainee-cards-grid">
          {filteredTrainees.map((trainee) => {
            const stats = sessionStats(trainee.id);
            const activePrograms = activeProgramsByTrainee[trainee.id] ?? [];
            const busy = rowActionId === trainee.id;

            return (
              <article
                key={trainee.id}
                className="trainee-card"
                role="button"
                tabIndex={0}
                aria-label={`פתיחת הפרופיל של ${trainee.full_name}`}
                onClick={() => setSelectedTraineeId(trainee.id)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    setSelectedTraineeId(trainee.id);
                  }
                }}
                style={{ opacity: busy ? 0.65 : 1 }}
              >
                <div className="trainee-card-head">
                  <div className="trainee-card-person">
                    <div className="avatar avatar-lg">{initials(trainee.full_name)}</div>
                    <div>
                      <div className="trainee-card-name">{trainee.full_name}</div>
                      <div className="trainee-card-contact">
                        {trainee.phone || "לא הוזן טלפון"}
                      </div>
                    </div>
                  </div>
                  {trainee.phone && (
                    <a
                      href={whatsappLink(trainee.phone)}
                      target="_blank"
                      rel="noreferrer"
                      className="btn btn-whatsapp btn-sm trainee-card-wa"
                      onClick={(event) => event.stopPropagation()}
                    >
                      WA
                    </a>
                  )}
                </div>

                <div className="trainee-card-badges">
                  <span className="badge badge-new">{trainee.training_type}</span>
                  <span className={`badge ${statusClass(trainee.status)}`}>
                    {trainee.status}
                  </span>
                  {activePrograms.length > 0 && <span className="badge badge-burg">{activeProgramsLabel(activePrograms.length)}</span>}
                </div>

                <div className="trainee-card-program">
                  <div>
                    <span className="muted text-xs">{activePrograms.length > 1 ? "תוכניות אימון" : "תוכנית אימון"}</span>
                    <div>{activePrograms.length > 0 ? programNamesLabel(activePrograms) : "אין תוכנית פעילה"}</div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={(event) => {
                      event.stopPropagation();
                      onOpenPrograms(trainee.id);
                    }}
                  >
                    {activePrograms.length > 0 ? "פתח" : "צור"}
                  </button>
                </div>

                <div className="trainee-card-progress">
                  <div className="flex-between">
                    <span className="muted text-sm">השלמה שבועית</span>
                    <strong>
                      {stats.weeklyCompleted}/{stats.weeklyPlanned}
                    </strong>
                  </div>
                  <div className="progress-bar">
                    <div
                      className={`progress-fill ${stats.weeklyPercent >= 75 ? "green" : stats.weeklyPercent >= 40 ? "warn" : "danger"}`}
                      style={{ width: `${stats.weeklyPercent}%` }}
                    />
                  </div>
                </div>

                <div className="trainee-card-footer">
                  <span>{trainee.main_goal || "לא הוגדר יעד"}</span>
                  <span>לפרופיל ←</span>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}


function TraineeProfile() {
  const [profile, setProfile] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let active = true;

    async function loadProfile() {
      setLoading(true);
      setLoadError("");

      try {
        const data = await fetchTraineeProfile();
        if (active) setProfile(data);
      } catch (error) {
        console.warn("Trainee profile fetch failed:", error?.name);
        if (active) setLoadError("לא ניתן לטעון את הפרופיל כרגע.");
      } finally {
        if (active) setLoading(false);
      }
    }

    loadProfile();
    return () => {
      active = false;
    };
  }, [reloadKey]);

  function formatProfileDate(value) {
    if (!value) return "לא הוזן";
    return new Date(`${value}T12:00:00`).toLocaleDateString("he-IL", {
      day: "numeric",
      month: "long",
      year: "numeric",
    });
  }

  function profileAge(value) {
    if (!value) return null;
    const birthDate = new Date(`${value}T12:00:00`);
    const today = new Date();
    let age = today.getFullYear() - birthDate.getFullYear();
    const monthDifference = today.getMonth() - birthDate.getMonth();
    if (monthDifference < 0 || (monthDifference === 0 && today.getDate() < birthDate.getDate())) {
      age -= 1;
    }
    return age >= 0 ? age : null;
  }

  function profileInitials(fullName) {
    return (fullName || "")
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => part[0])
      .join("") || "RK";
  }

  if (loading) {
    return <div className="trainee-home-state">טוען את הפרופיל...</div>;
  }

  if (loadError) {
    return (
      <div className="trainee-home-state">
        <p>{loadError}</p>
        <button type="button" className="btn btn-outline btn-sm" onClick={() => setReloadKey((key) => key + 1)}>
          נסה שוב
        </button>
      </div>
    );
  }

  if (!profile) {
    return (
      <div className="trainee-home-state">
        <strong>החשבון עדיין לא שויך למתאמן</strong>
        <p>יש לפנות למאמנת כדי להשלים את החיבור לחשבון.</p>
      </div>
    );
  }

  const age = profileAge(profile.birth_date);

  return (
    <div className="trainee-profile trainee-self-profile slide-in">
      <section className="trainee-profile-hero">
        <div className="trainee-profile-identity">
          <div className="avatar avatar-lg">{profileInitials(profile.full_name)}</div>
          <div>
            <span className="trainee-self-profile-label">הפרופיל שלי</span>
            <h2>{profile.full_name}</h2>
            <div className="trainee-card-badges">
              <span className="badge badge-new">{profile.training_type || "סוג אימון לא הוגדר"}</span>
            </div>
          </div>
        </div>
        <p className="trainee-self-profile-sync">הפרטים מעודכנים לפי הנתונים אצל רוני</p>
      </section>

      <div className="trainee-profile-grid">
        <section className="card trainee-detail-card">
          <div className="section-title"><AppIcon e="👤" /> פרטים אישיים</div>
          <div className="trainee-detail-list">
            <div><span className="trainee-detail-icon"><AppIcon e="📞" /></span><span><small>טלפון</small><strong>{profile.phone || "לא הוזן"}</strong></span></div>
            <div><span className="trainee-detail-icon"><AppIcon e="🎂" /></span><span><small>גיל</small><strong>{age ?? "לא הוזן"}</strong></span></div>
            <div><span className="trainee-detail-icon"><AppIcon e="📅" /></span><span><small>תאריך לידה</small><strong>{formatProfileDate(profile.birth_date)}</strong></span></div>
            <div><span className="trainee-detail-icon"><AppIcon e="🏁" /></span><span><small>תחילת אימון</small><strong>{formatProfileDate(profile.start_date)}</strong></span></div>
          </div>
        </section>

        <section className="card trainee-detail-card">
          <div className="section-title"><AppIcon e="🏋️" /> פרטי האימון</div>
          <div className="trainee-detail-list">
            <div><span className="trainee-detail-icon"><AppIcon e="🏋️" /></span><span><small>סוג אימון</small><strong>{profile.training_type || "לא הוזן"}</strong></span></div>
            <div><span className="trainee-detail-icon"><AppIcon e="🎯" /></span><span><small>יעד מרכזי</small><strong>{profile.main_goal || "לא הוזן"}</strong></span></div>
            <div><span className="trainee-detail-icon"><AppIcon e="📈" /></span><span><small>מדד הצלחה</small><strong>{profile.success_metric || "לא הוזן"}</strong></span></div>
          </div>
        </section>
      </div>
    </div>
  );
}


// One active program as a card: its weekly target, this week's workouts from
// it, and the way in. An open workout always wins: from any card the action
// is to continue it, and a card of another program says where it is.
function ActiveProgramCard({ program, completed, openWorkout, onOpen, onContinue }) {
  const target = Number(program.sessions_per_week) || 0;
  const percent = target > 0 ? Math.min(100, Math.round((completed / target) * 100)) : 0;
  const startableTypes = program.days.filter((day) => day.exercises.length > 0).length;
  const openHere = Boolean(openWorkout) && openWorkout.source_program_id === program.id;
  const openElsewhere = Boolean(openWorkout) && !openHere;

  return (
    <article className={`trainee-program-card${openHere ? " has-open-workout" : ""}`}>
      <header className="trainee-program-card-header">
        <strong>{program.name}</strong>
        {program.goal && <small>{program.goal}</small>}
      </header>
      <div className="trainee-program-card-meta">
        <span>{target ? `${target} אימונים בשבוע` : "ללא יעד שבועי"}</span>
        <span>{program.days.length === 1 ? "סוג אימון אחד" : `${program.days.length} סוגי אימון`}</span>
      </div>
      <div className="trainee-program-card-progress">
        <small>
          השבוע: <b>{target ? `${completed}/${target}` : completed}</b>
          {target ? "" : completed === 1 ? " אימון" : " אימונים"}
        </small>
        {target > 0 && (
          <div className="progress-bar" aria-hidden="true">
            <div className="progress-fill green" style={{ width: `${percent}%` }} />
          </div>
        )}
      </div>
      {openHere && (
        <p className="trainee-program-card-open"><AppIcon e="▶️" /> אימון פתוח: {openWorkout.day_name}</p>
      )}
      {openElsewhere && (
        <p className="trainee-program-card-open">
          יש לך אימון פתוח ב־{openWorkout.program_name || "תוכנית אחרת"}
        </p>
      )}
      {openWorkout && onContinue ? (
        <button type="button" className="btn btn-primary btn-sm trainee-program-card-action" onClick={onContinue}>
          המשך אימון
        </button>
      ) : onOpen ? (
        <button
          type="button"
          className="btn btn-outline btn-sm trainee-program-card-action"
          onClick={onOpen}
          aria-label={`פתיחת התוכנית ${program.name}`}
        >
          {startableTypes > 0 ? "פתיחת התוכנית" : "צפייה בתוכנית"}
        </button>
      ) : null}
    </article>
  );
}

function TraineeHome({ onNavigate }) {
  const [homeData, setHomeData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [pendingRequests, setPendingRequests] = useState(0);
  const [choosingWorkout, setChoosingWorkout] = useState(false);
  const [startingDayId, setStartingDayId] = useState("");
  const [startError, setStartError] = useState("");

  useEffect(() => {
    let active = true;

    async function loadHome() {
      setLoading(true);
      setLoadError("");

      try {
        const data = await fetchTraineeHomeData();
        if (active) setHomeData(data);
        // The pending hint is optional: if it fails, Home still shows.
        if (data?.trainee) {
          fetchMySessionRequests(data.trainee.id)
            .then((rows) => active && setPendingRequests(rows.filter((row) => row.status === "pending").length))
            .catch(() => {});
        }
      } catch (error) {
        console.warn("Trainee home fetch failed:", error?.name);
        if (active) setLoadError("לא ניתן לטעון את אזור המתאמן כרגע.");
      } finally {
        if (active) setLoading(false);
      }
    }

    loadHome();
    return () => {
      active = false;
    };
  }, [reloadKey]);

  function formatDate(value) {
    if (!value) return "לא הוגדר";
    return new Date(`${value}T12:00:00`).toLocaleDateString("he-IL", {
      day: "numeric",
      month: "short",
    });
  }

  function formatTime(value) {
    return value ? value.slice(0, 5) : "";
  }

  if (loading) {
    return <div className="trainee-home-state">טוען את אזור המתאמן...</div>;
  }

  if (loadError) {
    return (
      <div className="trainee-home-state">
        <p>{loadError}</p>
        <button type="button" className="btn btn-outline btn-sm" onClick={() => setReloadKey((key) => key + 1)}>
          נסה שוב
        </button>
      </div>
    );
  }

  if (!homeData?.trainee) {
    return (
      <div className="trainee-home-state">
        <strong>החשבון עדיין לא שויך למתאמן</strong>
        <p>יש לפנות למאמנת כדי להשלים את החיבור לחשבון.</p>
      </div>
    );
  }

  const {
    trainee,
    sessions,
    programs = [],
    completedWorkoutsThisWeek = 0,
    completedThisWeekByProgram = {},
    openWorkout,
  } = homeData;
  // One program keeps the original Home; several get "התוכניות שלי".
  const singleProgram = programs.length === 1 ? programs[0] : null;
  const multiplePrograms = programs.length > 1;
  // The weekly target is the sum of every active program's weekly target.
  const weeklyTarget = weeklyTargetOf(programs) || sessions.length;
  const progressPercent = weeklyTarget > 0
    ? Math.min(100, Math.round((completedWorkoutsThisWeek / weeklyTarget) * 100))
    : 0;
  // Same rule as the program screen: a workout type without exercises cannot
  // start. Each type keeps the program it belongs to.
  const startableDays = programs.flatMap((program) =>
    program.days
      .filter((day) => day.exercises.length > 0)
      .map((day) => ({ ...day, program }))
  );
  const startablePrograms = programs.filter((program) =>
    startableDays.some((day) => day.program.id === program.id)
  );

  // Navigating clears what the program screen remembered (a menu visit
  // starts fresh), so the chosen program is written right after it, before
  // the program screen mounts and reads it.
  function openProgram(programId) {
    onNavigate("workout");
    writeNavigation(WORKOUT_PROGRAM_KEY, programId);
  }

  // A shortcut into the program screen's flow: the same start RPC (which
  // returns an already-open workout instead of opening a second one), then
  // the workout screen loads and runs the open workout as usual.
  async function startFromHome(day) {
    if (startingDayId) return;
    setStartingDayId(day.id);
    setStartError("");
    try {
      await startWorkout(day.id);
      onNavigate("workout");
      // After this workout ends, the program screen shows its program (see openProgram).
      writeNavigation(WORKOUT_PROGRAM_KEY, day.program.id);
    } catch (error) {
      console.warn("Workout start failed:", error?.name);
      setStartError("לא ניתן להתחיל את האימון כרגע. נסה שוב.");
      setStartingDayId("");
    }
  }

  function handleQuickStart() {
    setStartError("");
    if (openWorkout) {
      onNavigate("workout");
    } else if (startableDays.length === 1) {
      startFromHome(startableDays[0]);
    } else {
      setChoosingWorkout((open) => !open);
    }
  }

  function renderQuickStartChoice(day) {
    return (
      <button
        type="button"
        key={day.id}
        className="trainee-home-quickstart-choice"
        disabled={Boolean(startingDayId)}
        onClick={() => startFromHome(day)}
      >
        <span>{day.day_order}</span>
        <strong>{startingDayId === day.id ? "מתחיל..." : day.name}</strong>
        <small>{day.exercises.length} תרגילים</small>
      </button>
    );
  }

  function renderQuickStart() {
    if (!openWorkout && startableDays.length === 0) {
      return (
        <div className="trainee-home-quickstart-empty" role="status">
          <strong><AppIcon e="🏋️" /> התחלת אימון מרחוק</strong>
          <small>
            {programs.length > 0
              ? "סוגי האימון בתוכנית עדיין בבנייה. כשרוני תוסיף אותם, אפשר יהיה להתחיל מכאן."
              : "אין כרגע תוכנית פעילה. כשרוני תפעיל עבורך תוכנית, אפשר יהיה להתחיל מכאן."}
          </small>
        </div>
      );
    }

    return (
      <div className="trainee-home-quickstart">
        <button
          type="button"
          className="trainee-home-quickstart-button"
          onClick={handleQuickStart}
          disabled={Boolean(startingDayId)}
          aria-expanded={!openWorkout && startableDays.length > 1 ? choosingWorkout : undefined}
        >
          <span className="trainee-home-request-title">
            {openWorkout ? <><AppIcon e="▶️" /> המשך האימון שהתחלת</> : startingDayId ? "מתחיל..." : <><AppIcon e="🏋️" /> התחלת אימון מרחוק</>}
          </span>
          <small>
            {openWorkout
              ? multiplePrograms && openWorkout.program_name
                ? `${openWorkout.day_name} · ${openWorkout.program_name} · הנתונים שמורים`
                : `${openWorkout.day_name} · הנתונים שמורים`
              : startableDays.length === 1
                ? multiplePrograms ? `${startableDays[0].program.name} · ${startableDays[0].name}` : startableDays[0].name
                : startablePrograms.length > 1 ? "בוחרים תוכנית וסוג אימון ומתחילים" : "בוחרים סוג אימון ומתחילים"}
          </small>
        </button>
        {choosingWorkout && !openWorkout && startableDays.length > 1 && (
          <div className="trainee-home-quickstart-choices" role="group" aria-label="בחירת סוג אימון">
            {startablePrograms.length > 1
              ? startablePrograms.map((program) => (
                  <div className="trainee-home-quickstart-program" role="group" aria-label={program.name} key={program.id}>
                    <div className="trainee-home-quickstart-program-name">{program.name}</div>
                    {startableDays
                      .filter((day) => day.program.id === program.id)
                      .map(renderQuickStartChoice)}
                  </div>
                ))
              : startableDays.map(renderQuickStartChoice)}
          </div>
        )}
        {startError && <div className="trainee-workout-feedback error">{startError}</div>}
      </div>
    );
  }

  return (
    <div className="trainee-home">
      <section className="trainee-home-welcome">
        <div>
          <span>שלום {trainee.full_name} 👋</span>
          <h2>{singleProgram ? singleProgram.name : "אזור המתאמן שלך"}</h2>
          <p>{singleProgram?.goal || trainee.main_goal || (multiplePrograms ? "התוכניות והאימונים שלך במקום אחד" : "התוכנית והאימונים שלך במקום אחד")}</p>
        </div>
        <span className="badge badge-burg">{trainee.training_type || "מתאמן"}</span>
      </section>

      {onNavigate && renderQuickStart()}

      {onNavigate && (
        <button type="button" className="trainee-home-request" onClick={() => onNavigate("session-request")}>
          <span className="trainee-home-request-title"><AppIcon e="📅" /> בקשת אימון אישי</span>
          <small>
            {pendingRequests > 0
              ? pendingRequests === 1 ? "יש בקשה שממתינה לאישור" : `יש ${pendingRequests} בקשות שממתינות לאישור`
              : "בוחרים מועד ושולחים לרוני לאישור"}
          </small>
        </button>
      )}

      <div className="trainee-home-metrics">
        <article className="trainee-home-metric">
          <span>אימוני השבוע</span>
          <strong>{completedWorkoutsThisWeek}</strong>
          <small>
            {completedWorkoutsThisWeek === 1 ? "אימון שהושלם" : "אימונים שהושלמו"} מיום ראשון
            {sessions.length > 0 && ` · ${sessions.length} מתוכננים עם רוני`}
          </small>
        </article>
        <article className="trainee-home-metric">
          <span>יעד שבועי</span>
          <strong>{weeklyTarget || "—"}</strong>
          <small>{multiplePrograms ? `סה״כ מ־${programs.length} תוכניות` : singleProgram ? "לפי התוכנית הפעילה" : "טרם הוגדר"}</small>
        </article>
        <article className="trainee-home-metric">
          <span>השלמה</span>
          <strong>{weeklyTarget ? `${progressPercent}%` : "—"}</strong>
          {weeklyTarget > 0 && <small>{completedWorkoutsThisWeek}/{weeklyTarget} מהיעד</small>}
          <div className="progress-bar">
            <div className="progress-fill green" style={{ width: `${progressPercent}%` }} />
          </div>
        </article>
      </div>

      <div className="trainee-home-layout">
        {multiplePrograms ? (
          <section className="card trainee-home-panel">
            <div className="section-title"><AppIcon e="📋" /> התוכניות שלי</div>
            <div className="trainee-program-cards">
              {programs.map((program) => (
                <ActiveProgramCard
                  key={program.id}
                  program={program}
                  completed={completedThisWeekByProgram[program.id] || 0}
                  openWorkout={openWorkout}
                  onOpen={onNavigate ? () => openProgram(program.id) : null}
                  onContinue={onNavigate ? () => onNavigate("workout") : null}
                />
              ))}
            </div>
          </section>
        ) : (
        <section className="card trainee-home-panel">
          <div className="section-title"><AppIcon e="📝" /> התוכנית השבועית</div>
          {!singleProgram ? (
            <div className="trainee-home-empty">אין תוכנית פעילה כרגע</div>
          ) : singleProgram.days.length === 0 ? (
            <div className="trainee-home-empty">התוכנית פעילה, אך עדיין לא נוספו לה סוגי אימון</div>
          ) : (
            <div className="trainee-program-days">
              {singleProgram.days.map((day) => (
                <article className="trainee-program-day" key={day.id}>
                  <div className="trainee-program-day-title">
                    <span>{day.day_order}</span>
                    <div>
                      <strong>{day.name}</strong>
                      <small>{day.exercises.length} תרגילים</small>
                    </div>
                  </div>
                  <div className="trainee-exercise-list">
                    {programRoundUnits(day.exercises).map((unit) => unit.type === "group" ? (
                      <div className="trainee-exercise-group" key={unit.groupId}>
                        <small className="trainee-exercise-group-title">
                          <strong>{groupLabel(unit.exercises.length)}</strong> · {groupSummary(unit)}
                        </small>
                        {unit.exercises.map((exercise, index) => (
                          <div className="trainee-exercise" key={exercise.id}>
                            <span><b className="trainee-group-letter">{GROUP_LETTERS[index]}</b> {exercise.name}</span>
                            <small>{isCardio(exercise) ? speedText(exercise.target_speed_kmh) ?? "אירובי" : `${exercise.reps} חזרות`}</small>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="trainee-exercise" key={unit.exercises[0].id}>
                        <span>{unit.exercises[0].name}</span>
                        <small>{isCardio(unit.exercises[0]) ? cardioTargetText(unit.exercises[0].sets, unit.exercises[0].target_speed_kmh) : `${unit.exercises[0].sets} סטים × ${unit.exercises[0].reps}`}</small>
                      </div>
                    ))}
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
        )}

        <div className="trainee-home-side">
          <section className="card trainee-home-panel">
            <div className="section-title"><AppIcon e="📅" /> אימוני השבוע</div>
            {sessions.length === 0 ? (
              <div className="trainee-home-empty">אין אימונים מתוכננים השבוע</div>
            ) : (
              <div className="trainee-session-list">
                {sessions.map((session) => (
                  <article className="trainee-session" key={session.id}>
                    <div>
                      <strong>{formatDate(session.session_date)} · {formatTime(session.start_time)}</strong>
                      <small>{session.training_type} · {session.duration_minutes} דקות</small>
                    </div>
                    <span className={`badge ${session.status === "הושלם" ? "badge-active" : "badge-new"}`}>
                      {session.status}
                    </span>
                  </article>
                ))}
              </div>
            )}
          </section>

          <section className="card trainee-home-panel">
            <div className="section-title"><AppIcon e="🎯" /> היעד שלי</div>
            <p className="trainee-home-goal">{singleProgram?.goal || trainee.main_goal || "עדיין לא הוגדר יעד"}</p>
            {trainee.success_metric && <small className="muted">מדד הצלחה: {trainee.success_metric}</small>}
            {singleProgram?.end_date && (
              <small className="muted trainee-home-end-date">סיום התוכנית: {formatDate(singleProgram.end_date)}</small>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}


function formatCompletedWorkoutDate(value) {
  if (!value) return "לא הוגדר";
  return new Date(value).toLocaleString("he-IL", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatWorkoutDuration(startedAt, completedAt) {
  if (!startedAt || !completedAt) return "—";
  const minutes = Math.max(0, Math.round((new Date(completedAt) - new Date(startedAt)) / 60000));
  if (minutes < 60) return `${minutes} דקות`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes ? `${hours} ש׳ ${remainingMinutes} דק׳` : `${hours} שעות`;
}

function formatWorkoutDateOnly(value) {
  if (!value) return "";
  return new Date(value).toLocaleDateString("he-IL", { day: "numeric", month: "numeric", year: "numeric" });
}

function deleteWorkoutErrorMessage(error) {
  if (error?.code === "P0002") return "האימון כבר לא קיים או שאי אפשר למחוק אותו. רענני את הרשימה.";
  return "לא הצלחנו למחוק את האימון. נסי שוב.";
}

// In-app confirmation for the irreversible workout delete. Cancel is the
// focused default, and the dialog cannot be dismissed while deleting.
function DeleteWorkoutConfirm({ traineeName, workout, deleting, error, onCancel, onConfirm }) {
  const cancelRef = useRef(null);
  const name = traineeName || "המתאמן";
  const date = formatWorkoutDateOnly(workout.started_at);
  const videoCount = workout.exercises.filter((exercise) => exercise.video_path).length;
  const setCount = workout.exercises.reduce((total, exercise) => total + exercise.sets.length, 0);

  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  useEffect(() => {
    function onKey(event) {
      if (event.key === "Escape" && !deleting) onCancel();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [deleting, onCancel]);

  return (
    <div
      className="modal-overlay"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !deleting) onCancel();
      }}
    >
      <div className="modal delete-workout-modal slide-in" role="alertdialog" aria-modal="true" aria-labelledby="delete-workout-title" aria-describedby="delete-workout-text">
        <div className="delete-workout-icon" aria-hidden="true"><AppIcon e="⚠️" /></div>
        <div className="modal-title" id="delete-workout-title">מחיקת אימון</div>
        <p className="delete-workout-text" id="delete-workout-text">
          למחוק את האימון של <strong>{name}</strong> מתאריך <strong>{date}</strong>? הפעולה אינה ניתנת לביטול.
        </p>
        <ul className="delete-workout-details">
          <li>{workout.day_name} · {workout.program_name}</li>
          <li>
            יימחקו {workout.exercises.length === 1 ? "תרגיל אחד" : `${workout.exercises.length} תרגילים`}
            {setCount > 0 ? ` ו־${setCount === 1 ? "סט אחד" : `${setCount} סטים`} שתועדו` : ""}
            {videoCount > 0 ? `, כולל ${videoCount === 1 ? "סרטון אחד" : `${videoCount} סרטונים`} של המתאמן` : ""}.
          </li>
          <li>האימון ייעלם מההיסטוריה של המתאמן ומהספירה השבועית.</li>
        </ul>
        {error && <div className="alert-strip danger" role="alert">{error}</div>}
        <div className="delete-workout-actions">
          <button ref={cancelRef} type="button" className="btn btn-outline" disabled={deleting} onClick={onCancel}>
            ביטול, להשאיר את האימון
          </button>
          <button type="button" className="btn btn-danger-solid" disabled={deleting} onClick={onConfirm}>
            {deleting ? "מוחק..." : "כן, למחוק לצמיתות"}
          </button>
        </div>
      </div>
    </div>
  );
}

function feedbackDraftsFor(workout) {
  return Object.fromEntries(workout.exercises.map((exercise) => [exercise.id, exercise.trainer_feedback ?? ""]));
}

// reviewMode is the admin's review form; without it the same details are the
// trainee's read-only view with the trainer's saved feedback.
// One quiet line under an exercise in Roni's review: last time versus today,
// and a short tag only when the comparison is fair (see exerciseProgress.js).
function ExerciseComparisonLine({ comparison, workout }) {
  if (!comparison) return null;
  const { previous, current, result } = comparison;
  const tag = comparisonTagText(result);
  const otherProgram = previous.workout.program_name && previous.workout.program_name !== workout.program_name
    ? previous.workout.program_name
    : "";
  return (
    <p className="exercise-compare">
      <span>קודם ({new Date(previous.workout.started_at).toLocaleDateString("he-IL", { day: "numeric", month: "short" })}{otherProgram && ` · ${otherProgram}`}): <bdi dir="ltr">{topSetText(previous.top)}</bdi></span>
      <span>היום: <bdi dir="ltr">{topSetText(current)}</bdi></span>
      {tag && <span className={`exercise-compare-tag ${result.kind}`}>{tag}</span>}
    </p>
  );
}

function CompletedWorkoutDetails({ workout, reviewMode = false, traineeName = "", comparison = null, onReviewed, onDelete, onDirtyChange }) {
  const [exerciseDrafts, setExerciseDrafts] = useState(() => feedbackDraftsFor(workout));
  const [generalDraft, setGeneralDraft] = useState(workout.trainer_feedback ?? "");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [justSaved, setJustSaved] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const isDirty = reviewMode && (
    generalDraft.trim() !== (workout.trainer_feedback ?? "")
    || workout.exercises.some((exercise) => (exerciseDrafts[exercise.id] ?? "").trim() !== (exercise.trainer_feedback ?? ""))
  );

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  async function handleSaveReview() {
    setSaving(true);
    setSaveError("");
    setJustSaved(false);
    try {
      const reviewedAt = await saveWorkoutReview(
        workout.id,
        generalDraft,
        workout.exercises.map((exercise) => ({ id: exercise.id, feedback: exerciseDrafts[exercise.id] ?? "" }))
      );
      const reviewed = {
        ...workout,
        trainer_feedback: generalDraft.trim() || null,
        trainer_reviewed_at: reviewedAt,
        exercises: workout.exercises.map((exercise) => ({
          ...exercise,
          trainer_feedback: (exerciseDrafts[exercise.id] ?? "").trim() || null,
        })),
      };
      onReviewed?.(reviewed);
      setExerciseDrafts(feedbackDraftsFor(reviewed));
      setGeneralDraft(reviewed.trainer_feedback ?? "");
      setJustSaved(true);
    } catch (error) {
      console.warn("Workout review save failed:", error?.name);
      setSaveError("לא הצלחנו לשמור את המשוב. הטקסט נשאר כאן, נסי שוב.");
    } finally {
      setSaving(false);
    }
  }

  function openDeleteConfirm() {
    setDeleteError("");
    setConfirmingDelete(true);
  }

  async function handleDeleteWorkout() {
    setDeleting(true);
    setDeleteError("");
    try {
      await onDelete(workout);
      // On success the card is removed from the list, so no state to reset.
    } catch (error) {
      console.warn("Workout delete failed:", error?.code ?? error?.name);
      setDeleteError(deleteWorkoutErrorMessage(error));
      setDeleting(false);
    }
  }

  function renderExercise(exercise, letter = null) {
    const cardio = isCardio(exercise);
    return (
      <section className="completed-workout-exercise" key={exercise.id}>
        <header>
          <div className="trainee-workout-exercise-name">
            <span>{letter ?? exercise.exercise_order}</span>
            <div>
              <strong>{exercise.exercise_name}</strong>
              {cardio ? (
                <small>יעד: {letter ? speedText(exercise.target_speed_kmh) ?? "ללא מהירות יעד" : cardioTargetText(exercise.prescribed_sets, exercise.target_speed_kmh)}</small>
              ) : (
                <small>יעד: {letter ? "" : `${exercise.prescribed_sets} סטים × `}{exercise.prescribed_reps}{letter ? " חזרות" : ""} · {exercise.target_weight_kg == null ? "ללא משקל יעד" : `${exercise.target_weight_kg} ק״ג`}</small>
              )}
            </div>
          </div>
          <span className={`badge ${isExerciseDone(exercise) ? "badge-active" : "badge-warn"}`}>
            {isExerciseDone(exercise) ? "הושלם" : "חלקי"}
          </span>
        </header>

        {reviewMode && <ExerciseComparisonLine comparison={comparison?.exercises[exercise.id]} workout={workout} />}

        <div className="completed-workout-sets">
          <div className={`completed-workout-set labels ${cardio ? "cardio" : ""}`} aria-hidden="true">
            <span>{letter || cardio ? "סבב" : "סט"}</span>
            {cardio ? <span>מהירות</span> : <><span>משקל</span><span>חזרות</span><span>RIR</span></>}
            <span>מצב</span>
          </div>
          {exercise.sets.map((workoutSet) => (
            <div className={`completed-workout-set ${cardio ? "cardio" : ""}`} key={workoutSet.id}>
              <strong>{workoutSet.set_order}</strong>
              {cardio ? (
                <span>{speedText(workoutSet.speed_kmh) ?? "—"}</span>
              ) : (
                <>
                  <span>{workoutSet.weight_kg == null ? "—" : `${workoutSet.weight_kg} ק״ג`}</span>
                  <span>{workoutSet.completed_reps ?? "—"}</span>
                  <span>{workoutSet.rir ?? "—"}</span>
                </>
              )}
              <span>{workoutSet.is_completed ? "✓" : "—"}</span>
            </div>
          ))}
        </div>

        {exercise.trainee_notes && (
          <p className="completed-workout-note"><AppIcon e="💬" /> {exercise.trainee_notes}</p>
        )}

        {exercise.video_url && (
          <div className="completed-workout-video">
            <span><AppIcon e="📹" /> סרטון מהמתאמן</span>
            <video controls playsInline preload="metadata" src={exercise.video_url}>
              הדפדפן לא תומך בצפייה בסרטון.
            </video>
          </div>
        )}

        {reviewMode ? (
          <label className="workout-review-field">
            <span>משוב על התרגיל</span>
            <textarea
              rows={2}
              maxLength={2000}
              value={exerciseDrafts[exercise.id] ?? ""}
              disabled={saving}
              placeholder="משוב קצר על הביצוע (לא חובה)"
              onChange={(event) => {
                const { value } = event.target;
                setExerciseDrafts((drafts) => ({ ...drafts, [exercise.id]: value }));
                setJustSaved(false);
              }}
            />
          </label>
        ) : exercise.trainer_feedback && (
          <div className="workout-trainer-feedback">
            <strong>המשוב של רוני</strong>
            <p>{exercise.trainer_feedback}</p>
          </div>
        )}
      </section>
    );
  }

  const completedSets = workout.exercises
    .flatMap((exercise) => exercise.sets)
    .filter((workoutSet) => workoutSet.is_completed).length;
  const totalSets = workout.exercises.flatMap((exercise) => exercise.sets).length;

  return (
    <div className="completed-workout-details">
      <div className="completed-workout-summary">
        <article><span>משך</span><strong>{formatWorkoutDuration(workout.started_at, workout.completed_at)}</strong></article>
        <article><span>תרגילים</span><strong>{workout.exercises.length}</strong></article>
        <article><span>סטים שתועדו</span><strong>{completedSets}/{totalSets}</strong></article>
      </div>

      <div className="completed-workout-exercises">
        {loggedRoundUnits(workout.exercises).map((unit) => unit.type === "group" ? (
          <section className="completed-workout-group" key={unit.groupId} aria-label={`${groupLabel(unit.exercises.length)}: ${unit.exercises.map((exercise) => exercise.exercise_name).join(" + ")}`}>
            <header className="completed-workout-group-header">
              <strong>{groupLabel(unit.exercises.length)}</strong>
              <span>{groupSummary(unit)}</span>
            </header>
            {unit.exercises.map((exercise, index) => renderExercise(exercise, GROUP_LETTERS[index]))}
          </section>
        ) : renderExercise(unit.exercises[0]))}
      </div>

      {reviewMode ? (
        <section className="workout-review-general">
          <label className="workout-review-field">
            <span>משוב כללי על האימון</span>
            <textarea
              rows={4}
              maxLength={4000}
              value={generalDraft}
              disabled={saving}
              placeholder="כתבי סיכום, דגשים והמלצות לאימון הבא..."
              onChange={(event) => {
                setGeneralDraft(event.target.value);
                setJustSaved(false);
              }}
            />
          </label>
          <div className="workout-review-actions">
            <div className="workout-review-status" aria-live="polite">
              {saveError ? (
                <span className="workout-review-error">{saveError}</span>
              ) : justSaved ? (
                <span className="workout-review-saved">המשוב נשמר ✓</span>
              ) : isDirty ? (
                <span>יש שינויים שלא נשמרו</span>
              ) : workout.trainer_reviewed_at ? (
                <span>נבדק ב־{formatCompletedWorkoutDate(workout.trainer_reviewed_at)}</span>
              ) : (
                <span>האימון עדיין לא נבדק</span>
              )}
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={saving || deleting || (!isDirty && Boolean(workout.trainer_reviewed_at))}
              onClick={handleSaveReview}
            >
              {saving ? "שומר..." : "שמור משוב"}
            </button>
          </div>
          {onDelete && (
            <div className="workout-delete-row">
              <span>אימון שנפתח או נשלח בטעות? אפשר למחוק אותו לגמרי.</span>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                disabled={saving || deleting}
                onClick={openDeleteConfirm}
              >
                {deleting ? "מוחק..." : <><AppIcon e="🗑" /> מחיקת אימון</>}
              </button>
              {deleteError && !confirmingDelete && <span className="workout-review-error" role="alert">{deleteError}</span>}
            </div>
          )}
          {confirmingDelete && (
            <DeleteWorkoutConfirm
              traineeName={traineeName}
              workout={workout}
              deleting={deleting}
              error={deleteError}
              onCancel={() => {
                setConfirmingDelete(false);
                setDeleteError("");
              }}
              onConfirm={handleDeleteWorkout}
            />
          )}
        </section>
      ) : workout.trainer_feedback ? (
        <div className="workout-trainer-feedback general">
          <strong>משוב כללי מרוני</strong>
          <p>{workout.trainer_feedback}</p>
        </div>
      ) : !workout.trainer_reviewed_at && (
        <p className="workout-review-pending">ממתין לסקירת המאמנת</p>
      )}
    </div>
  );
}

function ReviewBadge({ workout, reviewMode }) {
  if (workout.trainer_reviewed_at) {
    return <span className="badge badge-active">{reviewMode ? "נבדק ✓" : "נבדק על ידי רוני"}</span>;
  }
  return reviewMode
    ? <span className="badge badge-warn">ממתין לסקירה</span>
    : <span className="badge badge-inactive">ממתין לסקירת המאמנת</span>;
}

// Cards show when the workout started: a trainee may press "finish" only the
// next day.
function CompletedWorkoutsList({ workouts, traineeNamesById = {}, emptyText, reviewMode = false, comparisons = null, onWorkoutReviewed, onWorkoutDelete, focusWorkoutId = null, onFocusHandled }) {
  const [openWorkoutId, setOpenWorkoutId] = useState("");
  const openDirtyRef = useRef(false);

  // Opened from a notification: open that workout and scroll to it, unless
  // another card has unsaved feedback.
  useEffect(() => {
    if (!focusWorkoutId || !workouts.some((workout) => workout.id === focusWorkoutId)) return;
    if (!openDirtyRef.current) setOpenWorkoutId(focusWorkoutId);
    window.requestAnimationFrame(() => {
      document.getElementById(`workout-${focusWorkoutId}`)?.scrollIntoView({ block: "start", behavior: "smooth" });
    });
    onFocusHandled?.();
  }, [focusWorkoutId, workouts, onFocusHandled]);

  function toggleWorkout(workoutId) {
    if (
      openDirtyRef.current
      && !window.confirm("יש משוב שלא נשמר. לסגור בכל זאת?")
    ) {
      return;
    }
    openDirtyRef.current = false;
    setOpenWorkoutId(openWorkoutId === workoutId ? "" : workoutId);
  }

  if (workouts.length === 0) {
    return <div className="completed-workouts-empty">{emptyText}</div>;
  }

  return (
    <div className="completed-workouts-list">
      {workouts.map((workout) => {
        const isOpen = openWorkoutId === workout.id;
        const traineeName = traineeNamesById[workout.trainee_id];
        const hasVideo = workout.exercises.some((exercise) => exercise.video_path);
        const comparison = comparisons?.get(workout.id) ?? null;
        return (
          <article className={`card completed-workout-card ${isOpen ? "open" : ""}`} key={workout.id} id={`workout-${workout.id}`}>
            <button
              type="button"
              className="completed-workout-card-toggle"
              aria-expanded={isOpen}
              onClick={() => toggleWorkout(workout.id)}
            >
              <div>
                <strong>{traineeName ? `${traineeName} · ` : ""}{workout.day_name}</strong>
                <small>
                  {workout.program_name} · {formatCompletedWorkoutDate(workout.started_at)}
                  {comparison?.improved > 0 && <span className="exercise-compare-summary up"> · ↑ {comparison.improved === 1 ? "שיפור אחד" : `${comparison.improved} שיפורים`}</span>}
                  {comparison?.lower > 0 && <span className="exercise-compare-summary"> · ↓ {comparison.lower === 1 ? "ירידה אחת" : `${comparison.lower} ירידות`}</span>}
                </small>
              </div>
              <div className="completed-workout-card-badges">
                {hasVideo && <span className="badge badge-burg"><AppIcon e="📹" />&nbsp;סרטון</span>}
                <ReviewBadge workout={workout} reviewMode={reviewMode} />
                <span aria-hidden="true">{isOpen ? "⌃" : "⌄"}</span>
              </div>
            </button>
            {isOpen && (
              <CompletedWorkoutDetails
                workout={workout}
                reviewMode={reviewMode}
                traineeName={traineeName}
                comparison={comparison}
                onReviewed={onWorkoutReviewed}
                onDelete={reviewMode && onWorkoutDelete ? async (target) => {
                  await onWorkoutDelete(target);
                  openDirtyRef.current = false;
                  setOpenWorkoutId("");
                } : undefined}
                onDirtyChange={(dirty) => {
                  openDirtyRef.current = dirty;
                }}
              />
            )}
          </article>
        );
      })}
    </div>
  );
}

function WorkoutHistory({ workouts }) {
  return (
    <section className="workout-history">
      <div className="workout-history-heading">
        <div>
          <h3><AppIcon e="🕘" /> אימונים קודמים</h3>
          <p>האימונים שסיימת נשמרים לצפייה בלבד ואינם ניתנים לעריכה.</p>
        </div>
        <span className="badge badge-new">{workouts.length} אימונים</span>
      </div>
      <CompletedWorkoutsList workouts={workouts} emptyText="עדיין אין אימונים שהושלמו." />
    </section>
  );
}

function Workout() {
  const [programData, setProgramData] = useState(null);
  // Which active program is open when the trainee has more than one.
  const [selectedProgramId, setSelectedProgramId] = useRememberedState(WORKOUT_PROGRAM_KEY, "", isRememberedId);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [startingDayId, setStartingDayId] = useState("");
  const [savingSetIds, setSavingSetIds] = useState({});
  const [savingExerciseIds, setSavingExerciseIds] = useState({});
  const [uploadingVideoIds, setUploadingVideoIds] = useState({});
  const [videoErrors, setVideoErrors] = useState({});
  const [finishing, setFinishing] = useState(false);
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  // Value a workout field had when it got focus; leaving it unchanged saves nothing.
  const focusValueRef = useRef(null);
  // Fields whose last save failed: leaving them again retries even if unchanged.
  const unsavedFieldsRef = useRef(new Set());
  const completionLockRef = useRef(new Set());
  // Rest timer between sets / rounds (src/lib/restTimer.js). Never read by
  // any save or completion: the workout works the same with or without it.
  const [restTimer, setRestTimer] = useState(null);
  const programDataRef = useRef(programData);
  programDataRef.current = programData;
  const activeWorkoutId = programData?.activeWorkout?.id ?? null;

  // Focus mode (src/lib/workoutFocus.js): one exercise or block is open at a
  // time. All of this is screen state only; nothing here is saved, and the
  // open unit after a refresh comes again from the saved sets.
  // openUnit: a unit the trainee opened by hand ({ key, wasDone }), or null
  // for the automatic one (the first unit that is not done yet).
  const [openUnit, setOpenUnit] = useState(null);
  // Where the keyboard focus is: { unitKey, rows }. A finished set or round
  // only collapses once focus has left its row, so it never disappears while
  // the trainee is still typing in it.
  const [focusWithin, setFocusWithin] = useState(null);
  // A finished set or round reopened by a tap, to check or correct it.
  const [expandedRowKey, setExpandedRowKey] = useState(null);
  // The small panel of an exercise: `${exerciseId}:video` or `${exerciseId}:note`.
  const [openTool, setOpenTool] = useState(null);
  const blurTimerRef = useRef(null);
  const unitRefs = useRef(new Map());
  const shownUnitKeyRef = useRef(null);
  // Exercise history (src/lib/exerciseProgress.js), read only and by exercise
  // name key: { status: "loading" | "ready" | "error", sessions, truncated }.
  // Loaded when an exercise opens, never on the first screen load, and never
  // read by any save: the workout works the same if it fails.
  const [exerciseHistory, setExerciseHistory] = useState({});
  const exerciseHistoryRef = useRef(exerciseHistory);
  exerciseHistoryRef.current = exerciseHistory;
  const loadingHistoryRef = useRef(new Set());
  // The open history sheet ({ name }) and the line that opened it.
  const [historySheet, setHistorySheet] = useState(null);
  const historyTriggerRef = useRef(null);

  const liveUnits = programData?.activeWorkout ? loggedRoundUnits(programData.activeWorkout.exercises) : [];
  const liveUnitKeys = liveUnits.map(unitKey);
  let shownUnitKey = autoFocusUnitKey(liveUnits);
  if (openUnit && liveUnitKeys.includes(openUnit.key)) shownUnitKey = openUnit.key;
  // The unit being typed in stays open even when it has just been finished.
  if (focusWithin?.unitKey && liveUnitKeys.includes(focusWithin.unitKey)) shownUnitKey = focusWithin.unitKey;

  // A unit opened by hand goes back to the automatic one once it is finished
  // and left; one that was already finished when opened stays until another
  // is chosen.
  useEffect(() => {
    if (!openUnit) return;
    const workout = programData?.activeWorkout;
    const unit = workout ? loggedRoundUnits(workout.exercises).find((item) => unitKey(item) === openUnit.key) : null;
    if (!unit || (!openUnit.wasDone && isUnitDone(unit) && focusWithin?.unitKey !== openUnit.key)) {
      setOpenUnit(null);
    }
  }, [openUnit, focusWithin, programData]);

  // When another unit opens, its top is brought into view once (iOS Safari
  // does not keep the scroll position when the unit above collapses). Never
  // while a field has focus, so the screen does not move under the keyboard.
  useEffect(() => {
    const previous = shownUnitKeyRef.current;
    shownUnitKeyRef.current = shownUnitKey;
    if (!previous || !shownUnitKey || previous === shownUnitKey) return;
    if (document.activeElement?.closest?.(".trainee-workout-live input, .trainee-workout-live textarea")) return;
    const element = unitRefs.current.get(shownUnitKey);
    if (!element) return;
    const top = element.getBoundingClientRect().top;
    if (top < 0 || top > window.innerHeight * 0.55) {
      element.scrollIntoView({ block: "start", behavior: "smooth" });
    }
  }, [shownUnitKey]);

  useEffect(() => () => window.clearTimeout(blurTimerRef.current), []);

  const loadExerciseHistory = useCallback(async (exerciseName, force = false) => {
    const key = exerciseNameKey(exerciseName);
    const traineeId = programDataRef.current?.trainee?.id;
    if (!key || !traineeId || loadingHistoryRef.current.has(key)) return;
    const cached = exerciseHistoryRef.current[key];
    if (!force && cached && cached.status !== "error") return;
    loadingHistoryRef.current.add(key);
    setExerciseHistory((current) => ({ ...current, [key]: { status: "loading", sessions: [], truncated: false } }));
    try {
      const { rows, truncated } = await fetchExerciseHistory({ traineeId, exerciseName });
      setExerciseHistory((current) => ({ ...current, [key]: { status: "ready", sessions: buildExerciseHistory(rows, exerciseName), feedback: latestTrainerFeedback(rows, exerciseName), truncated } }));
    } catch (error) {
      console.warn("Exercise history fetch failed:", error?.name);
      setExerciseHistory((current) => ({ ...current, [key]: { status: "error", sessions: [], truncated: false } }));
    } finally {
      loadingHistoryRef.current.delete(key);
    }
  }, []);

  // A finished workout becomes history itself, so a new workout starts fresh.
  useEffect(() => {
    setExerciseHistory({});
    setHistorySheet(null);
  }, [activeWorkoutId]);

  // The open exercise (or every member of an open block) loads its history
  // in the background, so a record can be recognised and the sheet opens at once.
  const shownExerciseNames = liveUnits.find((unit) => unitKey(unit) === shownUnitKey)?.exercises.map((exercise) => exercise.exercise_name).join("\n") ?? "";
  useEffect(() => {
    if (!shownExerciseNames) return;
    shownExerciseNames.split("\n").forEach((name) => loadExerciseHistory(name));
  }, [shownExerciseNames, loadExerciseHistory]);

  function openExerciseHistory(exercise, trigger) {
    historyTriggerRef.current = trigger;
    setHistorySheet({ name: exercise.exercise_name });
    loadExerciseHistory(exercise.exercise_name);
  }

  // Closing returns focus to the line that opened the sheet, without scrolling.
  const closeExerciseHistory = useCallback(() => {
    setHistorySheet(null);
    const trigger = historyTriggerRef.current;
    window.requestAnimationFrame(() => {
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    });
  }, []);

  // Roni's latest feedback on this exercise from an earlier workout, shown in
  // the open exercise. Nothing while loading or on error (it is a reminder,
  // not something the trainee must wait for).
  function renderLastFeedback(exercise) {
    const feedback = exerciseHistory[exerciseNameKey(exercise.exercise_name)]?.feedback;
    if (!feedback) return null;
    const date = new Date(feedback.completedAt).toLocaleDateString("he-IL", { day: "numeric", month: "numeric" });
    return (
      <div className="live-last-feedback">
        <strong>המשוב של רוני מהאימון ב־{date}</strong>
        <p>{feedback.text}</p>
      </div>
    );
  }

  // The personal record of an exercise in the open workout, or null. Only with
  // history that loaded completely, and never when the workout holds the same
  // exercise name twice (we could not tell which one it is).
  function exerciseRecord(exercise) {
    const workout = programDataRef.current?.activeWorkout;
    const key = exerciseNameKey(exercise.exercise_name);
    if (!workout || workout.exercises.filter((item) => exerciseNameKey(item.exercise_name) === key).length !== 1) return null;
    const history = exerciseHistory[key];
    return history?.status === "ready" ? detectRecord(history, exercise) : null;
  }

  function openUnitByHand(unit) {
    setExpandedRowKey(null);
    setOpenUnit({ key: unitKey(unit), wasDone: isUnitDone(unit) });
  }

  // Focus is followed on the whole unit; the row is the closest [data-row].
  // A newly focused row is protected at once, but a row that focus left only
  // collapses a moment later: on a phone a tap first moves focus and then
  // clicks (or, on iOS, does not move focus at all), and the screen must not
  // shift between the two.
  function unitFocusProps(key) {
    return {
      onFocus: (event) => {
        window.clearTimeout(blurTimerRef.current);
        const rowKey = event.target.closest?.("[data-row]")?.dataset.row ?? null;
        setFocusWithin((current) => ({
          unitKey: key,
          rows: [rowKey, ...(current?.unitKey === key ? current.rows : [])],
        }));
        blurTimerRef.current = window.setTimeout(() => {
          setFocusWithin((current) => (current?.unitKey === key ? { unitKey: key, rows: [rowKey] } : current));
          setExpandedRowKey((current) => (current && current !== rowKey ? null : current));
        }, 300);
      },
      onBlur: (event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        window.clearTimeout(blurTimerRef.current);
        blurTimerRef.current = window.setTimeout(() => {
          setFocusWithin((current) => (current?.unitKey === key ? null : current));
          setExpandedRowKey(null);
        }, 300);
      },
    };
  }

  function rowIsOpen(rowKey) {
    return Boolean(focusWithin?.rows.includes(rowKey)) || expandedRowKey === rowKey;
  }

  // After a refresh or a return to the screen, the timer of this open workout
  // comes back with its original end time.
  useEffect(() => {
    setRestTimer(activeWorkoutId ? restoreRest(programDataRef.current.activeWorkout) : null);
    if (!activeWorkoutId && programDataRef.current) saveStoredRest(null);
  }, [activeWorkoutId]);

  const changeRestTimer = useCallback((next) => {
    setRestTimer(next);
    saveStoredRest(next);
  }, []);
  const clearRestTimer = useCallback(() => changeRestTimer(null), [changeRestTimer]);

  // A set that just became completed (by its ✓ or by typing a value) starts
  // the rest that follows it, replacing any running one; when no rest follows
  // (last set, mid-round, last round) a running timer simply ends. A set that
  // is unchecked ends the timer it started.
  function handleRestAfterSetChange(exerciseId, setId, wasCompleted, isCompleted) {
    const workout = programDataRef.current?.activeWorkout;
    if (!workout) return;
    // The last rendered state wins over the value captured when the save
    // started, so two fields of one set saved together start a single rest.
    const rendered = workout.exercises
      .find((exercise) => exercise.id === exerciseId)
      ?.sets.find((set) => set.id === setId);
    if ((rendered ? rendered.is_completed : wasCompleted) === isCompleted) return;
    if (!isCompleted) {
      setRestTimer((current) => {
        if (current?.setId !== setId) return current;
        saveStoredRest(null);
        return null;
      });
      return;
    }
    const exercises = withSetCompletion(workout.exercises, exerciseId, setId, true);
    const plan = restAfterCompletion(exercises, exerciseId, setId);
    changeRestTimer(plan ? startRest(plan, workout.id) : null);
  }

  // Leaving the app while typing (tab switch, phone lock) would otherwise keep
  // the value unsaved until the field loses focus, which may never happen.
  useEffect(() => {
    function saveFocusedField() {
      if (document.visibilityState !== "hidden") return;
      const field = document.activeElement;
      if (field?.closest?.(".trainee-workout-live")) field.blur();
    }
    document.addEventListener("visibilitychange", saveFocusedField);
    return () => document.removeEventListener("visibilitychange", saveFocusedField);
  }, []);

  useEffect(() => {
    let active = true;

    async function loadProgram() {
      setLoading(true);
      setLoadError("");

      try {
        const data = await fetchTraineeProgramData();
        const [activeWorkout, completedWorkouts] = data.trainee
          ? await Promise.all([
              fetchOpenWorkout(data.trainee.id),
              fetchCompletedWorkouts({ traineeId: data.trainee.id, limit: 20 }),
            ])
          : [null, []];
        if (active) setProgramData({ ...data, activeWorkout, completedWorkouts });
      } catch (error) {
        console.warn("Trainee program fetch failed:", error?.name);
        if (active) setLoadError("לא ניתן לטעון את תוכנית האימון כרגע.");
      } finally {
        if (active) setLoading(false);
      }
    }

    loadProgram();
    return () => {
      active = false;
    };
  }, [reloadKey]);

  function formatProgramDate(value) {
    if (!value) return "לא הוגדר";
    return new Date(`${value}T12:00:00`).toLocaleDateString("he-IL", {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
  }

  function formatWorkoutStart(value) {
    return new Date(value).toLocaleString("he-IL", {
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function updateSetState(exerciseId, setId, changes) {
    setProgramData((current) => ({
      ...current,
      activeWorkout: {
        ...current.activeWorkout,
        exercises: current.activeWorkout.exercises.map((exercise) =>
          exercise.id === exerciseId
            ? {
                ...exercise,
                sets: exercise.sets.map((set) =>
                  set.id === setId ? { ...set, ...changes } : set
                ),
              }
            : exercise
        ),
      },
    }));
  }

  function updateExerciseState(exerciseId, changes) {
    setProgramData((current) => ({
      ...current,
      activeWorkout: {
        ...current.activeWorkout,
        exercises: current.activeWorkout.exercises.map((exercise) =>
          exercise.id === exerciseId ? { ...exercise, ...changes } : exercise
        ),
      },
    }));
  }

  async function handleStartWorkout(day) {
    setStartingDayId(day.id);
    setActionError("");
    setNotice("");

    try {
      await startWorkout(day.id);
      setNotice(`האימון “${day.name}” התחיל. הנתונים נשמרים אוטומטית.`);
      setReloadKey((key) => key + 1);
    } catch (error) {
      console.warn("Workout start failed:", error?.name);
      setActionError("לא ניתן להתחיל את האימון כרגע. נסה שוב.");
    } finally {
      setStartingDayId("");
    }
  }

  function rememberFocusValue(fieldKey, value) {
    focusValueRef.current = { fieldKey, value: String(value ?? "") };
  }

  function unchangedSinceFocus(fieldKey, value) {
    const focused = focusValueRef.current;
    return focused?.fieldKey === fieldKey
      && focused.value === String(value ?? "")
      && !unsavedFieldsRef.current.has(fieldKey);
  }

  // Counts, not flags: weight and reps of one set may be saving at once.
  function trackSaving(setter, id, delta) {
    setter((current) => ({ ...current, [id]: Math.max(0, (current[id] || 0) + delta) }));
  }

  async function handleSetSave(exerciseId, workoutSet, field) {
    const fieldKey = `${workoutSet.id}:${field}`;
    if (unchangedSinceFocus(fieldKey, workoutSet[field])) return;
    focusValueRef.current = null;
    trackSaving(setSavingSetIds, workoutSet.id, 1);
    setActionError("");

    try {
      const savedSet = await updateWorkoutSet(workoutSet.id, {
        [field]: workoutSet[field],
        is_completed: true,
      });
      // Only the completion comes back into state, so a value typed in the
      // next field while this save was running is not overwritten.
      updateSetState(exerciseId, workoutSet.id, { is_completed: savedSet.is_completed });
      handleRestAfterSetChange(exerciseId, workoutSet.id, workoutSet.is_completed, savedSet.is_completed);
      unsavedFieldsRef.current.delete(fieldKey);
    } catch (error) {
      unsavedFieldsRef.current.add(fieldKey);
      console.warn("Workout set save failed:", error?.name);
      setActionError("אחד הסטים לא נשמר. בדוק את הערך ונסה שוב.");
    } finally {
      trackSaving(setSavingSetIds, workoutSet.id, -1);
    }
  }

  async function handleSetCompletion(exerciseId, workoutSet) {
    if (completionLockRef.current.has(workoutSet.id)) return;
    completionLockRef.current.add(workoutSet.id);
    trackSaving(setSavingSetIds, workoutSet.id, 1);
    setActionError("");

    try {
      const savedSet = await updateWorkoutSet(workoutSet.id, {
        is_completed: !workoutSet.is_completed,
      });
      updateSetState(exerciseId, workoutSet.id, { is_completed: savedSet.is_completed });
      handleRestAfterSetChange(exerciseId, workoutSet.id, workoutSet.is_completed, savedSet.is_completed);
    } catch (error) {
      console.warn("Workout set completion failed:", error?.name);
      setActionError("סימון הסט לא נשמר. נסה שוב.");
    } finally {
      completionLockRef.current.delete(workoutSet.id);
      trackSaving(setSavingSetIds, workoutSet.id, -1);
    }
  }

  async function handleVideoUpload(exercise, file) {
    if (!file) return;

    setUploadingVideoIds((current) => ({ ...current, [exercise.id]: true }));
    setVideoErrors((current) => ({ ...current, [exercise.id]: "" }));

    try {
      const savedVideo = await uploadExerciseVideo({
        traineeId: programData.trainee.id,
        workoutId: programData.activeWorkout.id,
        exerciseId: exercise.id,
        file,
        previousPath: exercise.video_path,
      });
      updateExerciseState(exercise.id, savedVideo);
    } catch (error) {
      console.warn("Workout video upload failed:", error?.name);
      const message = error?.message === "video-too-large"
        ? "הסרטון גדול מ־50MB. אפשר לקצר אותו בגלריה (עריכה ← חיתוך) או לצלם קטע קצר יותר."
        : error?.message === "unsupported-video"
          ? "סוג הסרטון אינו נתמך. אפשר להעלות MP4, MOV, M4V או WebM."
          : "הסרטון לא עלה. החיבור יכול להישמר לאימון ולנסות שוב.";
      setVideoErrors((current) => ({ ...current, [exercise.id]: message }));
    } finally {
      setUploadingVideoIds((current) => ({ ...current, [exercise.id]: false }));
    }
  }

  async function handleExerciseSave(exercise, changes) {
    const noteKey = `${exercise.id}:trainee_notes`;
    trackSaving(setSavingExerciseIds, exercise.id, 1);
    setActionError("");

    try {
      const savedExercise = await updateWorkoutExercise(exercise.id, changes);
      // The note stays as typed locally; only the completion is taken back.
      if (Object.hasOwn(changes, "is_completed")) {
        updateExerciseState(exercise.id, { is_completed: savedExercise.is_completed });
      }
      if (Object.hasOwn(changes, "trainee_notes")) unsavedFieldsRef.current.delete(noteKey);
    } catch (error) {
      if (Object.hasOwn(changes, "trainee_notes")) unsavedFieldsRef.current.add(noteKey);
      console.warn("Workout exercise save failed:", error?.name);
      setActionError("השינוי בתרגיל לא נשמר. נסה שוב.");
    } finally {
      trackSaving(setSavingExerciseIds, exercise.id, -1);
    }
  }

  function handleNoteSave(exercise) {
    if (unchangedSinceFocus(`${exercise.id}:trainee_notes`, exercise.trainee_notes)) return;
    focusValueRef.current = null;
    handleExerciseSave(exercise, { trainee_notes: exercise.trainee_notes ?? "" });
  }

  function finishSummary(workout) {
    const records = [];
    let improved = 0;
    for (const exercise of workout.exercises) {
      const record = exerciseRecord(exercise);
      if (record) {
        records.push({ name: exercise.exercise_name, record });
        continue;
      }
      const history = exerciseHistory[exerciseNameKey(exercise.exercise_name)];
      const last = history?.status === "ready" ? history.sessions[0] : null;
      const result = last ? compareTopSets(last.top, topSet(exercise)) : null;
      if (result?.kind === "improved" && workout.exercises.filter((item) => exerciseNameKey(item.exercise_name) === exerciseNameKey(exercise.exercise_name)).length === 1) improved += 1;
    }
    let text = "";
    if (records.length === 1) text += ` שיא אישי חדש: ${records[0].name} · \u2066${recordText(records[0].record)}\u2069.`; // isolated so "80×8" keeps its order
    if (records.length > 1) text += ` ${records.length} שיאים אישיים חדשים: ${records.map((item) => item.name).join(", ")}.`;
    if (improved === 1) text += " תרגיל אחד עם שיפור מהפעם הקודמת.";
    if (improved > 1) text += ` ${improved} תרגילים עם שיפור מהפעם הקודמת.`;
    return text;
  }

  async function handleFinishWorkout() {
    const hasPendingSaves =
      Object.values(savingSetIds).some(Boolean)
      || Object.values(savingExerciseIds).some(Boolean)
      || Object.values(uploadingVideoIds).some(Boolean);

    if (hasPendingSaves) {
      setActionError("יש להמתין לסיום שמירת הנתונים והסרטונים לפני סיום האימון.");
      return;
    }

    const workout = programData.activeWorkout;
    const emptySets = workout.exercises
      .flatMap((exercise) => exercise.sets)
      .filter((set) => !set.is_completed)
      .length;

    if (emptySets > 0) {
      const shouldFinish = window.confirm(
        `נשארו ${emptySets} סטים שלא סומנו כהושלמו. לסיים את האימון בכל זאת?`
      );
      if (!shouldFinish) return;
    }

    setFinishing(true);
    setActionError("");

    try {
      // Records and improvements are counted before the workout becomes
      // history; the summary is one extra sentence in the usual notice.
      const summary = finishSummary(workout);
      await finishWorkout(workout.id);
      clearRestTimer();
      setNotice(`האימון הסתיים ונשמר בהצלחה.${summary}`);
      setReloadKey((key) => key + 1);
    } catch (error) {
      console.warn("Workout finish failed:", error?.name);
      setActionError("לא ניתן לסיים את האימון כרגע. הנתונים שכבר הזנת נשמרו.");
    } finally {
      setFinishing(false);
    }
  }

  // A member of a block shows its letter, and its rounds in place of sets.
  function renderProgramExercise(exercise, letter = null) {
    return (
      <article className="trainee-workout-exercise" key={exercise.id}>
        <div className="trainee-workout-exercise-name">
          <span>{letter ?? exercise.exercise_order}</span>
          <div>
            <strong>{exercise.name}</strong>
            {exercise.notes && <p>{exercise.notes}</p>}
            <ExerciseDemoVideo url={exercise.demo_video_url} path={exercise.demo_video_path} exerciseName={exercise.name} className="btn btn-outline btn-sm trainee-demo-video-button" />
          </div>
        </div>
        <dl className="trainee-workout-exercise-data">
          <div><dt>{letter || isCardio(exercise) ? "סבבים" : "סטים"}</dt><dd>{exercise.sets}</dd></div>
          {isCardio(exercise) ? (
            <div><dt>מהירות יעד</dt><dd>{speedText(exercise.target_speed_kmh) ?? "—"}</dd></div>
          ) : (
            <>
              <div><dt>חזרות</dt><dd>{exercise.reps}</dd></div>
              <div><dt>משקל יעד</dt><dd>{exercise.target_weight_kg == null ? "—" : `${exercise.target_weight_kg} ק״ג`}</dd></div>
              <div><dt>RIR</dt><dd>{exercise.target_rir ?? "—"}</dd></div>
            </>
          )}
        </dl>
      </article>
    );
  }

  // One editable set row. A standalone exercise keeps its labels; in a block
  // the row is one exercise's set of one round, so the labels name both.
  // The fields are pre-filled from last time (or the target) when the workout
  // starts; an empty field shows the target as a hint.
  function renderSetRow(exercise, workoutSet, round = null, letter = null, isCurrent = false) {
    const cardio = isCardio(exercise);
    const rowWord = cardio ? "סבב" : "סט";
    const where = round == null
      ? `ב${rowWord} ${workoutSet.set_order}`
      : `ב${exercise.exercise_name}, סבב ${round}`;
    const upcoming = !workoutSet.is_completed && !isCurrent;
    return (
      <div
        className={`trainee-live-set ${cardio ? "cardio" : ""} ${workoutSet.is_completed ? "completed" : ""} ${isCurrent ? "current" : ""} ${upcoming ? "upcoming" : ""} ${round == null && restTimer?.nextSetId === workoutSet.id ? "rest-next" : ""}`}
        key={workoutSet.id}
        data-row={round == null ? workoutSet.id : undefined}
      >
        <strong>{letter ?? workoutSet.set_order}</strong>
        {cardio ? (
          <label>
            <span>מהירות (קמ״ש)</span>
            <input aria-label={`מהירות ${where}`} type="number" min="0" max={MAX_SPEED_KMH} step="0.1" inputMode="decimal" placeholder={exercise.target_speed_kmh == null ? "" : String(Number(exercise.target_speed_kmh))} value={workoutSet.speed_kmh ?? ""} onFocus={(event) => { rememberFocusValue(`${workoutSet.id}:speed_kmh`, workoutSet.speed_kmh); event.currentTarget.select(); }} onChange={(event) => updateSetState(exercise.id, workoutSet.id, { speed_kmh: event.target.value })} onBlur={() => handleSetSave(exercise.id, workoutSet, "speed_kmh")} />
          </label>
        ) : (
          <>
            <label>
              <span>משקל</span>
              <input aria-label={`משקל ${where}`} type="number" min="0" max="2000" step="0.25" inputMode="decimal" placeholder={exercise.target_weight_kg == null ? "" : String(exercise.target_weight_kg)} value={workoutSet.weight_kg ?? ""} onFocus={(event) => { rememberFocusValue(`${workoutSet.id}:weight_kg`, workoutSet.weight_kg); event.currentTarget.select(); }} onChange={(event) => updateSetState(exercise.id, workoutSet.id, { weight_kg: event.target.value })} onBlur={() => handleSetSave(exercise.id, workoutSet, "weight_kg")} />
            </label>
            <label>
              <span>חזרות</span>
              <input aria-label={`חזרות ${where}`} type="number" min="0" max="1000" step="1" inputMode="numeric" placeholder={exercise.prescribed_reps ?? ""} value={workoutSet.completed_reps ?? ""} onFocus={(event) => { rememberFocusValue(`${workoutSet.id}:completed_reps`, workoutSet.completed_reps); event.currentTarget.select(); }} onChange={(event) => updateSetState(exercise.id, workoutSet.id, { completed_reps: event.target.value })} onBlur={() => handleSetSave(exercise.id, workoutSet, "completed_reps")} />
            </label>
            <label>
              <span>RIR</span>
              <input aria-label={`RIR ${where}`} type="number" min="0" max="10" step="0.5" inputMode="decimal" placeholder={exercise.target_rir == null ? "" : String(exercise.target_rir)} value={workoutSet.rir ?? ""} onFocus={(event) => { rememberFocusValue(`${workoutSet.id}:rir`, workoutSet.rir); event.currentTarget.select(); }} onChange={(event) => updateSetState(exercise.id, workoutSet.id, { rir: event.target.value })} onBlur={() => handleSetSave(exercise.id, workoutSet, "rir")} />
            </label>
          </>
        )}
        <button
          type="button"
          className={`trainee-live-set-check ${workoutSet.is_completed ? "checked" : ""}`}
          aria-label={round == null
            ? (workoutSet.is_completed ? `בטל השלמת ${rowWord} ${workoutSet.set_order}` : `סמן ${rowWord} ${workoutSet.set_order} כהושלם`)
            : (workoutSet.is_completed ? `בטל השלמת ${exercise.exercise_name} בסבב ${round}` : `סמן ${exercise.exercise_name} בסבב ${round} כהושלם`)}
          disabled={savingSetIds[workoutSet.id]}
          onClick={() => handleSetCompletion(exercise.id, workoutSet)}
        >
          {savingSetIds[workoutSet.id] ? "…" : workoutSet.is_completed ? "✓" : "○"}
        </button>
      </div>
    );
  }

  function setResultText(workoutSet) {
    const hasWeight = workoutSet.weight_kg !== null && workoutSet.weight_kg !== undefined && workoutSet.weight_kg !== "";
    const hasReps = workoutSet.completed_reps !== null && workoutSet.completed_reps !== undefined && workoutSet.completed_reps !== "";
    if (hasWeight && hasReps) return `${Number(workoutSet.weight_kg)} ק״ג × ${Number(workoutSet.completed_reps)}`;
    if (hasWeight) return `${Number(workoutSet.weight_kg)} ק״ג`;
    if (hasReps) return `${Number(workoutSet.completed_reps)} חזרות`;
    return "בוצע";
  }

  // A tap on a finished set or round opens it again for a check or a fix. It
  // closes again once focus leaves it.
  function reopenRow(unit, rowKey) {
    window.clearTimeout(blurTimerRef.current);
    setFocusWithin(null);
    setExpandedRowKey(rowKey);
    if (isUnitDone(unit)) setOpenUnit({ key: unitKey(unit), wasDone: true });
  }

  function renderDoneSet(unit, workoutSet) {
    const exercise = unit.exercises.find((item) => item.sets.some((candidate) => candidate.id === workoutSet.id));
    const cardio = isCardio(exercise);
    const text = cardio ? speedText(workoutSet.speed_kmh) ?? "בוצע" : setResultText(workoutSet);
    const hasRir = !cardio && workoutSet.rir !== null && workoutSet.rir !== undefined && workoutSet.rir !== "";
    const isRecord = Boolean(exercise) && exerciseRecord(exercise)?.setId === workoutSet.id;
    return (
      <button
        type="button"
        className="live-set-done"
        key={workoutSet.id}
        data-row={workoutSet.id}
        aria-label={`${cardio ? "סבב" : "סט"} ${workoutSet.set_order} הושלם: ${text}${hasRir ? `, RIR ${workoutSet.rir}` : ""}${isRecord ? ", שיא אישי חדש" : ""}. פתיחה לעריכה`}
        onClick={() => reopenRow(unit, workoutSet.id)}
      >
        <span className="live-set-done-n">{workoutSet.set_order}</span>
        <span className="live-set-done-v">{text}{hasRir && <small> · RIR {Number(workoutSet.rir)}</small>}</span>
        {isRecord && <span className="live-record-tag" aria-hidden="true">שיא אישי</span>}
        <span className="live-set-done-c" aria-hidden="true">✓</span>
      </button>
    );
  }

  // A pair like "47.5×9" is kept left to right inside the Hebrew line.
  function renderPair(pair, key) {
    return pair.includes("×") ? <bdi dir="ltr" key={key}>{pair}</bdi> : <span key={key}>{pair}</span>;
  }

  // Which small panel of an exercise is open. An upload in progress or an
  // upload error keeps the video panel open so its state is never hidden.
  function shownTool(exercise) {
    if (uploadingVideoIds[exercise.id] || videoErrors[exercise.id]) return "video";
    if (openTool === `${exercise.id}:video`) return "video";
    if (openTool === `${exercise.id}:note`) return "note";
    return null;
  }

  function toggleTool(exercise, kind) {
    const key = `${exercise.id}:${kind}`;
    if (shownTool(exercise) === kind) {
      setOpenTool(null);
      if (kind === "video" && !uploadingVideoIds[exercise.id]) setVideoErrors((current) => ({ ...current, [exercise.id]: "" }));
      return;
    }
    setOpenTool(key);
  }

  // Demo, video and note as small actions; each opens the existing component.
  function renderTools(exercise, labelled = false) {
    const tool = shownTool(exercise);
    const hasVideo = Boolean(exercise.video_path);
    const hasNote = Boolean(exercise.trainee_notes?.trim());
    const name = labelled ? ` · ${exercise.exercise_name}` : "";
    return (
      <div className="live-tools">
        <ExerciseDemoVideo url={exercise.demo_video_url} path={exercise.demo_video_path} exerciseName={exercise.exercise_name} className="live-chip" label="▶ הדגמה" />
        <button type="button" className={`live-chip ${hasVideo ? "has" : ""} ${tool === "video" ? "on" : ""}`} aria-expanded={tool === "video"} aria-label={`צילום התרגיל${name}`} onClick={() => toggleTool(exercise, "video")}>
          <AppIcon e="📹" /> {uploadingVideoIds[exercise.id] ? "מעלה…" : hasVideo ? "הסרטון שלי" : "צילום"}
        </button>
        <button type="button" className={`live-chip ${hasNote ? "has" : ""} ${tool === "note" ? "on" : ""}`} aria-expanded={tool === "note"} aria-label={`הערה לתרגיל${name}`} onClick={() => toggleTool(exercise, "note")}>
          <AppIcon e="✎" /> {hasNote ? "ההערה שלי" : "הערה"}
        </button>
      </div>
    );
  }

  function renderToolPanel(exercise) {
    const tool = shownTool(exercise);
    if (tool === "video") return renderExecutionVideo(exercise);
    if (tool === "note") return renderExerciseNote(exercise);
    return null;
  }

  function renderExecutionVideo(exercise) {
    return (
      <div className="trainee-live-video">
        {exercise.video_url ? (
          <video controls playsInline preload="metadata" src={exercise.video_url}>
            הדפדפן לא תומך בצפייה בסרטון.
          </video>
        ) : (
          <div className="trainee-live-video-empty">
            <span><AppIcon e="📹" /></span>
            <div><strong>צלם את התרגיל</strong><small>סרטון קצר יעזור לרוני לתת משוב מדויק</small></div>
          </div>
        )}
        {uploadingVideoIds[exercise.id] ? (
          <div className="trainee-live-video-button disabled" role="status">מעלה סרטון...</div>
        ) : (
          // Two inputs on purpose: capture= forces the camera, so the gallery
          // option needs its own input without it.
          <div className="trainee-live-video-actions">
            <label className="trainee-live-video-button">
              <input
                type="file"
                accept="video/mp4,video/quicktime,video/webm,video/x-m4v"
                capture="environment"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  handleVideoUpload(exercise, file);
                  event.target.value = "";
                }}
              />
              <span><AppIcon e="📹" /> {exercise.video_path ? "צלם מחדש" : "צלם עכשיו"}</span>
            </label>
            <label className="trainee-live-video-button secondary">
              <input
                type="file"
                accept="video/mp4,video/quicktime,video/webm,video/x-m4v"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  handleVideoUpload(exercise, file);
                  event.target.value = "";
                }}
              />
              <span><AppIcon e="🖼️" /> {exercise.video_path ? "החלף מהגלריה" : "בחר מהגלריה"}</span>
            </label>
          </div>
        )}
        <small className="trainee-live-video-hint">עד 30 שניות (50MB) · MP4, MOV, M4V או WebM · הסרטון פרטי</small>
        {videoErrors[exercise.id] && (
          <p className="trainee-live-video-error">{videoErrors[exercise.id]}</p>
        )}
      </div>
    );
  }

  function renderExerciseNote(exercise) {
    return (
      <label className="trainee-live-exercise-note">
        <span>הערה לתרגיל</span>
        <textarea
          rows="2"
          placeholder="לדוגמה: הרגיש קל יותר מהשבוע שעבר"
          value={exercise.trainee_notes ?? ""}
          onFocus={() => rememberFocusValue(`${exercise.id}:trainee_notes`, exercise.trainee_notes)}
          onChange={(event) => updateExerciseState(exercise.id, { trainee_notes: event.target.value })}
          onBlur={() => handleNoteSave(exercise)}
        />
        <small>{savingExerciseIds[exercise.id] ? "שומר..." : "נשמר ביציאה מהשדה"}</small>
      </label>
    );
  }

  function setUnitRef(key) {
    return (element) => {
      if (element) unitRefs.current.set(key, element);
      else if (unitRefs.current.get(key) === element) unitRefs.current.delete(key);
    };
  }

  // A unit that is not open: one line, a tap opens it (and closes the open one).
  function renderUnitRow(unit) {
    const key = unitKey(unit);
    const done = isUnitDone(unit);
    const counts = unitSetCounts(unit);
    const first = unit.exercises[0];
    const isGroup = unit.type === "group";
    const name = isGroup ? unit.exercises.map((exercise) => exercise.exercise_name).join(" + ") : first.exercise_name;
    let detail;
    if (isGroup) {
      const { currentRound } = roundProgress(unit);
      detail = done
        ? `${unit.rounds} סבבים · בוצע`
        : counts.done > 0 ? `סבב ${currentRound} מתוך ${unit.rounds}` : `${unit.rounds} סבבים`;
    } else if (isCardio(first)) {
      const top = topSpeed(first);
      detail = counts.done === 0 && !done
        ? cardioTargetText(first.prescribed_sets, first.target_speed_kmh)
        : counts.done < counts.total
          ? `${counts.done}/${counts.total} סבבים`
          : [roundsText(counts.total), top == null ? null : `עד ${speedText(top)}`].filter(Boolean).join(" · ");
    } else if (done) {
      const top = topWeight(first);
      detail = counts.done < counts.total
        ? `${counts.done}/${counts.total} סטים`
        : `${counts.total} סטים${top == null ? "" : ` · עד ${top} ק״ג`}`;
    } else {
      detail = counts.done > 0
        ? `${counts.done}/${counts.total} סטים`
        : `${first.prescribed_sets} סטים · ${first.prescribed_reps} חזרות${first.target_weight_kg == null ? "" : ` · ${first.target_weight_kg} ק״ג`}`;
    }
    return (
      <button
        type="button"
        className={`live-unit-row ${done ? "done" : ""} ${!done && counts.done > 0 ? "partial" : ""}`}
        key={key}
        ref={setUnitRef(key)}
        aria-expanded="false"
        onClick={() => openUnitByHand(unit)}
      >
        <span className="live-unit-num" aria-hidden="true">{done ? "✓" : first.exercise_order}</span>
        <span className="live-unit-main">
          <strong>{name}</strong>
          <small>{detail}</small>
        </span>
        {isGroup && <span className="live-unit-tag">{groupLabel(unit.exercises.length)}</span>}
        <span className="live-unit-chev" aria-hidden="true">‹</span>
      </button>
    );
  }

  function renderLiveExercise(unit) {
    const key = unitKey(unit);
    const exercise = unit.exercises[0];
    const current = currentSetId(exercise);
    const previous = previousSummary(exercise);
    const cardio = isCardio(exercise);
    const previousText = (
      <span>
        בפעם הקודמת:{" "}
        {previous.pairs.map((pair, index) => (
          <span key={index}>{index > 0 && " · "}{renderPair(pair)}</span>
        ))}
        {previous.repeated > 0 && ` · ${previous.repeated} ${cardio ? "סבבים" : "סטים"}`}
      </span>
    );
    return (
      <section
        className={`card trainee-live-exercise live-focus ${isExerciseDone(exercise) ? "completed" : ""}`}
        key={key}
        ref={setUnitRef(key)}
        aria-label={exercise.exercise_name}
        {...unitFocusProps(key)}
      >
        <header className="live-focus-head">
          <span className="live-unit-num" aria-hidden="true">{exercise.exercise_order}</span>
          <div>
            <strong>{exercise.exercise_name}</strong>
            {renderLastFeedback(exercise)}
            <p>
              יעד: {cardio
                ? cardioTargetText(exercise.prescribed_sets, exercise.target_speed_kmh)
                : `${exercise.prescribed_sets} סטים · ${exercise.prescribed_reps} חזרות`}
              {exercise.target_weight_kg != null && ` · ${exercise.target_weight_kg} ק״ג`}
              {exercise.target_rir != null && ` · RIR ${exercise.target_rir}`}
              {effectiveRestSeconds(exercise.rest_seconds) > 0 && ` · מנוחה ${formatRest(effectiveRestSeconds(exercise.rest_seconds))}`}
            </p>
          </div>
        </header>

        {exercise.trainer_notes && <p className="live-coach"><AppIcon e="💬" /> {exercise.trainer_notes}</p>}

        {/* The history sheet is about weights and reps, so a cardio exercise
            shows last time's speeds without opening it. */}
        {previous.pairs.length > 0 && cardio && <p className="live-prev">{previousText}</p>}
        {previous.pairs.length > 0 && !cardio && (
          <button type="button" className="live-prev live-prev-open" aria-haspopup="dialog" onClick={(event) => openExerciseHistory(exercise, event.currentTarget)}>
            {previousText}
            <span className="live-prev-more">היסטוריה ‹</span>
          </button>
        )}

        <div className="trainee-live-sets">
          <div className={`trainee-live-set trainee-live-set-labels ${cardio ? "cardio" : ""}`} aria-hidden="true">
            <span>{cardio ? "סבב" : "סט"}</span>
            {cardio ? <span>מהירות (קמ״ש)</span> : <><span>משקל (ק״ג)</span><span>חזרות</span><span>RIR</span></>}
            <span>בוצע</span>
          </div>
          {exercise.sets.map((workoutSet) => (
            workoutSet.is_completed && !rowIsOpen(workoutSet.id)
              ? renderDoneSet(unit, workoutSet)
              : renderSetRow(exercise, workoutSet, null, null, workoutSet.id === current)
          ))}
        </div>

        {renderTools(exercise)}
        {renderToolPanel(exercise)}
      </section>
    );
  }

  // A block is run round by round. Only the current round is open; finished
  // rounds are one summary line each (a tap opens one again) and later rounds
  // show only as dots. The current round and the next exercise come from the
  // saved sets (roundProgress), so a refresh shows the same place.
  function renderLiveGroup(unit) {
    const key = unitKey(unit);
    const label = groupLabel(unit.exercises.length);
    const names = unit.exercises.map((exercise) => exercise.exercise_name).join(" + ");
    const restValue = effectiveRestSeconds(groupRestSeconds(unit));
    const rest = restValue > 0 ? restValue : null;
    const { currentRound, nextExerciseId } = roundProgress(unit);
    const allCompleted = isUnitDone(unit);
    const rounds = Array.from({ length: unit.rounds }, (_, index) => index + 1);

    return (
      <section
        className={`card trainee-live-exercise trainee-live-group live-focus ${allCompleted ? "completed" : ""}`}
        key={key}
        ref={setUnitRef(key)}
        aria-label={`${label}: ${names}`}
        {...unitFocusProps(key)}
      >
        <header className="live-group-head">
          <div>
            <span className="trainee-live-group-type">{label}</span>
            <strong aria-live="polite">{currentRound == null ? "✓ כל הסבבים בוצעו" : `סבב ${currentRound} מתוך ${unit.rounds}`}</strong>
          </div>
          <span className="live-round-dots" aria-hidden="true">
            {rounds.map((round) => (
              <i key={round} className={currentRound == null || round < currentRound ? "done" : round === currentRound ? "current" : ""} />
            ))}
          </span>
        </header>
        <p className="live-group-sub">{names}{rest != null && ` · מנוחה אחרי סבב: ${formatRest(rest)}`}</p>

        <div className="trainee-live-rounds">
          {rounds.map((round) => {
            const rowKey = `${unit.groupId}:${round}`;
            const done = currentRound == null || round < currentRound;
            const current = round === currentRound;
            if (!done && !current) return null;
            if (done && !rowIsOpen(rowKey)) {
              return (
                <button
                  type="button"
                  className="live-round-done"
                  key={round}
                  data-row={rowKey}
                  aria-label={`סבב ${round} בוצע: ${roundSummary(unit, round).join(", ")}. פתיחה לעריכה`}
                  onClick={() => reopenRow(unit, rowKey)}
                >
                  <b>✓ סבב {round}</b>
                  <span>{roundSummary(unit, round).map((item, index) => <span key={index}>{index > 0 && " · "}<bdi dir="ltr">{item}</bdi></span>)}</span>
                  {unit.exercises.some((exercise) => exercise.sets[round - 1] && exerciseRecord(exercise)?.setId === exercise.sets[round - 1].id) && (
                    <span className="live-record-tag">שיא אישי</span>
                  )}
                </button>
              );
            }
            return (
              <section
                className={`trainee-live-round ${current ? "current" : ""} ${done ? "done" : ""}`}
                key={round}
                data-row={rowKey}
                aria-label={`סבב ${round}`}
                aria-current={current ? "step" : undefined}
              >
                <header>
                  <strong>סבב {round}</strong>
                  <span>{current ? "סבב נוכחי" : "✓ בוצע"}</span>
                </header>
                {unit.exercises.map((exercise, index) => {
                  const workoutSet = exercise.sets[round - 1];
                  const isNext = current && exercise.id === nextExerciseId;
                  return (
                    <div className={`trainee-live-round-item ${isNext ? "next" : ""}`} key={exercise.id}>
                      <div className="trainee-live-round-member">
                        <strong>{GROUP_LETTERS[index]} · {exercise.exercise_name}</strong>
                        {isNext && <em>עכשיו</em>}
                      </div>
                      {current && (
                        <small className="live-member-target">
                          יעד: {isCardio(exercise) ? speedText(exercise.target_speed_kmh) ?? "ללא מהירות יעד" : `${exercise.prescribed_reps} חזרות`}{exercise.target_weight_kg != null && ` · ${exercise.target_weight_kg} ק״ג`}{exercise.target_rir != null && ` · RIR ${exercise.target_rir}`}
                        </small>
                      )}
                      {renderSetRow(exercise, workoutSet, round, GROUP_LETTERS[index], isNext)}
                    </div>
                  );
                })}
                {round < unit.rounds && rest != null && (
                  <p className="trainee-live-round-rest">מנוחה {formatRest(rest)} ואז סבב {round + 1}</p>
                )}
              </section>
            );
          })}
        </div>

        <div className="live-group-members">
          {unit.exercises.map((exercise, index) => {
            const previous = previousSummary(exercise);
            return (
              <div className="live-group-member" key={exercise.id}>
                <div className="live-group-member-name">
                  <span className="trainee-group-letter">{GROUP_LETTERS[index]}</span>
                  <strong>{exercise.exercise_name}</strong>
                  {previous.pairs.length > 0 && isCardio(exercise) && (
                    <span className="live-member-prev">
                      קודם: {previous.pairs.join(" · ")}{previous.repeated > 0 && ` · ${previous.repeated} סבבים`}
                    </span>
                  )}
                  {previous.pairs.length > 0 && !isCardio(exercise) && (
                    <button type="button" className="live-member-prev" aria-haspopup="dialog" onClick={(event) => openExerciseHistory(exercise, event.currentTarget)}>
                      קודם: {previous.pairs.map((pair, pairIndex) => (
                        <span key={pairIndex}>{pairIndex > 0 && " · "}{renderPair(pair)}</span>
                      ))}
                      <span className="live-prev-more"> · היסטוריה ‹</span>
                    </button>
                  )}
                </div>
                {renderLastFeedback(exercise)}
                {exercise.trainer_notes && <p className="live-coach"><AppIcon e="💬" /> {exercise.trainer_notes}</p>}
                {renderTools(exercise, true)}
                {renderToolPanel(exercise)}
              </div>
            );
          })}
        </div>
      </section>
    );
  }

  if (loading) {
    return <div className="trainee-home-state">טוען את תוכנית האימון...</div>;
  }

  if (loadError) {
    return (
      <div className="trainee-home-state">
        <p>{loadError}</p>
        <button type="button" className="btn btn-outline btn-sm" onClick={() => setReloadKey((key) => key + 1)}>
          נסה שוב
        </button>
      </div>
    );
  }

  if (!programData?.trainee) {
    return (
      <div className="trainee-home-state">
        <strong>החשבון עדיין לא שויך למתאמן</strong>
        <p>יש לפנות לרוני כדי להשלים את החיבור לחשבון.</p>
      </div>
    );
  }

  const { programs = [], activeWorkout, completedWorkouts = [] } = programData;

  if (activeWorkout) {
    const allSets = activeWorkout.exercises.flatMap((exercise) => exercise.sets);
    const recordedSets = allSets.filter((set) => set.is_completed).length;
    const completedExercises = activeWorkout.exercises.filter(isExerciseDone).length;
    const progressPercent = allSets.length ? Math.round((recordedSets / allSets.length) * 100) : 0;
    const hasPendingSaves =
      Object.values(savingSetIds).some(Boolean)
      || Object.values(savingExerciseIds).some(Boolean)
      || Object.values(uploadingVideoIds).some(Boolean);
    // Finishing stays possible at any time (skipped exercise, busy machine, no
    // time left), but it only becomes the pinned primary action once every set
    // is recorded, so it does not invite an early tap mid-workout.
    const allSetsRecorded = allSets.length > 0 && recordedSets === allSets.length;

    return (
      <div className={`trainee-workout trainee-workout-live slide-in ${historySheet ? "history-open" : ""}`}>
        {restTimer && (
          <RestTimerBar
            timer={restTimer}
            onAdd={() => changeRestTimer(extendRest(restTimer))}
            onSkip={clearRestTimer}
            onExpire={clearRestTimer}
          />
        )}
        <section className="live-head">
          <div className="live-head-title">
            <div>
              <h2>{activeWorkout.day_name}</h2>
              <p>{activeWorkout.program_name} · התחלה: {formatWorkoutStart(activeWorkout.started_at)}</p>
            </div>
            <span className="live-head-saved">{hasPendingSaves ? "שומר…" : "✓ נשמר אוטומטית"}</span>
          </div>
          <div className="live-head-progress" role="progressbar" aria-label="התקדמות האימון" aria-valuemin="0" aria-valuemax="100" aria-valuenow={progressPercent}>
            <div style={{ width: `${progressPercent}%` }} />
          </div>
          <div className="live-head-meta">
            <span>{completedExercises}/{activeWorkout.exercises.length} תרגילים</span>
            <span>{recordedSets}/{allSets.length} סטים</span>
          </div>
        </section>

        {notice && <div className="trainee-workout-feedback success">{notice}</div>}
        {actionError && <div className="trainee-workout-feedback error">{actionError}</div>}

        <div className="trainee-workout-live-exercises">
          {liveUnits.map((unit) => {
            if (unitKey(unit) !== shownUnitKey) return renderUnitRow(unit);
            return unit.type === "group" ? renderLiveGroup(unit) : renderLiveExercise(unit);
          })}
        </div>

        <div className={`trainee-workout-finish-bar ${allSetsRecorded ? "ready" : "early"}`}>
          <div>
            <strong>{hasPendingSaves ? "שומר את הנתונים..." : allSetsRecorded ? "כל הסטים תועדו 💪" : "לא הספקת הכל?"}</strong>
            <span>{hasPendingSaves ? "יש להמתין לפני נעילת האימון." : allSetsRecorded ? "לאחר הסיום האימון יינעל לעריכה." : "אפשר לסיים גם עכשיו. מה שתיעדת נשמר."}</span>
          </div>
          <button type="button" className={`btn ${allSetsRecorded ? "btn-primary" : "btn-outline"}`} disabled={finishing || hasPendingSaves} onClick={handleFinishWorkout}>
            {finishing ? "מסיים..." : hasPendingSaves ? "שומר..." : allSetsRecorded ? "סיום אימון" : "סיום אימון מוקדם"}
          </button>
        </div>

        <WorkoutHistory workouts={completedWorkouts} />

        {historySheet && (
          <ExerciseHistorySheet
            exerciseName={historySheet.name}
            history={exerciseHistory[exerciseNameKey(historySheet.name)]}
            onClose={closeExerciseHistory}
            onRetry={() => loadExerciseHistory(historySheet.name, true)}
          />
        )}
      </div>
    );
  }

  if (programs.length === 0) {
    return (
      <div className="trainee-workout slide-in">
        <section className="trainee-workout-hero">
          <span>תוכנית האימון שלי</span>
          <h2>התוכנית הבאה שלך בבנייה</h2>
          <p>כשרוני תפעיל עבורך תוכנית, היא תופיע כאן באופן אוטומטי.</p>
        </section>
        <div className="trainee-home-state trainee-workout-empty">
          <strong>אין תוכנית פעילה כרגע</strong>
          <p>אפשר לפנות לרוני לקבלת עדכון.</p>
        </div>
        <WorkoutHistory workouts={completedWorkouts} />
      </div>
    );
  }

  // With several active programs the trainee picks one; a single program
  // opens directly, exactly as before.
  const program = programs.length === 1
    ? programs[0]
    : programs.find((item) => item.id === selectedProgramId) ?? null;

  if (!program) {
    const week = currentWeekRange();
    const completedThisWeekByProgram = countWorkoutsByProgram(
      completedWorkouts.filter((workout) => {
        const completedAt = new Date(workout.completed_at);
        return completedAt >= week.from && completedAt < week.to;
      })
    );
    return (
      <div className="trainee-workout slide-in">
        <section className="trainee-workout-hero">
          <span>תוכניות האימון שלי</span>
          <h2>התוכניות שלי</h2>
          <p>בוחרים תוכנית כדי לראות את סוגי האימון שלה ולהתחיל אימון.</p>
        </section>
        <div className="trainee-program-cards">
          {programs.map((item) => (
            <ActiveProgramCard
              key={item.id}
              program={item}
              completed={completedThisWeekByProgram[item.id] || 0}
              openWorkout={null}
              onOpen={() => setSelectedProgramId(item.id)}
              onContinue={null}
            />
          ))}
        </div>
        <WorkoutHistory workouts={completedWorkouts} />
      </div>
    );
  }

  const { days } = program;
  const exercises = days.flatMap((day) => day.exercises);
  const totalSets = exercises.reduce((sum, exercise) => sum + exercise.sets, 0);

  return (
    <div className="trainee-workout slide-in">
      {programs.length > 1 && (
        <button type="button" className="btn btn-ghost btn-sm trainee-workout-back" onClick={() => setSelectedProgramId("")}>
          → כל התוכניות שלי
        </button>
      )}
      <section className="trainee-workout-hero">
        <span>תוכנית האימון שלי</span>
        <h2>{program.name}</h2>
        <p>{program.goal || "התוכנית הפעילה שלך מרוני"}</p>
        <div className="trainee-workout-dates">
          <small>התחלה: {formatProgramDate(program.start_date)}</small>
          <small>סיום: {formatProgramDate(program.end_date)}</small>
        </div>
      </section>

      <div className="trainee-workout-metrics">
        <article><span>סוגי אימון</span><strong>{days.length}</strong></article>
        <article><span>תרגילים</span><strong>{exercises.length}</strong></article>
        <article><span>סה״כ סטים</span><strong>{totalSets}</strong></article>
        <article><span>יעד שבועי</span><strong>{program.sessions_per_week ?? "—"}</strong></article>
      </div>

      {program.notes && (
        <section className="trainee-workout-note">
          <span><AppIcon e="💬" /></span>
          <div><strong>הערה מרוני</strong><p>{program.notes}</p></div>
        </section>
      )}

      {notice && <div className="trainee-workout-feedback success">{notice}</div>}
      {actionError && <div className="trainee-workout-feedback error">{actionError}</div>}

      {days.length === 0 ? (
        <div className="trainee-home-state trainee-workout-empty">
          <strong>התוכנית עדיין ללא סוגי אימון</strong>
          <p>רוני תוסיף אותם כאן לאחר השלמת התוכנית.</p>
        </div>
      ) : (
        <div className="trainee-workout-days">
          {days.map((day) => (
            <section className="card trainee-workout-day" key={day.id}>
              <header className="trainee-workout-day-header">
                <div className="trainee-workout-day-heading">
                  <span>{day.day_order}</span>
                  <div>
                    <h3>{day.name}</h3>
                    <p>{day.exercises.length} תרגילים</p>
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-primary btn-sm trainee-workout-start"
                  disabled={startingDayId === day.id || day.exercises.length === 0}
                  onClick={() => handleStartWorkout(day)}
                >
                  {startingDayId === day.id ? "מתחיל..." : "התחלת אימון"}
                </button>
              </header>

              {day.notes && <p className="trainee-workout-day-note">{day.notes}</p>}

              {day.exercises.length === 0 ? (
                <div className="trainee-workout-no-exercises">עדיין לא נוספו תרגילים ליום הזה.</div>
              ) : (
                <div className="trainee-workout-exercises">
                  {programRoundUnits(day.exercises).map((unit) => unit.type === "group" ? (
                    <section
                      className="trainee-workout-group"
                      key={unit.groupId}
                      aria-label={`${groupLabel(unit.exercises.length)}: ${unit.exercises.map((exercise) => exercise.name).join(" + ")}`}
                    >
                      <header className="trainee-workout-group-header">
                        <strong>{groupLabel(unit.exercises.length)}</strong>
                        <span>{groupSummary(unit)}</span>
                      </header>
                      {unit.exercises.map((exercise, index) => renderProgramExercise(exercise, GROUP_LETTERS[index]))}
                    </section>
                  ) : renderProgramExercise(unit.exercises[0]))}
                </div>
              )}
            </section>
          ))}
        </div>
      )}

      <WorkoutHistory workouts={completedWorkouts} />
    </div>
  );
}


function startOfProgressWeek(value) {
  const date = new Date(value);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - date.getDay());
  return date;
}

function buildProgressWeeks(workouts) {
  const currentWeek = startOfProgressWeek(new Date());

  return Array.from({ length: 4 }, (_, index) => {
    const start = new Date(currentWeek);
    start.setDate(currentWeek.getDate() - ((3 - index) * 7));
    const end = new Date(start);
    end.setDate(start.getDate() + 7);
    const count = workouts.filter((workout) => {
      const completedAt = new Date(workout.completed_at);
      return completedAt >= start && completedAt < end;
    }).length;

    return {
      key: start.toISOString(),
      label: start.toLocaleDateString("he-IL", { day: "numeric", month: "short" }),
      count,
    };
  });
}

function Progress() {
  const [progressData, setProgressData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let active = true;

    async function loadProgress() {
      setLoading(true);
      setLoadError("");

      try {
        const homeData = await fetchTraineeHomeData();
        const workouts = homeData.trainee
          ? await fetchCompletedWorkouts({ traineeId: homeData.trainee.id, limit: 100 })
          : [];
        if (active) setProgressData({ ...homeData, workouts });
      } catch (error) {
        console.warn("Trainee progress fetch failed:", error?.name);
        if (active) setLoadError("לא ניתן לטעון את ההתקדמות כרגע.");
      } finally {
        if (active) setLoading(false);
      }
    }

    loadProgress();
    return () => {
      active = false;
    };
  }, [reloadKey]);

  if (loading) {
    return <div className="trainee-home-state">טוען את ההתקדמות שלך...</div>;
  }

  if (loadError) {
    return (
      <div className="trainee-home-state">
        <p>{loadError}</p>
        <button type="button" className="btn btn-outline btn-sm" onClick={() => setReloadKey((key) => key + 1)}>
          נסה שוב
        </button>
      </div>
    );
  }

  if (!progressData?.trainee) {
    return (
      <div className="trainee-home-state">
        <strong>החשבון עדיין לא שויך למתאמן</strong>
        <p>יש לפנות לרוני כדי להשלים את החיבור לחשבון.</p>
      </div>
    );
  }

  const { trainee, programs = [], workouts } = progressData;
  // One program keeps its name in the header; several share a combined target.
  const singleProgram = programs.length === 1 ? programs[0] : null;
  const weeklyTarget = weeklyTargetOf(programs);
  const weeks = buildProgressWeeks(workouts);
  const maxWeeklyWorkouts = Math.max(1, ...weeks.map((week) => week.count));
  const monthStart = new Date();
  monthStart.setDate(monthStart.getDate() - 30);
  const recentMonthWorkouts = workouts.filter((workout) => new Date(workout.completed_at) >= monthStart).length;
  const allSets = workouts.flatMap((workout) =>
    workout.exercises.flatMap((exercise) => exercise.sets)
  );
  const completedSets = allSets.filter((workoutSet) => workoutSet.is_completed).length;
  const recordedSetPercent = allSets.length > 0
    ? Math.round((completedSets / allSets.length) * 100)
    : 0;
  const milestones = [
    { target: 1, icon: "🌱", label: "האימון הראשון" },
    { target: 5, icon: "⭐", label: "5 אימונים" },
    { target: 10, icon: "🏅", label: "10 אימונים" },
    { target: 25, icon: "🏆", label: "25 אימונים" },
  ];
  const achievedMilestones = milestones.filter((milestone) => workouts.length >= milestone.target).length;

  return (
    <div className="trainee-progress-page slide-in">
      <section className="trainee-progress-hero">
        <div>
          <span>ההתקדמות שלי</span>
          <h2>{singleProgram?.name || "הדרך שלך באימונים"}</h2>
          <p>{singleProgram?.goal || trainee.main_goal || "כל אימון שהושלם מתווסף לסיכום שלך"}</p>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setReloadKey((key) => key + 1)}>
          רענון
        </button>
      </section>

      <div className="trainee-progress-metrics">
        <article>
          <span>אימונים אחרונים</span>
          <strong>{workouts.length}</strong>
          <small>עד 100 אימונים שהושלמו</small>
        </article>
        <article>
          <span>30 הימים האחרונים</span>
          <strong>{recentMonthWorkouts}</strong>
          <small>אימונים שהסתיימו</small>
        </article>
        <article>
          <span>סטים שתועדו</span>
          <strong>{completedSets}</strong>
          <small>{allSets.length ? `${recordedSetPercent}% מהסטים באימונים` : "יתעדכן לאחר אימון"}</small>
        </article>
        <article>
          <span>הישגים</span>
          <strong>{achievedMilestones}/{milestones.length}</strong>
          <small>אבני דרך שהושלמו</small>
        </article>
      </div>

      <div className="trainee-progress-layout">
        <section className="card trainee-progress-panel">
          <div className="trainee-progress-panel-heading">
            <div>
              <h3><AppIcon e="📊" /> עקביות בארבעת השבועות האחרונים</h3>
              <p>מספר האימונים שהשלמת בכל שבוע</p>
            </div>
            {weeklyTarget > 0 && (
              <span className="badge badge-burg">יעד: {weeklyTarget} בשבוע</span>
            )}
          </div>
          <div className="trainee-progress-weeks">
            {weeks.map((week) => (
              <article key={week.key}>
                <strong>{week.count}</strong>
                <div className="trainee-progress-week-track" aria-hidden="true">
                  <span style={{ height: `${Math.max(week.count ? 16 : 4, (week.count / maxWeeklyWorkouts) * 100)}%` }} />
                </div>
                <small>{week.label}</small>
              </article>
            ))}
          </div>
          {workouts.length === 0 && (
            <p className="trainee-progress-empty">לאחר סיום האימון הראשון תופיע כאן תמונת העקביות שלך.</p>
          )}
        </section>

        <section className="card trainee-progress-panel">
          <div className="trainee-progress-panel-heading">
            <div>
              <h3><AppIcon e="🎯" /> אבני הדרך שלי</h3>
              <p>הישגים שנפתחים לפי אימונים שהושלמו</p>
            </div>
          </div>
          <div className="trainee-progress-milestones">
            {milestones.map((milestone) => {
              const achieved = workouts.length >= milestone.target;
              return (
                <article className={achieved ? "achieved" : ""} key={milestone.target}>
                  <span>{milestone.icon}</span>
                  <div>
                    <strong>{milestone.label}</strong>
                    <small>{achieved ? "הושלם" : `${Math.min(workouts.length, milestone.target)}/${milestone.target}`}</small>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      </div>

      <section className="trainee-progress-recent">
        <div className="workout-history-heading">
          <div>
            <h3><AppIcon e="🕘" /> פעילות אחרונה</h3>
            <p>שלושת האימונים האחרונים שהשלמת</p>
          </div>
        </div>
        <CompletedWorkoutsList
          workouts={workouts.slice(0, 3)}
          emptyText="עדיין אין אימונים שהושלמו."
        />
      </section>
    </div>
  );
}


function Reviews({ focusWorkoutId = null, onFocusHandled }) {
  const [workouts, setWorkouts] = useState([]);
  const [traineeNamesById, setTraineeNamesById] = useState({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [deleteNotice, setDeleteNotice] = useState("");
  const focusReloadRef = useRef(null);

  // A notification for a workout that is not in the loaded list yet: reload
  // once. If it is still missing (deleted), give up quietly.
  useEffect(() => {
    if (!focusWorkoutId || loading || workouts.some((workout) => workout.id === focusWorkoutId)) return;
    if (focusReloadRef.current !== focusWorkoutId) {
      focusReloadRef.current = focusWorkoutId;
      setReloadKey((key) => key + 1);
    } else {
      onFocusHandled?.();
    }
  }, [focusWorkoutId, loading, workouts, onFocusHandled]);

  // Throws on a failed delete so the card can show the error. The list only
  // changes after the server confirmed the delete.
  async function handleWorkoutDelete(workout) {
    setDeleteNotice("");
    const { videoCleanupFailed } = await deleteWorkoutLog(workout.id);
    setWorkouts((current) => current.filter((item) => item.id !== workout.id));
    setDeleteNotice(
      videoCleanupFailed
        ? "האימון נמחק ✓ (את קובץ הסרטון שלו לא הצלחנו לנקות מהשרת, זה לא משפיע על האפליקציה)"
        : "האימון נמחק ✓"
    );
  }

  useEffect(() => {
    let active = true;

    async function loadReviews() {
      setLoading(true);
      setLoadError("");

      try {
        const [completedWorkouts, trainees] = await Promise.all([
          fetchCompletedWorkouts({ limit: 100 }),
          fetchTrainees(),
        ]);
        if (!active) return;
        setWorkouts(completedWorkouts);
        setTraineeNamesById(
          Object.fromEntries(trainees.map((trainee) => [trainee.id, trainee.full_name]))
        );
      } catch (error) {
        console.warn("Workout reviews fetch failed:", error?.name);
        if (active) setLoadError("לא ניתן לטעון את סקירות האימונים כרגע.");
      } finally {
        if (active) setLoading(false);
      }
    }

    loadReviews();
    return () => {
      active = false;
    };
  }, [reloadKey]);

  const workoutsWithVideos = workouts.filter((workout) =>
    workout.exercises.some((exercise) => exercise.video_path)
  ).length;
  const workoutsWithNotes = workouts.filter((workout) =>
    workout.exercises.some((exercise) => exercise.trainee_notes)
  ).length;
  const workoutsAwaitingReview = workouts.filter((workout) => !workout.trainer_reviewed_at).length;
  // Derived from the loaded list, so a deleted workout drops out at once.
  const comparisons = useMemo(() => buildWorkoutComparisons(workouts), [workouts]);

  return (
    <div className="workout-reviews slide-in">
      <div className="workout-reviews-heading">
        <div>
          <h2><AppIcon e="📋" /> סקירות אימונים</h2>
          <p>כל אימון שהסתיים, כולל הסטים, ההערות והסרטונים שהמתאמן שמר. כאן כותבים משוב לכל תרגיל ולאימון כולו.</p>
        </div>
        <button type="button" className="btn btn-outline btn-sm" disabled={loading} onClick={() => setReloadKey((key) => key + 1)}>
          {loading ? "טוען..." : "רענון"}
        </button>
      </div>

      <div className="workout-reviews-metrics">
        <article><span>אימונים שהושלמו</span><strong>{workouts.length}</strong></article>
        <article><span>ממתינים לסקירה</span><strong>{workoutsAwaitingReview}</strong></article>
        <article><span>אימונים עם סרטון</span><strong>{workoutsWithVideos}</strong></article>
        <article><span>אימונים עם הערות</span><strong>{workoutsWithNotes}</strong></article>
      </div>

      {deleteNotice && (
        <div className="workout-delete-notice" role="status">{deleteNotice}</div>
      )}

      {loadError ? (
        <div className="trainee-home-state">
          <p>{loadError}</p>
          <button type="button" className="btn btn-outline btn-sm" onClick={() => setReloadKey((key) => key + 1)}>
            נסה שוב
          </button>
        </div>
      ) : loading ? (
        <div className="trainee-home-state">טוען אימונים שהושלמו...</div>
      ) : (
        <CompletedWorkoutsList
          workouts={workouts}
          traineeNamesById={traineeNamesById}
          emptyText="עדיין אין אימונים שהושלמו לסקירה."
          reviewMode
          comparisons={comparisons}
          onWorkoutReviewed={(updated) =>
            setWorkouts((current) => current.map((workout) => (workout.id === updated.id ? updated : workout)))
          }
          onWorkoutDelete={handleWorkoutDelete}
          focusWorkoutId={focusWorkoutId}
          onFocusHandled={onFocusHandled}
        />
      )}
    </div>
  );
}



function Settings() {
  const [lang, setLang] = useState("he");
  const [checks, setChecks] = useState({ personal: false, online: false, group: false });
  const toggle = (k) => setChecks(p => ({ ...p, [k]: !p[k] }));
  const pill = (on) => ({ fontSize: 13, padding: "6px 14px", borderRadius: 16, cursor: "pointer", background: on ? "#7C2D3E" : "#E3E3E8", color: on ? "#fff" : "#6A6A6F" });
  return (
    <div>
      <div style={{ marginBottom: 20 }}>
        <h2 style={{ margin: 0, fontSize: 32, fontWeight: 700, lineHeight: 1.2, color: "#1C1C1E" }}>הגדרות</h2>
        <div style={{ fontSize: 13, color: "#6A6A6F", marginTop: 4 }}>פרטי עסק, העדפות ואינטגרציות</div>
      </div>
      <NotificationSettings />
      <div style={{ background: "#fff", borderRadius: 22, padding: 20, marginBottom: 16 }}>
        <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 12 }}>פרטי עסק</div>
        <div style={{ marginBottom: 12 }}>
          <div style={{ fontSize: 13, color: "#6A6A6F", marginBottom: 4 }}>שם העסק</div>
          <div style={{ fontSize: 14, color: "#6A6A6F", padding: "8px 12px", borderRadius: 12, background: "#F2F2F7" }}>יתמלא לאחר חיבור נתונים</div>
        </div>
        <div>
          <div style={{ fontSize: 13, color: "#6A6A6F", marginBottom: 4 }}>תיאור קצר</div>
          <div style={{ fontSize: 14, color: "#6A6A6F", padding: "8px 12px", borderRadius: 12, background: "#F2F2F7" }}>יתמלא לאחר חיבור נתונים</div>
        </div>
      </div>
      <div style={{ background: "#fff", borderRadius: 22, padding: 20, marginBottom: 16 }}>
        <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 12 }}>שפה</div>
        <div style={{ display: "flex", gap: 8 }}>
          <div onClick={() => setLang("he")} style={{ fontSize: 13, padding: "9px 18px", borderRadius: 20, cursor: "pointer", background: lang === "he" ? "#F4EBED" : "#fff", color: lang === "he" ? "#7C2D3E" : "#55555A", fontWeight: lang === "he" ? 600 : 400 }}>עברית</div>
          <div onClick={() => setLang("en")} style={{ fontSize: 13, padding: "9px 18px", borderRadius: 20, cursor: "pointer", background: lang === "en" ? "#F4EBED" : "#fff", color: lang === "en" ? "#7C2D3E" : "#55555A", fontWeight: lang === "en" ? 600 : 400 }}>English</div>
        </div>
      </div>
      <div style={{ background: "#fff", borderRadius: 22, padding: 20, marginBottom: 16 }}>
        <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 12 }}>סוגי אימון</div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "8px 0", borderBottom: "0.5px solid #E3E3E8" }}>
          <div style={{ fontSize: 14 }}>אימון אישי</div>
          <div onClick={() => toggle("personal")} style={pill(checks.personal)}>{checks.personal ? "פעיל" : "כבוי"}</div>
        </div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "8px 0", borderBottom: "0.5px solid #E3E3E8" }}>
          <div style={{ fontSize: 14 }}>אימון אונליין</div>
          <div onClick={() => toggle("online")} style={pill(checks.online)}>{checks.online ? "פעיל" : "כבוי"}</div>
        </div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "8px 0" }}>
          <div style={{ fontSize: 14 }}>אימון קבוצתי</div>
          <div onClick={() => toggle("group")} style={pill(checks.group)}>{checks.group ? "פעיל" : "כבוי"}</div>
        </div>
      </div>
      <div style={{ background: "#fff", borderRadius: 22, padding: 20 }}>
        <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 4 }}>אינטגרציות עתידיות</div>
        <div style={{ fontSize: 13, color: "#6A6A6F", marginBottom: 12 }}>חיבורים שיהיו זמינים בקרוב</div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 0", borderBottom: "0.5px solid #E3E3E8" }}>
          <div>
            <div style={{ fontSize: 14, fontWeight: 500 }}><AppIcon e="📅" /> Google Calendar</div>
            <div style={{ fontSize: 13, color: "#6A6A6F" }}>סנכרון אוטומטי של אימונים</div>
          </div>
          <div style={{ fontSize: 13, color: "#6A6A6F", background: "#F2F2F7", padding: "3px 8px", borderRadius: 10 }}>בקרוב</div>
        </div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 0" }}>
          <div>
            <div style={{ fontSize: 14, fontWeight: 500 }}><AppIcon e="💬" /> WhatsApp</div>
            <div style={{ fontSize: 13, color: "#6A6A6F" }}>שליחת תזכורות אוטומטיות</div>
          </div>
          <div style={{ fontSize: 13, color: "#6A6A6F", background: "#F2F2F7", padding: "3px 8px", borderRadius: 10 }}>בקרוב</div>
        </div>
      </div>
    </div>
  );
}


const VIEW_TITLES = {
  dashboard:      "לוח בקרה",
  leads:          "לידים",
  trainees:       "מתאמנים",
  "weekly-goals": "יעד שבועי למתאמנים",
  programs:       "תוכניות אימון",
  reviews:        "סקירות אימונים",
  schedule:       "לוח זמנים",
  "session-requests": "בקשות אימון",
  revenue:        "כספים",
  settings:       "הגדרות",
  "trainee-home": "בית",
  "trainee-profile": "הפרופיל שלי",
  workout:        "תוכנית האימון שלי",
  progress:       "ההתקדמות שלי",
  "session-request": "בקשת אימון",
};

const ADMIN_GROUPS = [
  {
    label: "מרכז פיקוד",
    items: [
      { id: "dashboard", icon: "📊", label: "לוח בקרה" },
    ],
  },
  {
    label: "ניהול",
    items: [
      { id: "leads",    icon: "👥", label: "לידים" },
      { id: "trainees", icon: "💪", label: "מתאמנים" },
      { id: "weekly-goals", icon: "📈", label: "יעד שבועי למתאמנים" },
      { id: "reviews",  icon: "📋", label: "סקירות אימונים" },
      { id: "programs", icon: "📝", label: "תוכניות אימון" },
    ],
  },
  {
    label: 'פיננסי ולו"ז',
    items: [
      { id: "schedule", icon: "📅", label: "לוח זמנים" },
      { id: "session-requests", icon: "🗓️", label: "בקשות אימון" },
      { id: "revenue",  icon: "💰", label: "כספים" },
    ],
  },
  {
    label: "כללי",
    items: [
      { id: null,       icon: "🔔", label: "התראות", disabled: true },
      { id: "settings", icon: "⚙️",  label: "הגדרות" },
    ],
  },
];

const TRAINEE_GROUPS = [
  {
    label: "תפריט",
    items: [
      { id: "trainee-home", icon: "🏠", label: "בית" },
      { id: "trainee-profile", icon: "👤", label: "הפרופיל שלי" },
      { id: "workout",      icon: "🏋️",  label: "תוכנית האימון שלי" },
      { id: "progress",     icon: "📈", label: "ההתקדמות שלי" },
      { id: "session-request", icon: "📅", label: "בקשת אימון" },
    ],
  },
];

function NavItem({ item, active, onClick, badge = 0 }) {
  if (item.disabled) {
    return (
      <div className="slink" style={{ opacity: 0.38, cursor: "default", pointerEvents: "none" }}>
        <span className="slink-icon"><AppIcon e={item.icon} /></span>
        <span>{item.label}</span>
        <span style={{ marginRight: "auto", fontSize: 13, color: "#6A6A6F", background: "#F2F2F7", padding: "2px 7px", borderRadius: 10 }}>בקרוב</span>
      </div>
    );
  }
  return (
    <div className={`slink${active ? " active" : ""}`} onClick={onClick}>
      <span className="slink-icon"><AppIcon e={item.icon} /></span>
      <span>{item.label}</span>
      {badge > 0 && <span className="slink-badge" aria-label={`${badge} ממתינות`}>{badge}</span>}
    </div>
  );
}

const ADMIN_VIEWS = new Set(ADMIN_GROUPS.flatMap((group) => group.items.map((item) => item.id)).filter(Boolean));
const TRAINEE_VIEWS = new Set(TRAINEE_GROUPS.flatMap((group) => group.items.map((item) => item.id)));

function defaultView(role) {
  return role === "admin" ? "dashboard" : "trainee-home";
}

// Only an admin account may come back to the admin side; a remembered view
// must belong to the side it is restored on.
function restoreScreen(accountRole, accountUserId) {
  claimNavigationMemory(accountUserId);
  const rememberedRole = readNavigation("app:role", accountRole);
  const role = accountRole === "admin" && (rememberedRole === "admin" || rememberedRole === "trainee")
    ? rememberedRole
    : accountRole;
  const allowedViews = role === "admin" ? ADMIN_VIEWS : TRAINEE_VIEWS;
  const view = readNavigation("app:view", defaultView(role), (value) => allowedViews.has(value));
  return { role, view };
}

export default function AppFullMigration({ onLogout, signingOut = false, signOutError = "", accountRole = "trainee", accountUserId = "" }) {
  const [initialScreen] = useState(() => restoreScreen(accountRole, accountUserId));
  const [view, setView] = useState(initialScreen.view);
  const [role, setRole] = useState(initialScreen.role);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [selectedProgramTraineeId, setSelectedProgramTraineeId] = useState("");
  const [pendingRequests, setPendingRequests] = useState(0);
  const [pendingCheck, setPendingCheck] = useState(0);
  const [focusReviewId, setFocusReviewId] = useState(null);
  const clearFocusReview = useCallback(() => setFocusReviewId(null), []);

  // "Workout completed" notifications open that workout in the reviews
  // screen, both on a cold start (pending link) and while the app is open.
  useEffect(() => {
    if (accountRole !== "admin") {
      takePendingReview();
      return undefined;
    }
    function openReview(workoutId) {
      clearNavigationMemory("reviews:");
      setRole("admin");
      setView("reviews");
      setSidebarOpen(false);
      setFocusReviewId(workoutId);
    }
    const pending = takePendingReview();
    if (pending) openReview(pending);
    return onNotificationReviewClick(openReview);
  }, [accountRole]);

  // Keeps this device's push subscription current on the server (keys can
  // rotate). Silent: it never asks for permission or creates a subscription.
  useEffect(() => {
    if (accountRole !== "admin") return;
    syncPushSubscription().catch((error) => console.warn("Push sync failed:", error?.name));
  }, [accountRole]);

  useEffect(() => {
    writeNavigation("app:role", role);
    writeNavigation("app:view", view);
  }, [role, view]);

  // Menu badge for trainee session requests: one count query when the admin
  // opens a screen or decides a request. No polling; a failed count hides it.
  useEffect(() => {
    if (role !== "admin") return undefined;
    let active = true;
    fetchPendingSessionRequestCount()
      .then((count) => active && setPendingRequests(count))
      .catch(() => active && setPendingRequests(0));
    return () => {
      active = false;
    };
  }, [role, view, pendingCheck]);

  function toggleRole() {
    if (accountRole !== "admin") return;
    const next = role === "admin" ? "trainee" : "admin";
    setRole(next);
    setView(next === "admin" ? "dashboard" : "trainee-home");
    setSidebarOpen(false);
  }

  function selectView(nextView) {
    // Opening a screen from the menu starts it fresh, as before; only a reload
    // or remount brings back the remembered record or month.
    if (nextView !== view) clearNavigationMemory(`${nextView}:`);
    if (nextView === "programs") {
      setSelectedProgramTraineeId("");
    }
    setView(nextView);
    setSidebarOpen(false);
  }

  function openProgramsForTrainee(traineeId) {
    clearNavigationMemory("programs:");
    setSelectedProgramTraineeId(traineeId);
    setView("programs");
    setSidebarOpen(false);
  }

  const groups = role === "admin" ? ADMIN_GROUPS : TRAINEE_GROUPS;

  return (
    <div className={`app app-${role}`} dir="rtl">

      {/* Sidebar */}
      <div className={`sidebar${sidebarOpen ? " open" : ""}`}>
        <div className="sidebar-brand">
          <div className="sidebar-logo">R.K Fitness</div>
          <div className="sidebar-sub">RONI KALISKER</div>
        </div>

        <div className="nav-list" style={{ flex: 1, overflowY: "auto", paddingBottom: 8 }}>
          {groups.map(group => (
            <div className="nav-group" key={group.label}>
              <div className="sidebar-section">{group.label}</div>
              {group.items.map(item => (
                <NavItem
                  key={item.label}
                  item={item}
                  active={view === item.id}
                  badge={role === "admin" && item.id === "session-requests" ? pendingRequests : 0}
                  onClick={item.disabled ? undefined : () => selectView(item.id)}
                />
              ))}
            </div>
          ))}
        </div>

        <div className="sidebar-bottom">
          {accountRole === "admin" && (
            <button className="nav-role-btn" style={{ width: "100%" }} onClick={toggleRole}>
              {role === "admin" ? "מעבר לתצוגת מתאמן" : "מעבר לתצוגת מנהל"}
            </button>
          )}
        </div>
      </div>
      {sidebarOpen && (
        <button
          type="button"
          className="sidebar-overlay"
          aria-label="סגירת תפריט"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Main */}
      <div className="main">
        <div className="topbar">
          <button
            type="button"
            className="mobile-menu-btn"
            aria-label={sidebarOpen ? "סגירת תפריט" : "פתיחת תפריט"}
            aria-expanded={sidebarOpen}
            onClick={() => setSidebarOpen((open) => !open)}
          >
            <span aria-hidden="true">{sidebarOpen ? "✕" : "☰"}</span>
            <span className="mobile-menu-label">{sidebarOpen ? "סגירה" : "תפריט"}</span>
          </button>
          <span className="topbar-title">{VIEW_TITLES[view] || view}</span>
          <div className="topbar-right">
            <button className="btn btn-ghost btn-sm">EN</button>
            <button className="btn btn-ghost btn-sm" aria-label="התראות"><AppIcon e="🔔" /></button>
            {signOutError && (
              <span style={{ fontSize: 13, color: "#B3261E" }}>{signOutError}</span>
            )}
            {onLogout && (
              <button onClick={onLogout} disabled={signingOut} className="btn btn-outline btn-sm">
                {signingOut ? "מתנתק..." : "התנתקות"}
              </button>
            )}
          </div>
        </div>

        <div className="page">
          {view === "dashboard"    && <Dashboard onNavigate={selectView} />}
          {view === "leads"        && <Leads />}
          {view === "trainees"     && <Trainees onOpenPrograms={openProgramsForTrainee} />}
          {view === "weekly-goals" && <WeeklyGoals />}
          {view === "programs"     && <Programs initialTraineeId={selectedProgramTraineeId} />}
          {view === "reviews"      && <Reviews focusWorkoutId={focusReviewId} onFocusHandled={clearFocusReview} />}
          {view === "schedule"     && <Schedule />}
          {view === "session-requests" && <SessionRequestsView onPendingChange={() => setPendingCheck((value) => value + 1)} />}
          {view === "revenue"      && <Finance />}
          {view === "settings"     && <Settings />}
          {view === "trainee-home" && <TraineeHome onNavigate={selectView} />}
          {view === "trainee-profile" && <TraineeProfile />}
          {view === "workout"      && <Workout />}
          {view === "progress"     && <Progress />}
          {view === "session-request" && <TraineeSessionRequests />}
        </div>
      </div>

    </div>
  );
}
