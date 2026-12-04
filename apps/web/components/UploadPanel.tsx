"use client";

import { useMemo, useRef, useState } from "react";
import { uploadFiles, startAnalyze } from "@/lib/api";
import type { Panel } from "@/lib/workspace";
import {
  ACCEPT_ATTR,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  MAX_FILES,
  formatBytes,
  isAllowedFile,
  type FileRecord,
  type JobRecord,
} from "@/lib/types";

type Staged = {
  localId: string;
  file: File;
  status: "ready" | "uploading" | "uploaded" | "error";
  error?: string;
  remote?: FileRecord;
};

type Props = {
  panel: Panel;
  onDispatched: (job: JobRecord) => void;
};

export function UploadPanel({ panel, onDispatched }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const replaceMode = useRef(false);
  const [items, setItems] = useState<Staged[]>([]);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);

  const totals = useMemo(() => {
    const bytes = items.reduce((sum, item) => sum + item.file.size, 0);
    return { count: items.length, bytes };
  }, [items]);

  function addFiles(fileList: FileList | File[]) {
    const incoming = Array.from(fileList);
    setBanner(null);
    setItems((current) => {
      const next = replaceMode.current ? [] : [...current];
      replaceMode.current = false;
      for (const file of incoming) {
        if (next.length >= MAX_FILES) {
          setBanner("Maximum 500 files.");
          break;
        }
        if (!isAllowedFile(file)) {
          next.push({
            localId: crypto.randomUUID(),
            file,
            status: "error",
            error: "Only PDF, DOCX, and XLSX files are supported.",
          });
          continue;
        }
        if (file.size > MAX_FILE_BYTES) {
          next.push({
            localId: crypto.randomUUID(),
            file,
            status: "error",
            error: "File exceeds the 50 MB limit.",
          });
          continue;
        }
        next.push({
          localId: crypto.randomUUID(),
          file,
          status: "ready",
        });
      }
      const totalBytes = next
        .filter((item) => item.status !== "error")
        .reduce((sum, item) => sum + item.file.size, 0);
      if (totalBytes > MAX_TOTAL_BYTES) {
        setBanner("The total upload exceeds the 1 GB limit.");
      }
      return next;
    });
  }

  async function onUpload() {
    setBanner(null);
    const valid = items.filter((item) => item.status !== "error");
    if (!valid.length) {
      setBanner("Add at least one valid file.");
      return;
    }
    const totalBytes = valid.reduce((sum, item) => sum + item.file.size, 0);
    if (totalBytes > MAX_TOTAL_BYTES) {
      setBanner("The total upload exceeds the 1 GB limit.");
      return;
    }

    try {
      const uploaded: FileRecord[] = [];
      for (let i = 0; i < valid.length; i += 1) {
        const item = valid[i];
        setBusy(`Uploading ${i + 1} / ${valid.length}`);
        setItems((current) =>
          current.map((row) =>
            row.localId === item.localId
              ? { ...row, status: "uploading", error: undefined }
              : row
          )
        );
        try {
          const [remote] = item.remote
            ? [item.remote]
            : await uploadFiles([item.file], panel.id);
          uploaded.push(remote);
          setItems((current) =>
            current.map((row) =>
              row.localId === item.localId
                ? { ...row, status: "uploaded", remote }
                : row
            )
          );
        } catch (error) {
          const message =
            error instanceof Error ? error.message : "Upload failed.";
          setItems((current) =>
            current.map((row) =>
              row.localId === item.localId
                ? { ...row, status: "ready", error: message }
                : row
            )
          );
          setBusy(null);
          setBanner(message);
          return;
        }
      }

      setBusy("Starting queue…");
      const job = await startAnalyze({
        fileIds: uploaded.map((file) => file._id),
        panelId: panel.id,
      });
      setItems([]);
      setBusy(null);
      onDispatched(job);
    } catch (error) {
      setBusy(null);
      setBanner(error instanceof Error ? error.message : "Dispatch failed.");
    }
  }

  return (
    <fieldset aria-label="Document upload" disabled={Boolean(busy)} className="upload-box overflow-hidden rounded-lg border border-line bg-white shadow-[0_14px_40px_rgba(18,18,18,0.05)]">
      <div className="upload-head"><h2>Prepare documents</h2><span className="status-chip">{panel.destinationCount} destination{panel.destinationCount === 1 ? "" : "s"}</span></div>
      <div className="mono-scroll overflow-auto px-6 py-7 md:px-10">
        <div
          onDragOver={(event) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragging(false);
            if (!busy && event.dataTransfer.files.length) addFiles(event.dataTransfer.files);
          }}
          className={`flex min-h-[180px] flex-col items-center justify-center rounded-xl border border-dashed px-6 py-10 text-center transition ${
            dragging ? "border-ink bg-paper" : "border-line bg-paper/50"
          }`}
        >
          <div className="mb-5 flex h-12 w-12 items-center justify-center rounded-full border border-line bg-white">
            <span className="text-xl text-muted">↑</span>
          </div>
          <p className="font-serif text-3xl">Drop files here</p>
          <p className="my-1 text-xs text-muted">or</p>
          <button
            type="button"
            onClick={() => { replaceMode.current = false; inputRef.current?.click(); }}
            className="mt-3 rounded-md border border-ink px-5 py-2.5 text-xs font-medium uppercase tracking-[0.14em] transition hover:bg-ink hover:text-paper"
          >
            Browse files
          </button>
          <p className="mt-4 text-xs text-muted">
            PDF, DOCX, XLSX · 50 MB each · 1 GB total · 500 files max
          </p>
        </div>

        <input
          ref={inputRef}
          type="file"
          accept={ACCEPT_ATTR}
          multiple
          className="hidden"
          onChange={(event) => {
            if (event.target.files?.length) addFiles(event.target.files);
            event.target.value = "";
          }}
        />

        <div className="mt-6 flex items-center justify-between gap-3">
          <p className="text-sm font-medium">
            {totals.count
              ? `${totals.count} file${totals.count === 1 ? "" : "s"} · ${formatBytes(totals.bytes)}`
              : "No files selected"}
          </p>
          <button
            type="button"
            onClick={() => {
              replaceMode.current = true;
              inputRef.current?.click();
            }}
            className="rounded-md border border-line px-3 py-1.5 text-xs font-medium uppercase tracking-[0.14em] text-muted transition hover:border-ink hover:text-ink"
          >
            Replace
          </button>
        </div>

        {items.length ? (
          <ul className="mt-4 divide-y divide-line rounded-xl border border-line bg-paper/50">
            {items.map((item) => (
              <li
                key={item.localId}
                className="flex items-start justify-between gap-3 px-4 py-3 text-sm"
              >
                <div className="min-w-0">
                  <p className="truncate">{item.file.name}</p>
                  <p className="text-xs text-muted">
                    {formatBytes(item.file.size)}
                    {item.status === "uploading" ? " · uploading" : ""}
                    {item.status === "uploaded" ? " · stored" : ""}
                    {item.error ? ` · ${item.error}` : ""}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setItems((current) =>
                      current.filter((row) => row.localId !== item.localId)
                    )
                  }
                  className="text-xs uppercase tracking-[0.14em] text-muted hover:text-ink"
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        {banner ? (
          <p className="mt-4 rounded-lg border border-ink bg-paper px-4 py-3 text-sm">
            {banner}
          </p>
        ) : null}
      </div>

      <div className="flex items-center justify-between gap-4 border-t border-line bg-paper px-6 py-5 md:px-10">
        <p className="hidden text-xs text-muted sm:block">
          {panel.destinationCount ? "Files go to this panel’s configured destinations." : "An administrator must complete this panel’s destination settings."}
        </p>
        <button
          type="button"
          disabled={Boolean(busy) || !panel.destinationCount || !items.some(item => item.status !== "error")}
          onClick={onUpload}
          className="ml-auto rounded-md border border-ink bg-ink px-7 py-3 text-xs font-medium uppercase tracking-[0.16em] text-paper transition disabled:opacity-50 hover:bg-transparent hover:text-ink"
        >
          {busy || "Submit to " + panel.name}
        </button>
      </div>
    </fieldset>
  );
}
