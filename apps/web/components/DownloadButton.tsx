"use client";

import { useState } from "react";
import { downloadFile } from "@/lib/api";
import type { FileRecord } from "@/lib/types";

export function DownloadButton({ file }: { file: FileRecord }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function download() {
    setError("");
    setBusy(true);
    try {
      await downloadFile(file);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <span>
      <button className="quiet" disabled={busy} onClick={download}>
        {busy ? "Downloading…" : "Download"}
      </button>
      {error && <small role="alert">{error}</small>}
    </span>
  );
}
