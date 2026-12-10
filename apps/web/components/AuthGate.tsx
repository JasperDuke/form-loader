"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { getAuthToken, isAuthTokenKey } from "@/lib/auth";
import { request, type Account } from "@/lib/workspace";

const Identity = createContext<Account | null>(null);
export function useAccount() {
  const user = useContext(Identity);
  if (!user) throw new Error("Sign in required.");
  return user;
}
export function AuthGate({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [user, setUser] = useState<Account | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    if (!getAuthToken()) {
      router.replace("/login");
      return;
    }
    request<{ user: Account }>("/auth/me")
      .then(({ user }) => {
        if (active) setUser(user);
      })
      .catch((err) => {
        if (active) setError(err.message);
      });
    const sync = (event: StorageEvent) => {
      if (isAuthTokenKey(event.key)) window.location.reload();
    };
    window.addEventListener("storage", sync);
    return () => {
      active = false;
      window.removeEventListener("storage", sync);
    };
  }, [router]);
  if (!user)
    return (
      <main className="auth-center">
        <div>
          {error || "Opening your workspace…"}{" "}
          {error && (
            <button className="action" onClick={() => location.reload()}>
              Retry
            </button>
          )}
        </div>
      </main>
    );
  return <Identity.Provider value={user}>{children}</Identity.Provider>;
}
