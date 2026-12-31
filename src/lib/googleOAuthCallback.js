// Google sends the admin back to /oauth/google?code=...&state=... after the
// consent screen. main.jsx captures that before anything else reads the URL,
// keeps it in sessionStorage (it survives the sign-in screen) and returns the
// address bar to "/". The settings card then finishes the connection.

const CALLBACK_PATH = "/oauth/google";
const STORAGE_KEY = "rk-google-oauth-callback";

export function captureGoogleOAuthCallback() {
  if (!window.location.pathname.replace(/\/+$/, "").endsWith(CALLBACK_PATH)) return;
  const params = new URLSearchParams(window.location.search);
  const payload = {
    code: params.get("code") || "",
    state: params.get("state") || "",
    error: params.get("error") || "",
  };
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // No storage: the card shows that the connection did not finish.
  }
  window.history.replaceState(null, "", "/");
}

export function hasPendingGoogleOAuth() {
  try {
    return Boolean(window.sessionStorage.getItem(STORAGE_KEY));
  } catch {
    return false;
  }
}

// Returns the callback once, then forgets it.
export function takeGoogleOAuthCallback() {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    window.sessionStorage.removeItem(STORAGE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw);
    return { code: String(value.code || ""), state: String(value.state || ""), error: String(value.error || "") };
  } catch {
    return null;
  }
}
