// Links from a "workout completed" notification look like `/#review=<workout id>`.
//
// When the notification opens the app, main.jsx captures the id before
// anything else reads the URL, keeps it in sessionStorage (it survives the
// sign-in screen) and removes it from the address bar. When the app is
// already open, the service worker posts the link to the page instead.

const HASH_PREFIX = "#review=";
const STORAGE_KEY = "rk-pending-review";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function reviewIdFromUrl(value) {
  try {
    const url = new URL(value, window.location.origin);
    if (url.origin !== window.location.origin || !url.hash.startsWith(HASH_PREFIX)) return null;
    const id = decodeURIComponent(url.hash.slice(HASH_PREFIX.length));
    return UUID.test(id) ? id.toLowerCase() : null;
  } catch {
    return null;
  }
}

export function capturePendingReview() {
  const id = reviewIdFromUrl(window.location.href);
  if (!id) return;
  try {
    window.sessionStorage.setItem(STORAGE_KEY, id);
  } catch {
    // Private mode without storage: the app just opens normally.
  }
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
}

// Returns the pending id once, then forgets it.
export function takePendingReview() {
  try {
    const id = window.sessionStorage.getItem(STORAGE_KEY);
    window.sessionStorage.removeItem(STORAGE_KEY);
    return id && UUID.test(id) ? id : null;
  } catch {
    return null;
  }
}

// Calls back with a workout id when a notification is tapped while the app is open.
export function onNotificationReviewClick(callback) {
  if (!("serviceWorker" in navigator)) return () => {};
  const handler = (event) => {
    if (event.data?.type !== "rk-notification-click") return;
    const id = reviewIdFromUrl(event.data.url);
    if (id) callback(id);
  };
  navigator.serviceWorker.addEventListener("message", handler);
  return () => navigator.serviceWorker.removeEventListener("message", handler);
}
