"use client";

import Image from "next/image";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { getAuthToken, login } from "@/lib/auth";
import { BRAND_LOGO, BRAND_SHORT, PORTAL_NAME } from "@/lib/brand";
import { PasswordInput } from "@/components/PasswordInput";

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (getAuthToken()) router.replace("/");
    else setReady(true);
  }, [router]);

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(email, password);
      router.replace("/");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Login failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-layout">
      <section className="login-brand" aria-labelledby="portal-name">
        <div className="brand">
          <span className="brand-mark">
            <Image src={BRAND_LOGO} alt="" width={22} height={24} priority />
          </span>
          <strong>{BRAND_SHORT}</strong>
        </div>
        <div className="login-intro">
          <h2 id="portal-name">{PORTAL_NAME}</h2>
          <p>Upload documents, run extraction workflows, and track every submission.</p>
        </div>
        <div className="document-art" aria-hidden="true">
          <div className="document-sheet-back" />
          <div className="document-sheet-middle" />
          <div className="document-sheet-front">
            <i /><i /><i /><i />
          </div>
          <span className="document-check">
            <svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m5 12 4 4 10-10" />
            </svg>
          </span>
        </div>
      </section>
      <main className="login-form">
        <div className="mb-8">
          <h1>Sign in</h1>
          <p className="mt-2 text-sm text-muted">Use your email to access your document workspace.</p>
        </div>
        <form onSubmit={onSubmit} className="space-y-4">
          <label className="block">
            <span className="text-xs uppercase tracking-[0.16em] text-muted">Email</span>
            <input
              type="email"
              autoComplete="username"
              required
              disabled={!ready || busy}
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              className="mt-1 w-full rounded-md border border-line px-3 py-2 text-sm"
            />
          </label>
          <div>
            <label htmlFor="login-password" className="block text-xs uppercase tracking-[0.16em] text-muted">Password</label>
            <PasswordInput
              id="login-password"
              fieldLabel="Password"
              autoComplete="current-password"
              required
              disabled={!ready || busy}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              className="w-full rounded-md border border-line px-3 py-2 text-sm"
            />
          </div>
          {error ? <p className="rounded-md border border-ink px-3 py-2 text-sm">{error}</p> : null}
          <button
            type="submit"
            disabled={!ready || busy}
            className="action w-full"
          >
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </form>
      </main>
    </div>
  );
}
