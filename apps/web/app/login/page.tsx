"use client";

import Image from "next/image";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { getAuthToken, login } from "@/lib/auth";
import { BRAND_LOGO } from "@/lib/brand";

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
      <aside className="login-brand">
        <div className="login-mark" aria-hidden="true">
          RAM
        </div>
        <div>
          <p>Document operations</p>
          <h2>
            Data Extraction
            <br />
            Portal
          </h2>
        </div>
        <div className="paper-art" aria-hidden="true">
          <i />
          <i />
          <i />
        </div>
      </aside>
      <div className="login-form">
        <div className="mb-6 flex flex-col items-center text-center">
          <Image
            src={BRAND_LOGO}
            alt="RAM"
            width={200}
            height={64}
            className="h-14 w-auto object-contain"
            priority
          />
          <h1 className="mt-4 text-xl font-medium">Sign in</h1>
          <p className="mt-1 text-sm text-muted">Access your document workspace</p>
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
              className="mt-1 w-full rounded-md border border-line px-3 py-2 text-sm outline-none focus:border-ink"
            />
          </label>
          <label className="block">
            <span className="text-xs uppercase tracking-[0.16em] text-muted">Password</span>
            <input
              type="password"
              autoComplete="current-password"
              required
              disabled={!ready || busy}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              className="mt-1 w-full rounded-md border border-line px-3 py-2 text-sm outline-none focus:border-ink"
            />
          </label>
          {error ? <p className="rounded-md border border-ink px-3 py-2 text-sm">{error}</p> : null}
          <button
            type="submit"
            disabled={!ready || busy}
            className="w-full rounded-md border border-ink bg-ink py-2.5 text-sm uppercase tracking-[0.16em] text-paper hover:bg-transparent hover:text-ink disabled:opacity-50"
          >
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </form>
      </div>
    </div>
  );
}
