import { JobModel } from "../models/Job.js";
import { triggerAgent } from "./atenxion.js";
import { emitJob } from "./live.js";
import {
  agentIdOfWorkflow,
  countRunningAgentWorkflows,
  isSuccessfulWorkflow,
  isTerminalWorkflow,
  listLinkedSubagents,
  pollLinkedSubagent,
  pollWorkflow,
  verifyTemporalAccess,
} from "./temporal.js";
import { DEFAULT_POLL_WAIT_SECONDS, extractWorkflowIds, sleep } from "../utils.js";

const processing = new Set();
const jobLocks = new Map();

export function enqueueJob(jobId) {
  const id = String(jobId);
  if (processing.has(id)) return;
  processing.add(id);
  processJob(id)
    .catch((error) => {
      console.error(`Job ${id} failed:`, error);
    })
    .finally(() => {
      processing.delete(id);
    });
}

export async function resumePendingJobs() {
  const pending = await JobModel.find({
    status: { $in: ["queued", "sending", "waiting"] },
  }).select("_id");

  for (const job of pending) {
    enqueueJob(job._id);
  }

}

export function withJobLock(jobId, fn) {
  const key = String(jobId);
  const previous = jobLocks.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(fn);
  jobLocks.set(key, current);
  const release = () => {
    if (jobLocks.get(key) === current) jobLocks.delete(key);
  };
  current.then(release, release);
  return current;
}

async function loadJob(id) {
  return JobModel.findById(id)
    .select("+atenxionToken +servers.atenxionToken")
    .populate("files")
    .populate("servers.items.file")
    .populate("batches.files");
}

function maxConcurrentOf(job) {
  return Number(job.maxConcurrent || job.batchSize || 1);
}

function pollWaitMsOf(job) {
  const seconds = Number(job?.pollWaitSeconds ?? DEFAULT_POLL_WAIT_SECONDS);
  if (!Number.isFinite(seconds) || seconds < 1) {
    return DEFAULT_POLL_WAIT_SECONDS * 1000;
  }
  return Math.round(seconds) * 1000;
}

function normalizeItemStatus(status) {
  if (status === "polling") return "running";
  return status;
}

function isTerminalItem(status) {
  return ["sent", "failed", "cancelled"].includes(status);
}

function allItemsTerminal(job) {
  if (job.servers?.length) {
    return job.servers.every((server) =>
      (server.items || []).every((item) => isTerminalItem(item.status))
    );
  }
  const batches = job.batches || [];
  return (
    batches.length > 0 && batches.every((batch) => isTerminalItem(batch.status))
  );
}

function isInFlight(item) {
  return ["sending", "running"].includes(normalizeItemStatus(item.status));
}

function serverStatus(server, cancelled) {
  const statuses = (server.items || []).map((item) => normalizeItemStatus(item.status));
  const sent = statuses.filter((status) => status === "sent").length;
  const failed = statuses.filter((status) => status === "failed").length;
  const active = statuses.filter((status) =>
    ["pending", "sending", "running"].includes(status)
  ).length;
  if (cancelled && active === 0) return "cancelled";
  if (active === 0 && failed === 0) return "completed";
  if (active === 0 && failed > 0 && sent > 0) return "partial";
  if (active === 0 && failed > 0 && sent === 0) return "failed";
  if (active > 0) return "sending";
  return server.status;
}

function jobStatusFromServers(job) {
  const servers = job.servers || [];
  const statuses = servers.map((server) => server.status);
  if (job.cancelledAt && allItemsTerminal(job)) return "cancelled";
  if (statuses.every((status) => status === "completed")) return "completed";
  if (statuses.every((status) => status === "failed")) return "failed";
  if (
    statuses.every((status) =>
      ["completed", "failed", "partial", "cancelled"].includes(status)
    )
  ) {
    return "partial";
  }
  return "sending";
}

