"use client";

import { useState, type FormEvent } from "react";
import { clearAuthToken, setAuthToken } from "@/lib/auth";
import { request } from "@/lib/workspace";

export function SignOut() {
  const [error, setError] = useState("");
  return (
    <>
      <button
        className="quiet"
        onClick={async () => {
          try {
            await request("/auth/logout", "POST");
            clearAuthToken();
            location.replace("/login");
          } catch {
            setError("Could not sign out. Please retry.");
          }
        }}
      >
        Sign out
      </button>
      {error && <p role="alert">{error}</p>}
    </>
  );
}

export function PasswordForm() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    if (data.get("password") !== data.get("confirm")) {
      setMessage("The new passwords do not match.");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const { token } = await request<{ token: string }>(
        "/auth/password",
        "POST",
        { currentPassword: data.get("current"), password: data.get("password") }
      );
      setAuthToken(token);
      form.reset();
      setMessage("Password updated.");
      window.dispatchEvent(new Event("session-renewed"));
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="form-stack" onSubmit={submit}>
      <label>
        Current password
        <input name="current" type="password" autoComplete="current-password" required />
      </label>
      <label>
        New password
        <input
          name="password"
          type="password"
          autoComplete="new-password"
          minLength={10}
          maxLength={256}
          required
        />
        <small>At least 10 characters.</small>
      </label>
      <label>
        Confirm new password
        <input name="confirm" type="password" autoComplete="new-password" required />
      </label>
      {message && (
        <p role="status" className="notice">
          {message}
        </p>
      )}
      <button className="action" disabled={busy}>
        {busy ? "Saving…" : "Save password"}
      </button>
    </form>
  );
}
