"use client";

import { useState, type FormEvent } from "react";
import { redirectToLogin, setAuthToken } from "@/lib/auth";
import { request } from "@/lib/workspace";
import { PasswordInput } from "./PasswordInput";

export function SignOut() {
  const [error, setError] = useState("");
  return (
    <>
      <button
        className="quiet"
        onClick={async () => {
          try {
            await request("/auth/logout", "POST");
            redirectToLogin();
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
  const [passwordVersion, setPasswordVersion] = useState(0);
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
      setPasswordVersion((version) => version + 1);
      setMessage("Password updated.");
      window.dispatchEvent(new Event("session-renewed"));
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="form-stack" onSubmit={submit} key={passwordVersion}>
      <div>
        <label htmlFor="current-password">Current password</label>
        <PasswordInput id="current-password" fieldLabel="Current password" name="current" autoComplete="current-password" required />
      </div>
      <div>
        <label htmlFor="new-password">New password</label>
        <PasswordInput
          id="new-password"
          fieldLabel="New password"
          name="password"
          autoComplete="new-password"
          minLength={10}
          maxLength={256}
          aria-describedby="new-password-help"
          required
        />
        <small id="new-password-help">At least 10 characters.</small>
      </div>
      <div>
        <label htmlFor="confirm-password">Confirm new password</label>
        <PasswordInput id="confirm-password" fieldLabel="Confirm new password" name="confirm" autoComplete="new-password" required />
      </div>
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