function progressSnapshot(job) {
  return JSON.stringify({
    status: job.status,
    filesDeleted: job.filesDeleted,
    servers: (job.servers || []).map((server) => ({
      id: String(server._id),
      status: server.status,
      error: server.error || "",
      agentRunningCount: server.agentRunningCount,
      agentCountError: server.agentCountError,
      items: (server.items || []).map((item) => ({
        id: String(item._id),
        status: normalizeItemStatus(item.status),
        error: item.error || "",
        subagentStatuses: item.subagentWorkflows?.map((child) => child.temporalStatus),
      })),
    })),
  });
}

function migrateServerItems(server) {
  for (const item of server.items) {
    if (item.status === "sending") {
      item.status = "running";
      item.error = "Dispatch was interrupted before the trigger was confirmed.";
    }
    if (normalizeItemStatus(item.status) !== "running") continue;
    item.status = "running";
    if (!item.workflowId) {
      const workflow = extractWorkflowIds(item.responseBody);
      item.workflowId = workflow.workflowId || undefined;
      item.runId = workflow.runId || undefined;
    }
    if (!item.workflowId) item.error ||= "Atenxion has no recorded workflow ID for this file.";
  }
}

async function startNextFile(jobId, serverId, itemId) {
  const payload = await withJobLock(jobId, async () => {
    const job = await loadJob(jobId);
    if (!job) return null;
    const server = job.servers.id(serverId);
    const item = server?.items.id(itemId);
    if (job.cancelledAt || !item || item.status !== "pending") return null;

    job.status = "sending";
    server.status = "sending";
    item.status = "sending";
    await job.save();
    await emitJob(job._id);

    return {
      atenxionUrl: server.atenxionUrl,
      atenxionToken: server.atenxionToken,
      eventId: item.eventId,
      attachments: item.file?.publicUrl ? [item.file.publicUrl] : [],
      docId: job.includeDocId ? item.docId : undefined,
      additionalPayload: job.additionalPayload,
    };
  });

  if (!payload) return;

  let result;
  let triggerError;
  try {
    result = await triggerAgent(payload);
  } catch {
    triggerError = "Connection to Atenxion was interrupted before the trigger was confirmed.";
  }

  await withJobLock(jobId, async () => {
    const current = await loadJob(jobId);
    const currentItem = current?.servers.id(serverId)?.items.id(itemId);
    if (!currentItem) return;
    if (result) {
      currentItem.responseStatus = result.status;
      currentItem.responseBody = result.body;
      currentItem.workflowId = result.workflowId || undefined;
      currentItem.runId = result.runId || undefined;
    }

    if (result && !result.ok) {
      currentItem.status = "failed";
      currentItem.error = `Atenxion rejected the trigger (HTTP ${result.status}).`;
    } else if (current.cancelledAt) {
      currentItem.status = "cancelled";
    } else {
      currentItem.status = "running";
      currentItem.error = triggerError;
      if (result?.ok) {
        currentItem.sentAt = new Date();
        if (!currentItem.workflowId) {
          currentItem.error = "Atenxion accepted the trigger without returning a workflow ID.";
        }
      }
    }
    await current.save();
    await emitJob(current._id);
  });
}

function temporalError(error) {
  return error.name === "TimeoutError" ? "Temporal status check timed out." : error.message;
}

