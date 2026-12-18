import { env } from "next-runtime-env";

export const MAX_FILES = 500;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
export const ACCEPT_EXTENSIONS = [".pdf", ".docx", ".xlsx"] as const;
export const ACCEPT_ATTR = ".pdf,.docx,.xlsx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export type DestinationConfig = {
  atenxionUrl: string;
  temporalUrl: string;
  atenxionToken: string;
  agentIds: string[];
};

export type PayloadPair = {
  key: string;
  value: string;
};

export type AppConfig = {
  servers: DestinationConfig[];
  maxConcurrent: number;
  includeDocId: boolean;
  additionalPayload: PayloadPair[];
  pollWaitSeconds: number;
};

export type SqlCell = string | number | boolean | null;

export type SqlTablePreview = {
  table: string;
  count: number;
  columns: string[];
  rows: SqlCell[][];
};

export type SqlPreview = {
  docId: string;
  total: number;
  tables: SqlTablePreview[];
};

export type FileRecord = {
  _id: string;
  id?: string;
  originalName: string;
  storedName: string;
  mimeType: string;
  size: number;
  publicUrl: string;
  removedAt?: string;
  createdAt?: string;
};

export type ItemStatus =
  | "pending"
  | "sending"
  | "running"
  | "polling"
  | "sent"
  | "failed"
  | "cancelled";

export type DispatchItem = {
  _id: string;
  index: number;
  eventId: string;
  file?: FileRecord;
  files?: FileRecord[];
  status: ItemStatus;
  docId?: string;
  workflowId?: string;
  runId?: string;
  temporalStatus?: string;
  polledAt?: string;
  sentAt?: string;
  responseStatus?: number;
  responseBody?: unknown;
  error?: string;
};

export type ServerRun = {
  _id: string;
  atenxionUrl: string;
  temporalUrl: string;
  status: string;
  error?: string;
  agentRunningCount?: number;
  agentCountError?: string;
  items: DispatchItem[];
};

export type JobStatus =
  | "queued"
  | "sending"
  | "waiting"
  | "completed"
  | "cancelled"
  | "failed"
  | "partial";

export type JobRecord = {
  panelId: string;
  panelName: string;
  ownerId?: string;
  ownerEmail: string;
  _id: string;
  eventId: string;
  atenxionUrl: string;
  temporalUrl?: string;
  maxConcurrent?: number;
  batchSize: number;
  includeDocId?: boolean;
  waitTime?: number;
  status: JobStatus;
  files: FileRecord[];
  servers?: ServerRun[];
  batches?: DispatchItem[];
  filesDeleted?: boolean;
  startedAt?: string;
  completedAt?: string;
  cancelledAt?: string;
  createdAt: string;
  updatedAt?: string;
};

export function apiBase() {
  const raw = env("NEXT_PUBLIC_API_URL") || "http://localhost:3020";
  return raw.replace(/\/+$/, "");
}

export function wsUrl() {
  return apiBase().replace(/^http/, "ws") + "/ws";
}

export function normalizeAtenxionUrl(url: string) {
  return url.trim().replace(/\/+$/, "");
}

export function temporalTraceUrl({ workflowId, runId }: DispatchItem) {
  if (!workflowId || !runId) return null;
  const uiUrl = env("NEXT_PUBLIC_TEMPORAL_UI_URL");
  if (!uiUrl) return null;
  try {
    const url = new URL(uiUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const base = url.origin + url.pathname.replace(/\/+$/, "");
    return `${base}/namespaces/default/workflows/${encodeURIComponent(workflowId)}/${encodeURIComponent(runId)}/timeline`;
  } catch {
    return null;
  }
}

export function isActiveStatus(status: JobStatus) {
  return status === "queued" || status === "sending" || status === "waiting";
}

export function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

export function fileExtension(name: string) {
  const index = name.lastIndexOf(".");
  return index >= 0 ? name.slice(index).toLowerCase() : "";
}

export function isAllowedFile(file: File) {
  return [".pdf", ".docx", ".xlsx"].includes(fileExtension(file.name));
}

export function concurrencyOf(job: JobRecord) {
  return Number(job.maxConcurrent || job.batchSize || 1);
}

export function jobServers(job: JobRecord): ServerRun[] {
  if (job.servers?.length) return job.servers;
  return [
    {
      _id: "legacy",
      atenxionUrl: job.atenxionUrl,
      temporalUrl: job.temporalUrl || "",
      status: job.status,
      items: (job.batches || []).map((batch) => ({
        ...batch,
        file: batch.file || batch.files?.[0],
      })),
    },
  ];
}

export function formatWhen(value?: string) {
  if (!value) return "";
  return new Date(value).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function normalizeItemStatus(status: string) {
  if (status === "polling") return "running";
  return status;
}

export function itemCounts(items: DispatchItem[]) {
  const normalized = items.map((item) => normalizeItemStatus(item.status));
  const waiting = normalized.filter((status) => status === "pending").length;
  const sending = normalized.filter((status) => status === "sending").length;
  const processing = normalized.filter((status) => status === "running").length;
  const failed = normalized.filter((status) => status === "failed").length;
  const done = normalized.filter((status) => status === "sent").length;
  const cancelled = normalized.filter((status) => status === "cancelled").length;
  const finished = done + failed + cancelled;
  return {
    total: items.length,
    done,
    finished,
    running: processing + sending,
    processing,
    sending,
    waiting,
    failed,
    cancelled,
  };
}

export function submissionCounts(job: JobRecord) {
  const servers = jobServers(job);
  const items = servers.flatMap((server) => server.items);
  return {
    ...itemCounts(items),
    servers: servers.length,
    files: job.files?.length || 0,
  };
}

export function statusLabel(status: string) {
  const normalized = normalizeItemStatus(status);
  if (normalized === "completed") return "Dispatch complete";
  if (normalized === "sent") return "Sent";
  if (normalized === "running") return "running";
  if (normalized === "sending") return "sending";
  if (normalized === "pending") return "waiting";
  if (normalized === "failed") return "failed";
  if (normalized === "cancelled") return "cancelled";
  return normalized.replace(/_/g, " ");
}

export function itemStatusLabel(item: DispatchItem) {
  const normalized = normalizeItemStatus(item.status);
  if (normalized === "sent") {
    return item.temporalStatus === "WORKFLOW_EXECUTION_STATUS_COMPLETED" ? "Completed" : "Sent";
  }
  if (normalized === "failed") return "failed";
  if (normalized === "cancelled") return "cancelled";
  if (normalized === "sending") return "sending";
  if (normalized === "running") {
    if (item.error) return "Status unconfirmed";
    if (item.temporalStatus === "WORKFLOW_EXECUTION_STATUS_COMPLETED") return "Waiting for agents";
    return "running";
  }
  if (normalized === "pending") return "waiting";
  return normalized;
}
