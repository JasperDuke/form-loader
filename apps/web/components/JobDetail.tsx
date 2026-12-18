"use client";

import { useEffect, useMemo, useState } from "react";
import { cancelJob, deleteJob, deleteJobFiles, deleteJobItem } from "@/lib/api";
import {
  formatBytes,
  formatWhen,
  hostOf,
  isActiveStatus,
  itemCounts,
  itemStatusLabel,
  jobServers,
  statusLabel,
  submissionCounts,
  temporalTraceUrl,
  type DispatchItem,
  type FileRecord,
  type JobRecord,
} from "@/lib/types";
import { DownloadButton } from "./DownloadButton";
import { FilePreview } from "./FilePreview";
import { SqlPreview } from "./SqlPreview";
import { useAccount } from "./AuthGate";

type Props = {
  job: JobRecord;
  onBack: () => void;
  onUpdated: (job: JobRecord) => void;
  onDeleted: () => void;
};

export function JobDetail({ job, onBack, onUpdated, onDeleted }: Props) {
  const user = useAccount();
  const canManage =
    user.role === "admin" || (job.ownerId ? job.ownerId === user.id : job.ownerEmail === user.email);
  const servers = jobServers(job);
  const [tab, setTab] = useState(servers[0]?._id || "");
  const [preview, setPreview] = useState<FileRecord | null>(null);
  const [sqlItem, setSqlItem] = useState<DispatchItem | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deletingItemId, setDeletingItemId] = useState<string | null>(null);
  const [deletingFiles, setDeletingFiles] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!servers.some((server) => server._id === tab) && servers[0]?._id) {
      setTab(servers[0]._id);
    }
  }, [servers, tab]);

  const selected = servers.find((server) => server._id === tab) || servers[0];
  const totals = submissionCounts(job);
  const selectedCounts = itemCounts(selected?.items || []);
  const canCancel = isActiveStatus(job.status);
  const jobComplete = !canCancel;
  const overallProgress = ((totals.done + totals.failed) / Math.max(totals.total, 1)) * 100;

  async function onCancel() {
    setCancelling(true);
    setError(null);
    try {
      onUpdated(await cancelJob(job._id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Cancel failed.");
    } finally {
      setCancelling(false);
    }
  }

  async function onDeleteFiles() {
    const count = totals.files;
    const label = count === 1 ? "1 uploaded file" : `${count} uploaded files`;
    if (
      !window.confirm(
        `Delete ${label} from the server for this submission? History will stay.`
      )
    ) {
      return;
    }
    setDeletingFiles(true);
    setError(null);
    try {
      onUpdated(await deleteJobFiles(job._id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete files.");
    } finally {
      setDeletingFiles(false);
    }
  }

  async function onDeleteItem(item: DispatchItem) {
    const name = item.file?.originalName || item.files?.[0]?.originalName || "this record";
    const detail = item.docId
      ? ` This also deletes Doc_ID ${item.docId} from SQL Server.`
      : " This record has no Doc_ID, so SQL Server will not be changed.";
    if (!window.confirm(`Delete ${name} from history?${detail}`)) return;
    setDeletingItemId(item._id);
    setError(null);
    try {
      const next = await deleteJobItem(job._id, item._id);
      if (next) onUpdated(next);
      else onDeleted();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Delete failed.");
    } finally {
      setDeletingItemId(null);
    }
  }

  async function onDelete() {
    if (!window.confirm("Delete this submission from history?")) return;
    setDeleting(true);
    setError(null);
    try {
      await deleteJob(job._id);
      onDeleted();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Delete failed.");
    } finally {
      setDeleting(false);
    }
  }

  const created = useMemo(() => formatWhen(job.createdAt), [job.createdAt]);

  return (
    <div className="overflow-hidden rounded-lg border border-line bg-white">
      <div className="border-b border-line px-6 py-6 md:px-8">
        <button
          type="button"
          onClick={onBack}
          className="text-xs font-medium uppercase tracking-[0.14em] text-muted hover:text-ink"
        >
          ← Submissions
        </button>
        <div className="mt-3 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="truncate font-mono text-sm">{job.eventId}</p>
            <p className="mt-1 text-sm text-muted">{job.panelName} · {job.ownerEmail}</p>
            <p className="mt-1 text-sm text-muted">
              {totals.files === 1 ? "1 file" : `${totals.files} files`} ·{" "}
              {servers.length === 1
                ? "1 destination"
                : `${servers.length} destinations`}
              {created ? ` · ${created}` : ""}
            </p>
          </div>
          {canManage ? (
            <div className="flex items-center gap-2">
              {canCancel ? (
                <button
                  type="button"
                  disabled={cancelling || deleting || Boolean(deletingItemId)}
                  onClick={onCancel}
                  className="rounded-md border border-ink px-4 py-2 text-xs font-medium uppercase tracking-[0.14em] hover:bg-ink hover:text-paper disabled:opacity-50"
                >
                  {cancelling ? "Cancelling" : "Cancel remaining"}
                </button>
              ) : (
                <>
                  {!job.filesDeleted ? (
                    <button
                      type="button"
                      disabled={deleting || deletingFiles || Boolean(deletingItemId)}
                      onClick={onDeleteFiles}
                      className="rounded-md border border-ink px-4 py-2 text-xs font-medium uppercase tracking-[0.14em] hover:bg-ink hover:text-paper disabled:opacity-50"
                    >
                      {deletingFiles ? "Deleting files" : "Delete files"}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={deleting || deletingFiles || Boolean(deletingItemId)}
                    onClick={onDelete}
                    className="rounded-md border border-line px-4 py-2 text-xs font-medium uppercase tracking-[0.14em] text-muted hover:border-ink hover:text-ink disabled:opacity-50"
                  >
                    {deleting ? "Deleting" : "Delete history"}
                  </button>
                </>
              )}
            </div>
          ) : null}
        </div>

        <div className="mt-4 h-1 overflow-hidden rounded-full bg-line">
          <div className="h-full bg-ink" style={{ width: `${overallProgress}%` }} />
        </div>
        <p className="mt-2 text-sm">
          {statusLabel(job.status)}
          {jobComplete ? (
            <>
              {" "}
              · {totals.done}/{totals.total} sent
              {totals.failed ? ` · ${totals.failed} failed` : ""}
            </>
          ) : (
            <>
              {" "}
              · {totals.processing} processing
              {totals.waiting ? ` · ${totals.waiting} waiting` : ""}
              {totals.sending ? ` · ${totals.sending} sending` : ""}
              {totals.failed ? ` · ${totals.failed} failed` : ""}
            </>
          )}
        </p>
        {job.filesDeleted ? (
          <p className="mt-1 text-xs text-muted">
            Uploaded files were removed from the server. This submission history is kept.
          </p>
        ) : jobComplete ? (
          <p className="mt-1 text-xs text-muted">
            {canManage
              ? "Uploaded files are kept on the server until you delete them."
              : "Uploaded files are kept on the server."}
          </p>
        ) : null}
        {error ? <p className="mt-2 text-sm">{error}</p> : null}
      </div>

      <div
        role="tablist"
        aria-label="Destinations"
        className="flex gap-0 overflow-auto border-b border-line px-6 md:px-8"
      >
        {servers.map((server, index) => {
          const counts = itemCounts(server.items);
          const active = selected?._id === server._id;
          return (
            <button
              key={server._id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setTab(server._id)}
              className={`min-w-[180px] flex-1 border-b-2 px-3 py-3 text-left ${
                active ? "border-ink" : "border-transparent text-muted"
              }`}
            >
              <p className="text-[10px] font-medium uppercase tracking-[0.16em]">
                Destination {index + 1}
              </p>
              <p className="mt-1 truncate text-sm">{hostOf(server.atenxionUrl)}</p>
              <p className="mt-1 text-[11px] uppercase tracking-[0.14em]">
                {jobComplete
                  ? `${counts.done}/${counts.total} sent`
                  : `${counts.processing} processing · ${counts.waiting} waiting`}
              </p>
            </button>
          );
        })}
      </div>

      <div className="mono-scroll max-h-[calc(100vh-320px)] overflow-auto px-6 py-6 md:px-8">
        {selected ? (
          <>
            <div className="mb-4 flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted">
              <span>{hostOf(selected.atenxionUrl)}</span>
              <span>{statusLabel(selected.status)}</span>
              {jobComplete ? (
                <>
                  <span>{selectedCounts.done} sent</span>
                  {selectedCounts.failed ? (
                    <span>{selectedCounts.failed} failed</span>
                  ) : null}
                </>
              ) : (
                <>
                  <span>{selectedCounts.processing} processing</span>
                  <span>{selectedCounts.waiting} waiting</span>
                  {selectedCounts.failed ? (
                    <span>{selectedCounts.failed} failed</span>
                  ) : null}
                </>
              )}
            </div>
            {!jobComplete && (selectedCounts.waiting > 0 || selectedCounts.processing > 0) && selected.agentRunningCount !== undefined && (
              <p className="mb-3 text-sm text-muted">
                {selected.agentRunningCount} matching Temporal workflows running · limit {job.maxConcurrent ?? job.batchSize}
              </p>
            )}
            {(selected.error || (!jobComplete && selected.agentCountError)) && (
              <p className="notice" role="status">
                {selected.error || selected.agentCountError} The destination will retry its Temporal check.
              </p>
            )}
            <ul className="divide-y divide-line rounded-md border border-line">
              {selected.items.map((item) => (
                <ItemRow
                  key={item._id}
                  item={item}
                  filesRemoved={Boolean(job.filesDeleted)}
                  canDelete={canManage && jobComplete}
                  deleting={deleting || deletingFiles || Boolean(deletingItemId)}
                  onDelete={() => onDeleteItem(item)}
                  onPreview={(file) => setPreview(file)}
                  onViewSql={() => setSqlItem(item)}
                />
              ))}
            </ul>
          </>
        ) : null}
      </div>

      {preview ? (
        <FilePreview file={preview} onClose={() => setPreview(null)} />
      ) : null}
      {sqlItem ? (
        <SqlPreview jobId={job._id} item={sqlItem} onClose={() => setSqlItem(null)} />
      ) : null}
    </div>
  );
}

function ItemRow({
  item,
  filesRemoved,
  canDelete,
  deleting,
  onDelete,
  onPreview,
  onViewSql,
}: {
  item: DispatchItem;
  filesRemoved: boolean;
  canDelete: boolean;
  deleting: boolean;
  onDelete: () => void;
  onPreview: (file: FileRecord) => void;
  onViewSql: () => void;
}) {
  const file = item.file || item.files?.[0];
  const traceUrl = temporalTraceUrl(item);
  const live =
    item.status === "sending" ||
    item.status === "pending" ||
    item.status === "running" ||
    item.status === "polling";
  const gone = filesRemoved || Boolean(file?.removedAt);

  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-sm">
            {file?.originalName || `File ${item.index}`}
          </p>
          <p className="mt-1 break-all text-xs text-muted">
            {file ? formatBytes(file.size) : ""}
            {item.eventId ? (
              <>
                {file ? " · " : ""}
                <span className="font-mono">{item.eventId}</span>
              </>
            ) : null}
            {item.docId ? (
              <>
                {file || item.eventId ? " · " : ""}
                <span className="font-mono">{item.docId}</span>
              </>
            ) : null}
          </p>
          {item.error ? <p className="mt-1 text-xs">{item.error}</p> : null}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <span
            className={`text-[11px] uppercase tracking-[0.14em] ${
              live ? "pulse-dot" : ""
            } ${item.status === "cancelled" ? "line-through text-muted" : ""}`}
          >
            {itemStatusLabel(item)}
          </span>
          {traceUrl && (
            <a
              href={traceUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`Trace ${file?.originalName || `file ${item.index}`} in Temporal (opens in a new tab)`}
              className="text-xs uppercase tracking-[0.14em] underline underline-offset-4"
            >
              Trace
            </a>
          )}
          {file && !gone ? (
            <>
              <button
                type="button"
                onClick={() => onPreview(file)}
                className="text-xs uppercase tracking-[0.14em] underline underline-offset-4"
              >
                Preview
              </button>
              <DownloadButton file={file}/>
            </>
          ) : gone ? (
            <span className="text-xs text-muted">Removed</span>
          ) : null}
          {item.docId ? (
            <button
              type="button"
              aria-label={`View SQL rows for ${file?.originalName || "this record"}`}
              title="View SQL rows"
              disabled={deleting}
              onClick={onViewSql}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted hover:bg-line hover:text-ink disabled:opacity-50"
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" />
                <circle cx="12" cy="12" r="3" />
              </svg>
            </button>
          ) : null}
          {canDelete ? (
            <button
              type="button"
              aria-label={`Delete ${file?.originalName || "this record"}`}
              title="Delete record"
              disabled={deleting}
              onClick={onDelete}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted hover:bg-line hover:text-ink disabled:opacity-50"
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M4 7h16" />
                <path d="M9 7V4h6v3" />
                <path d="M6 7l1 14h10l1-14" />
                <path d="M10 11v6" />
                <path d="M14 11v6" />
              </svg>
            </button>
          ) : null}
        </div>
      </div>
    </li>
  );
}