async function readItemStatus(server, item) {
  const id = item._id;
  const connection = {
    temporalUrl: server.temporalUrl,
    atenxionToken: server.atenxionToken,
  };
  const expectedChildAgentIds = new Set(server.agentIds);
  expectedChildAgentIds.delete(agentIdOfWorkflow(item.workflowId));
  const storedSubagents = item.agentLinksConfirmed
    ? item.subagentWorkflows
      ?.filter((child) => expectedChildAgentIds.has(agentIdOfWorkflow(child.workflowId)))
      .map((child) => child.toObject())
    : undefined;
  let main;
  try {
    main = storedSubagents?.length
      ? { runId: item.runId, workflowStatus: item.temporalStatus }
      : await pollWorkflow({
        ...connection,
        workflowId: item.workflowId,
        runId: item.runId,
        followContinuation: !expectedChildAgentIds.size,
      });
    const mainFinished = isTerminalWorkflow(main.workflowStatus);
    if (!expectedChildAgentIds.size) {
      return {
        id,
        ...main,
        finished: mainFinished,
        subagentWorkflows: item.subagentWorkflows?.length ? [] : undefined,
      };
    }
    if (!mainFinished && main.workflowStatus !== "WORKFLOW_EXECUTION_STATUS_CONTINUED_AS_NEW") {
      return { id, ...main };
    }

    let subagents = storedSubagents;
    if (!subagents) {
      const firstRunId = extractWorkflowIds(item.responseBody).runId;
      const history = await listLinkedSubagents(
        connection, { workflowId: item.workflowId, runId: main.runId }, expectedChildAgentIds, firstRunId
      );
      if (history.nextRunId) {
        return { id, runId: history.nextRunId, workflowStatus: "WORKFLOW_EXECUTION_STATUS_CONTINUED_AS_NEW" };
      }
      subagents = history.linked;
      const linkedAgentIds = new Set(subagents.map((child) => agentIdOfWorkflow(child.workflowId)));
      if ([...expectedChildAgentIds].some((agentId) => !linkedAgentIds.has(agentId))) {
        throw new Error("Temporal has yet to link every configured Agent ID to this file.");
      }
      if (subagents.some((child) => !child.runId && !isTerminalWorkflow(child.temporalStatus))) {
        throw new Error("Temporal has yet to confirm every linked workflow's run.");
      }
    }

    const checks = await Promise.allSettled(subagents.map((child) => pollLinkedSubagent(connection, child)));
    const subagentWorkflows = checks.map((check, index) =>
      check.status === "fulfilled" ? check.value : subagents[index]
    );
    const error = checks.find((check) => check.status === "rejected")?.reason;
    return {
      id,
      ...main,
      subagentWorkflows,
      finished: mainFinished && !error && subagentWorkflows.every((child) => isTerminalWorkflow(child.temporalStatus)),
      error: error ? `Subagent status unconfirmed. ${temporalError(error)}` : undefined,
    };
  } catch (error) {
    return { id, ...main, error: temporalError(error) };
  }
}

async function readAgentActivity(server) {
  try {
    return { count: await countRunningAgentWorkflows(server) };
  } catch (error) {
    return { error: temporalError(error) };
  }
}

function applyStatuses(server, results) {
  for (const result of results) {
    const item = server.items.id(result.id);
    if (!item || item.status !== "running") continue;
    item.error = result.error;
    if (!result.workflowStatus) continue;
    item.temporalStatus = result.workflowStatus;
    item.runId = result.runId;
    item.polledAt = new Date();
    if (result.subagentWorkflows) {
      item.subagentWorkflows = result.subagentWorkflows;
      item.agentLinksConfirmed = true;
    }
    if (!result.finished) continue;
    const failedSubagent = result.subagentWorkflows?.find((child) => !isSuccessfulWorkflow(child.temporalStatus));
    item.status = isSuccessfulWorkflow(result.workflowStatus) && !failedSubagent ? "sent" : "failed";
    if (item.status === "failed") {
      const state = (failedSubagent?.temporalStatus || result.workflowStatus)
        .replace("WORKFLOW_EXECUTION_STATUS_", "").replaceAll("_", " ").toLowerCase();
      item.error = failedSubagent ? `Subagent workflow ${state}.` : `Temporal workflow ${state}.`;
    }
  }
}

