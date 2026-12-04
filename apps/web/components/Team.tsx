"use client";

import { useCallback, useEffect, useState } from "react";
import { request, type Account } from "@/lib/workspace";

export function Team() {
  const [users, setUsers] = useState<Account[]>([]);
  const [email, setEmail] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const refresh = useCallback(
    async () => setUsers((await request<{ users: Account[] }>("/users")).users),
    []
  );
  useEffect(() => {
    refresh().catch((e) => setMessage(e.message));
  }, [refresh]);
  async function invite(id?: string) {
    setMessage("");
    setBusy(true);
    try {
      await request(id ? "/users/" + id + "/resend" : "/users", "POST", id ? undefined : { email });
      setMessage(id ? "Replacement invitation sent." : "Invitation sent to " + email + ".");
      setEmail("");
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      await refresh().catch((e) => setMessage(e.message));
      setBusy(false);
    }
  }
  return (
    <>
      <div className="page-title">
        <h1>Team members</h1>
        <p>Invite people to upload documents and follow their submissions.</p>
      </div>
      <section className="surface padded">
        <h2>Invite a member</h2>
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            invite();
          }}
        >
          <label>
            Email address
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="name@company.com"
              required
            />
          </label>
          <button className="action" disabled={busy}>
            Send invitation
          </button>
        </form>
        {message && (
          <p className="notice" role="status">
            {message}
          </p>
        )}
      </section>
      <section className="surface padded">
        <h2>Directory</h2>
        <div className="table-scroll">
          <table className="directory">
            <thead>
              <tr>
                <th>Email</th>
                <th>Role</th>
                <th>Invitation</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id}>
                  <td>{u.email}</td>
                  <td>{u.role === "admin" ? "Administrator" : "Member"}</td>
                  <td>{u.invitationStatus || "Active"}</td>
                  <td>
                    {u.role === "user" && u.invitationStatus && u.invitationStatus !== "accepted" && (
                      <button className="quiet" disabled={busy} onClick={() => invite(u.id)}>
                        Resend
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
