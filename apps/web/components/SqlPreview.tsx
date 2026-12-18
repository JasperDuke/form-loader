"use client";

import { useEffect, useState } from "react";
import { fetchSqlPreview } from "@/lib/api";
import type { DispatchItem, SqlPreview as SqlPreviewData, SqlTablePreview } from "@/lib/types";

type Props = {
  jobId: string;
  item: DispatchItem;
  onClose: () => void;
};

export function SqlPreview({ jobId, item, onClose }: Props) {
  const file = item.file || item.files?.[0];
  const [preview, setPreview] = useState<SqlPreviewData | null>(null);
  const [selectedTable, setSelectedTable] = useState<string>("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    fetchSqlPreview(jobId, item._id)
      .then((data) => {
        if (cancelled) return;
        setPreview(data);
        const withRows = data.tables.find((table) => table.count > 0);
        setSelectedTable((withRows || data.tables[0])?.table || "");
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Could not load SQL rows.");
      });
    return () => {
      cancelled = true;
    };
  }, [jobId, item._id]);

  const selected: SqlTablePreview | undefined = preview?.tables.find(
    (table) => table.table === selectedTable
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button
        type="button"
        className="absolute inset-0 bg-ink/40"
        aria-label="Close SQL preview"
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="sql-preview-title"
        className="relative flex h-[90vh] w-full max-w-5xl flex-col rounded-lg border border-line bg-paper"
      >
        <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <p id="sql-preview-title" className="truncate font-medium">
              {file?.originalName || "SQL rows"}
            </p>
            <p className="mt-1 break-all font-mono text-xs text-muted">
              {item.docId}
              {preview
                ? ` · ${preview.total} ${preview.total === 1 ? "row" : "rows"} across ${preview.tables.length} tables`
                : ""}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md px-3 py-1.5 text-xs font-medium uppercase tracking-[0.14em] text-muted hover:bg-wash hover:text-ink"
          >
            Close
          </button>
        </div>

        {error ? (
          <p className="px-5 py-6 text-sm" role="alert">
            {error}
          </p>
        ) : !preview ? (
          <p className="px-5 py-6 text-sm text-muted">Loading SQL rows…</p>
        ) : (
          <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[260px_minmax(0,1fr)]">
            <ul className="overflow-auto border-b border-line md:border-b-0 md:border-r">
              {preview.tables.map((table) => {
                const active = table.table === selectedTable;
                return (
                  <li key={table.table}>
                    <button
                      type="button"
                      aria-current={active ? "true" : undefined}
                      onClick={() => setSelectedTable(table.table)}
                      className={`flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-sm hover:bg-wash ${
                        active ? "bg-wash" : ""
                      }`}
                    >
                      <span className="truncate font-mono text-xs">{table.table}</span>
                      <span className="shrink-0 text-xs text-muted">{table.count}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
            <div className="min-h-0 overflow-auto p-4">
              {!selected || selected.count === 0 ? (
                <p className="text-sm text-muted">No rows for this Doc_ID.</p>
              ) : (
                <>
                  <p className="mb-3 text-xs text-muted">
                    Showing {selected.rows.length} of {selected.count}
                  </p>
                  <div className="overflow-auto rounded-md border border-line">
                    <table className="min-w-full border-collapse text-left text-xs">
                      <thead className="bg-wash">
                        <tr>
                          {selected.columns.map((column) => (
                            <th
                              key={column}
                              className="whitespace-nowrap border-b border-line px-3 py-2 font-medium"
                            >
                              {column}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {selected.rows.map((row, rowIndex) => (
                          <tr key={rowIndex} className="border-b border-line last:border-b-0">
                            {row.map((cell, cellIndex) => (
                              <td
                                key={`${rowIndex}-${cellIndex}`}
                                className="max-w-xs truncate px-3 py-2 align-top"
                                title={cell == null ? "" : String(cell)}
                              >
                                {cell == null ? "—" : String(cell)}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
