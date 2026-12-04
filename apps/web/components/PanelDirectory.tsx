"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { request, type Panel } from "@/lib/workspace";

type Props = {
  panels: Panel[];
  ready: boolean;
  admin: boolean;
  activeJobs: number;
  submissions: number;
  onOpen: (id: string) => void;
  onCreate: () => void;
};
export function PanelDirectory({
  panels,
  ready,
  admin,
  activeJobs,
  submissions,
  onOpen,
  onCreate,
}: Props) {
  const [search, setSearch] = useState("");
  const visible = panels.filter((p) =>
    (p.name + " " + p.description).toLowerCase().includes(search.trim().toLowerCase())
  );
  return (
    <>
      <div className="page-title title-row">
        <div>
          <h1>Document panels</h1>
          <p>Choose a panel to send documents to its configured destinations.</p>
        </div>
        {admin && (
          <button className="action" onClick={onCreate}>
            ＋ Create panel
          </button>
        )}
      </div>
      <section className="overview" aria-label="Workspace overview">
        <div>
          <span>Available panels</span>
          <strong>{ready ? panels.length : "—"}</strong>
        </div>
        <div>
          <span>Active submissions</span>
          <strong>{activeJobs}</strong>
        </div>
        <div>
          <span>{admin ? "Total submissions" : "Your submissions"}</span>
          <strong>{submissions}</strong>
        </div>
      </section>
      <div className="section-head">
        <h2>Panel directory</h2>
        <input
          type="search"
          aria-label="Search panels"
          placeholder="Search panels"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      <div className="panel-grid">
        {visible.map((panel) => (
          <article className="panel-tile" key={panel.id}>
            <div className="tile-top">
              <span className="folder-icon" aria-hidden="true" />
              <span className={panel.destinationCount ? "status-chip" : "status-chip draft"}>
                {panel.destinationCount ? "Ready" : "Setup required"}
              </span>
            </div>
            <h3>{panel.name}</h3>
            {panel.description && <p>{panel.description}</p>}
            <footer>
              <span>
                {panel.destinationCount} destination{panel.destinationCount === 1 ? "" : "s"}
              </span>
              <button
                className="open-panel"
                onClick={() => onOpen(panel.id)}
                aria-label={"Open " + panel.name}
              >
                Open panel <span aria-hidden="true">→</span>
              </button>
            </footer>
          </article>
        ))}
      </div>
      {!visible.length && (
        <p className="surface padded">
          {ready ? "No panels match your search." : "Loading panels…"}
        </p>
      )}
    </>
  );
}

export function PanelEditor({
  panel,
  onClose,
  onSaved,
}: {
  panel?: Panel;
  onClose: () => void;
  onSaved: (p: Panel) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(panel?.name || "");
  const [description, setDescription] = useState(panel?.description || "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const result = await request<{ panel: Panel }>(
        panel ? "/panels/" + panel.id : "/panels",
        panel ? "PATCH" : "POST",
        { name, description }
      );
      await onSaved(result.panel);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <dialog
      ref={dialog}
      aria-labelledby="panel-title"
      className="editor-dialog"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
    >
      <h2 id="panel-title">{panel ? "Edit panel" : "Create panel"}</h2>
      <form className="form-stack" onSubmit={save}>
        <label>
          Panel name
          <input
            autoFocus
            required
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          Description <small>Optional</small>
          <textarea
            maxLength={320}
            rows={3}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        {error && (
          <p role="alert" className="notice">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" disabled={busy} className="secondary" onClick={onClose}>
            Cancel
          </button>
          <button className="action" disabled={busy}>
            {panel ? "Save changes" : "Create panel"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
