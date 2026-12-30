// push-dispatch: sends "workout completed" notifications to the business
// admins' devices. Called only by the workout_completed trigger (migration
// 033) through pg_net, so it is deployed with JWT verification off and checks
// the shared secret from Vault instead.
//
// The request carries only an event id. Everything else (who finished, which
// business, which devices) is read on the server through service_role-only
// functions, so a forged request can at most send a real pending
// notification once.
//
// Secrets: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT.
// Optional: WORKOUT_PUSH_TRAINING_TYPES (comma separated, default "אונליין").
// Provided by Supabase: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
// Nothing private (endpoints, keys, names) is logged.

import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2.110.0";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_TYPES = (Deno.env.get("WORKOUT_PUSH_TRAINING_TYPES") ?? "אונליין")
  .split(",")
  .map((type) => type.trim())
  .filter(Boolean);

type Claimed = {
  event_id: string;
  event_type: string;
  entity_id: string;
  owner_id: string;
  attempts: number;
  trainee_first_name: string | null;
  training_type: string | null;
};
type Target = { id: string; endpoint: string; p256dh: string; auth_secret: string };
type Outcome = "ok" | "gone" | "error";

// web-push needs "mailto:..." or "https://...". Accept a bare email too.
function vapidSubject(value: string) {
  const subject = value.trim();
  if (/^(mailto:|https:\/\/)/i.test(subject)) return subject;
  if (subject.includes("@")) return `mailto:${subject}`;
  return subject;
}

function outcomeFor(statusCode: number | undefined): Outcome {
  if (statusCode && statusCode >= 200 && statusCode < 300) return "ok";
  if (statusCode === 404 || statusCode === 410) return "gone";
  return "error";
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function messageFor(event: Claimed) {
  const firstName = (event.trainee_first_name ?? "").trim() || "מתאמן";
  return JSON.stringify({
    title: `${firstName} · אימון הושלם 💪`,
    body: "האימון מוכן לסקירה",
    url: `/#review=${event.entity_id}`,
    tag: `workout-${event.entity_id}`,
  });
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: secretOk } = await admin.rpc("push_dispatch_secret_ok", {
    p_secret: req.headers.get("x-dispatch-secret") ?? "",
  });
  if (secretOk !== true) return json({ error: "unauthorized" }, 401);

  let eventId: string | null = null;
  try {
    const body = await req.json();
    if (typeof body?.event_id === "string" && UUID.test(body.event_id)) eventId = body.event_id;
  } catch {
    // No body: only retries of older events are processed.
  }

  const vapidPublic = Deno.env.get("VAPID_PUBLIC_KEY");
  const vapidPrivate = Deno.env.get("VAPID_PRIVATE_KEY");
  const subject = vapidSubject(Deno.env.get("VAPID_SUBJECT") ?? "");
  if (!vapidPublic || !vapidPrivate || !subject) {
    // Events stay pending and are retried by a later call.
    console.error(JSON.stringify({ fn: "push-dispatch", error: "vapid_not_configured" }));
    return json({ error: "not_configured" }, 503);
  }
  webpush.setVapidDetails(subject, vapidPublic, vapidPrivate);

  const { data: claimed, error: claimError } = await admin.rpc("claim_notification_events", { p_event_id: eventId });
  if (claimError) {
    console.error(JSON.stringify({ fn: "push-dispatch", error: "claim_failed" }));
    return json({ error: "server_error" }, 500);
  }

  const summary = [];
  for (const event of (claimed ?? []) as Claimed[]) {
    if (event.event_type !== "workout_completed" || !event.training_type || !ALLOWED_TYPES.includes(event.training_type)) {
      await admin.rpc("finish_notification_event", { p_event_id: event.event_id, p_status: "skipped", p_result: { reason: "filtered" } });
      summary.push({ event: event.event_id, status: "skipped" });
      continue;
    }

    const { data: targets, error: targetsError } = await admin.rpc("push_targets_for_owner", { p_owner_id: event.owner_id });
    if (targetsError) {
      // Back to pending; a later call retries (at most 3 attempts).
      await admin.rpc("finish_notification_event", { p_event_id: event.event_id, p_status: "pending", p_result: { reason: "targets_failed" } });
      summary.push({ event: event.event_id, status: "retry" });
      continue;
    }
    const list = (targets ?? []) as Target[];
    if (list.length === 0) {
      await admin.rpc("finish_notification_event", { p_event_id: event.event_id, p_status: "skipped", p_result: { reason: "no_devices" } });
      summary.push({ event: event.event_id, status: "skipped" });
      continue;
    }

    const payload = messageFor(event);
    const results = await Promise.all(
      list.map(async (target) => {
        try {
          const response = await webpush.sendNotification(
            { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth_secret } },
            payload,
            { TTL: 60 * 60 * 24, urgency: "high", timeout: 10000 },
          );
          return { id: target.id, outcome: outcomeFor(response.statusCode), code: response.statusCode };
        } catch (error) {
          const code = (error as { statusCode?: number })?.statusCode;
          return { id: target.id, outcome: outcomeFor(code), code: code ?? 0 };
        }
      }),
    );

    await admin.rpc("record_push_results", { p_results: results.map(({ id, outcome }) => ({ id, outcome })) });
    const sent = results.filter((result) => result.outcome === "ok").length;
    const status = sent > 0 ? "sent" : event.attempts >= 3 ? "failed" : "pending";
    const result = { targeted: list.length, sent, codes: results.map((r) => r.code) };
    await admin.rpc("finish_notification_event", { p_event_id: event.event_id, p_status: status, p_result: result });
    summary.push({ event: event.event_id, status, ...result });
  }

  console.log(JSON.stringify({ fn: "push-dispatch", processed: summary.length, summary }));
  return json({ processed: summary.length });
});
