import { authHeaders, redirectToLogin } from "./auth";
import { apiBase, type FileRecord, type JobRecord, type SqlPreview } from "./types";

async function readError(response: Response) {
  if (response.status === 401) {
    if (typeof window !== "undefined") {
      redirectToLogin();
    }
    return "Session expired. Please sign in again.";
  }
  try {
    const body = (await response.json()) as { error?: string };
    return body.error || `Request failed (${response.status})`;
  } catch {
    return `Request failed (${response.status})`;
  }
}

export async function uploadFiles(files: File[], panelId: string) {
  const form = new FormData();
  files.forEach((file) => form.append("files", file));
  const response = await fetch(`${apiBase()}/api/upload?panelId=${encodeURIComponent(panelId)}`, {
    method: "POST",
    headers: authHeaders(),
    body: form,
  });
  if (!response.ok) throw new Error(await readError(response));
  const body = (await response.json()) as { files: FileRecord[] };
  return body.files.map((file) => ({
    ...file,
    _id: file._id || file.id || "",
  }));
}

export async function startAnalyze(payload: {
  panelId: string;
  fileIds: string[];
}) {
  const response = await fetch(`${apiBase()}/api/analyze`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(await readError(response));
  const body = (await response.json()) as { job: JobRecord };
  return body.job;
}

export async function fetchJobs(q: string, panel: string, page: number) {
  const params = new URLSearchParams({ q, panel, page: String(page), limit: "25" });
  const response = await fetch(`${apiBase()}/api/jobs?${params}`, {
    headers: authHeaders(),
  });
  if (!response.ok) throw new Error(await readError(response));
  return (await response.json()) as { jobs: JobRecord[]; page: number; pages: number; total: number; all: number; active: number };
}

export async function fetchJob(id: string) {
  const response = await fetch(`${apiBase()}/api/jobs/${id}`, {
    headers: authHeaders(),
  });
  if (!response.ok) throw new Error(await readError(response));
  const body = (await response.json()) as { job: JobRecord };
  return body.job;
}

export async function cancelJob(id: string) {
  const response = await fetch(`${apiBase()}/api/jobs/${id}/cancel`, {
    method: "POST",
    headers: authHeaders(),
  });
  if (!response.ok) throw new Error(await readError(response));
  const body = (await response.json()) as { job: JobRecord };
  return body.job;
}

export async function deleteJob(id: string) {
  const response = await fetch(`${apiBase()}/api/jobs/${id}`, {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (!response.ok) throw new Error(await readError(response));
}

export async function fetchSqlPreview(jobId: string, itemId: string): Promise<SqlPreview> {
  const response = await fetch(`${apiBase()}/api/jobs/${jobId}/items/${itemId}/sql`, {
    headers: authHeaders(),
  });
  if (!response.ok) throw new Error(await readError(response));
  return (await response.json()) as SqlPreview;
}

export async function deleteJobItem(jobId: string, itemId: string): Promise<JobRecord | null> {
  const response = await fetch(`${apiBase()}/api/jobs/${jobId}/items/${itemId}`, {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (!response.ok) throw new Error(await readError(response));
  const body = (await response.json()) as { job: JobRecord | null };
  return body.job;
}

export async function deleteJobFiles(id: string) {
  const response = await fetch(`${apiBase()}/api/jobs/${id}/delete-files`, {
    method: "POST",
    headers: authHeaders(),
  });
  if (!response.ok) throw new Error(await readError(response));
  const body = (await response.json()) as { job: JobRecord };
  return body.job;
}

export async function downloadFile(file: FileRecord) {
  const res = await fetch(apiBase() + "/api/files/" + file._id + "/download", { headers: authHeaders() });
  if (!res.ok) throw new Error(await readError(res));
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = file.originalName;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
}
