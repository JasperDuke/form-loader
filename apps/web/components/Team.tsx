"use client";

import { useCallback, useEffect, useState } from "react";
import { request, type Account } from "@/lib/workspace";
import { useAccount } from "./AuthGate";

export function Team() {
  const currentUser = useAccount();
  const [users, setUsers] = useState<Account[]>([]);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"user" | "admin">("user");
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
      await request(
        id ? "/users/" + id + "/resend" : "/users",
        "POST",
        id ? undefined : { email, role }
      );
      setMessage(id ? "Replacement invitation sent." : "Invitation sent to " + email + ".");
      if (!id) {
        setEmail("");
        setRole("user");
      }
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      await refresh().catch((e) => setMessage(e.message));
      setBusy(false);
    }
  }
  async function removeUser(target: Account) {
    const label = target.role === "admin" ? "administrator" : "member";
    if (!window.confirm(`Remove ${label} ${target.email}?`)) return;
    setMessage("");
    setBusy(true);
    try {
      await request("/users/" + target.id, "DELETE");
      setMessage("Removed " + target.email + ".");
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      await refresh().catch((e) => setMessage(e.message));
      setBusy(false);
    }
  }
  const adminCount = users.filter((u) => u.role === "admin").length;
  return (
    <>
      <div className="page-title">
        <h1>Team members</h1>
        <p>Invite members or administrators to upload documents and manage the workspace.</p>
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
          <label style={{ flex: "0 1 190px" }}>
            Role
            <select
              value={role}
              onChange={(e) => setRole(e.target.value as "user" | "admin")}
            >
              <option value="user">Member</option>
              <option value="admin">Administrator</option>
            </select>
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
              {users.map((u) => {
                const canResend = Boolean(u.invitationStatus && u.invitationStatus !== "accepted");
                const isSelf = u.id === currentUser.id;
                const canRemove = !isSelf && !(u.role === "admin" && adminCount <= 1);
                return (
                  <tr key={u.id}>
                    <td>{u.email}</td>
                    <td>{u.role === "admin" ? "Administrator" : "Member"}</td>
                    <td>{u.invitationStatus || "Active"}</td>
                    <td>
                      <span className="directory-actions">
                        {canResend && (
                          <button className="quiet" disabled={busy} onClick={() => invite(u.id)}>
                            Resend
                          </button>
                        )}
                        {canRemove && (
                          <button
                            className="quiet"
                            disabled={busy}
                            aria-label={"Remove " + u.email}
                            onClick={() => removeUser(u)}
                          >
                            Remove
                          </button>
                        )}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