async function processServer(jobId, serverId) {
  let temporalReady = false;
  let latestAgentActivity;
  let agentCountRequest;
  while (true) {
    const current = await loadJob(jobId);
    const destination = current?.servers.id(serverId);
    if (!destination || destination.items.every((item) => isTerminalItem(item.status))) return;

    let accessError;
    let results = [];
    if (!current.cancelledAt) {
      if (!temporalReady && destination.items.some((item) => item.status === "pending")) {
        try {
          await verifyTemporalAccess(destination);
          temporalReady = true;
        } catch (error) {
          accessError = temporalError(error);
        }
      }
      if (!accessError && destination.agentIds?.length) {
        agentCountRequest ??= readAgentActivity(destination)
          .then((activity) => { latestAgentActivity = activity; })
          .finally(() => { agentCountRequest = undefined; });
      }
      const tracked = destination.items.filter((item) => item.status === "running" && item.workflowId);
      results = await Promise.all(tracked.map((item) => readItemStatus(destination, item)));
    }
    const agentActivity = accessError ? undefined : latestAgentActivity;

    const step = await withJobLock(jobId, async () => {
      const job = await loadJob(jobId);
      const server = job?.servers.id(serverId);
      if (!server) return { stop: true };

      const before = progressSnapshot(job);
      const cancelled = Boolean(job.cancelledAt);
      if (cancelled) {
        for (const item of server.items) {
          if (!isTerminalItem(item.status)) item.status = "cancelled";
        }
      } else {
        applyStatuses(server, results);
      }

      server.error = cancelled ? undefined : accessError;
      server.agentRunningCount = cancelled ? undefined : agentActivity?.count;
      server.agentCountError = cancelled ? undefined : agentActivity?.error;
      server.status = serverStatus(server, cancelled);
      if (job.isModified()) await job.save();
      if (before !== progressSnapshot(job)) await emitJob(job._id);
      if (server.items.every((item) => isTerminalItem(item.status))) return { stop: true };

      const slots = Math.max(0, maxConcurrentOf(job) - server.items.filter(isInFlight).length);
      const ids = temporalReady
        ? server.items.filter((item) => item.status === "pending").slice(0, slots).map((item) => item._id)
        : [];
      return { ids, wait: pollWaitMsOf(job) };
    });

    if (step.stop) return;
    await Promise.all(step.ids.map((itemId) => startNextFile(jobId, serverId, itemId)));
    await sleep(step.wait);
  }
}

async function processJob(jobId) {
  const ready = await withJobLock(jobId, async () => {
    let job = await loadJob(jobId);
    if (!job) return false;

    if (["completed", "cancelled", "failed", "partial"].includes(job.status)) {
      return false;
    }

    if (!job.startedAt) {
      job.startedAt = new Date();
    }

    if (!job.servers?.length && job.batches?.length) {
      job.servers.push({
        atenxionUrl: job.atenxionUrl,
        temporalUrl: job.temporalUrl,
        atenxionToken: job.atenxionToken,
        status: "queued",
        items: job.batches.map((batch) => ({
          index: batch.index,
          eventId: batch.eventId,
          file: batch.files?.[0]?._id || batch.files?.[0],
          status: batch.status === "polling" ? "running" : batch.status,
          docId: batch.docId,
          workflowId: batch.workflowId,
          runId: batch.runId,
          temporalStatus: batch.temporalStatus,
          error: batch.error,
        })),
      });
    }

    (job.servers || []).forEach((server) => migrateServerItems(server));
    await job.save();
    return Boolean(job.servers?.length);
  });

  if (!ready) return;

  const current = await loadJob(jobId);
  if (!current?.servers?.length) return;

  await Promise.all(current.servers.map((server) => processServer(jobId, server._id)));

  await withJobLock(jobId, async () => {
    const job = await loadJob(jobId);
    if (!job) return;
    job.servers.forEach((server) => {
      server.status = serverStatus(server, Boolean(job.cancelledAt));
    });
    job.status = jobStatusFromServers(job);
    if (allItemsTerminal(job)) {
      job.completedAt = job.completedAt || new Date();
    }
    await job.save();
    await emitJob(job._id);
  });
}
