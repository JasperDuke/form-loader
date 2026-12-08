import { apiBase } from "./types";
import { authHeaders, clearAuthToken } from "./auth";

export type Account = {
  id: string;
  email: string;
  role: "admin" | "user";
  invitationStatus?: string;
};
export type Panel = { id: string; name: string; description: string; destinationCount: number };

export async function request<T>(path: string, method = "GET", data?: unknown): Promise<T> {
  const response = await fetch(apiBase() + "/api" + path, {
    method,
    cache: "no-store",
    headers: authHeaders(data === undefined ? {} : { "Content-Type": "application/json" }),
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  if (response.status === 401) {
    clearAuthToken();
    window.location.replace(`${process.env.NEXT_PUBLIC_BASE_PATH || ""}/login`);
    throw new Error("Please sign in again.");
  }
  if (response.status === 204) return undefined as T;
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || "Request failed.");
  return body;
}
