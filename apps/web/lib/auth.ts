const TOKEN_KEY = "atenxion_portal_auth_token";
const LEGACY_TOKEN_KEY = "ram_auth_token";

export function isAuthTokenKey(key: string | null) {
  return key === TOKEN_KEY || key === LEGACY_TOKEN_KEY;
}

export function getAuthToken() {
  if (typeof window === "undefined") return "";
  return localStorage.getItem(TOKEN_KEY) || localStorage.getItem(LEGACY_TOKEN_KEY) || "";
}

export function setAuthToken(token: string) {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.removeItem(LEGACY_TOKEN_KEY);
}

export function clearAuthToken() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(LEGACY_TOKEN_KEY);
}

export function redirectToLogin() {
  clearAuthToken();
  window.location.replace(`${process.env.NEXT_PUBLIC_BASE_PATH || ""}/login`);
}

export function authHeaders(extra?: HeadersInit): HeadersInit {
  const token = getAuthToken();
  return {
    ...extra,
    ...(token ? { Authorization: token } : {}),
  };
}

export async function login(email: string, password: string) {
  const { apiBase } = await import("./types");
  const response = await fetch(`${apiBase()}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || "Login failed.");
  }
  const body = (await response.json()) as { token: string };
  setAuthToken(body.token);
}
