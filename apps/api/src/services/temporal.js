import { normalizeUrl } from "../utils.js";
import { normalizeAgentIds } from "./config.js";

const WORKFLOW_API = "/api/v1/namespaces";
const REQUEST_TIMEOUT_MS = 10000;
const RUNNING_WORKFLOWS_QUERY = 'ExecutionStatus="Running"';
const STATUS_PREFIX = "WORKFLOW_EXECUTION_STATUS_";
const WORKFLOW_STATES = [
  "UNSPECIFIED",
  "RUNNING",
  "COMPLETED",
  "FAILED",
  "CANCELED",
  "TERMINATED",
  "CONTINUED_AS_NEW",
  "TIMED_OUT",
];
const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELED", "CANCELLED", "TERMINATED", "TIMED_OUT"]);

function matchesConfiguredAgent(workflowId, configured) {
  const name = workflowId.match(/^chat-temporal-agent-(.+)-[a-f0-9]{32}$/i)?.[1];
  if (configured.has(name)) return true;
  const legacyId = workflowId.match(/^chat-temporal-agent-([a-f0-9]{24})-/i)?.[1];
  return configured.has(legacyId?.toLowerCase());
}

function workflowState(status) {
  const value = String(status ?? "").toUpperCase();
  if (/^\d+$/.test(value)) return WORKFLOW_STATES[Number(value)] || "";
  return value.replace(STATUS_PREFIX, "");
}

export function isTerminalWorkflow(status) {
  return TERMINAL.has(workflowState(status));
}

export function isSuccessfulWorkflow(status) {
  return workflowState(status) === "COMPLETED";
}

async function requestTemporal(
  temporalUrl, route, atenxionToken, signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS), namespace = "default"
) {
  const headers = { Accept: "application/json" };
  if (atenxionToken) headers.Authorization = atenxionToken;
  const response = await fetch(normalizeUrl(temporalUrl) + WORKFLOW_API + "/" + encodeURIComponent(namespace) + route, {
    headers,
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Temporal returned HTTP ${response.status}.`);
  }
  return response;
}

export async function verifyTemporalAccess({ temporalUrl, atenxionToken }) {
  const response = await requestTemporal(temporalUrl, "", atenxionToken);
  await response.body?.cancel().catch(() => {});
  if (!response.headers.get("content-type")?.includes("application/json")) {
    throw new Error("Temporal did not return a namespace response.");
  }
}

export async function countRunningAgentWorkflows({ temporalUrl, atenxionToken, agentIds }) {
  const configured = new Set(normalizeAgentIds(agentIds));
  const executions = new Set();
  const seenPageTokens = new Set();
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let nextPageToken;
  do {
    const query = new URLSearchParams({ query: RUNNING_WORKFLOWS_QUERY });
    if (nextPageToken) query.set("nextPageToken", nextPageToken);
    const response = await requestTemporal(temporalUrl, `/workflows?${query}`, atenxionToken, signal);
    const page = await response.json();
    if (!page || typeof page !== "object" || Array.isArray(page)) {
      throw new Error("Temporal did not return a workflow list.");
    }
    // An empty protobuf list can be encoded as {}.
    const rows = page.executions ?? [];
    if (!Array.isArray(rows) || (page.executions === undefined &&
        Object.keys(page).some((key) => key !== "nextPageToken"))) {
      throw new Error("Temporal did not return a workflow list.");
    }
    for (const row of rows) {
      const { workflowId, runId } = row?.execution || {};
      if (!workflowId) throw new Error("Temporal returned a workflow without an ID.");
      if (matchesConfiguredAgent(workflowId, configured)) {
        executions.add(runId ? `${workflowId}/${runId}` : workflowId);
      }
    }
    nextPageToken = page.nextPageToken;
    if (nextPageToken) {
      if (seenPageTokens.has(nextPageToken)) {
        throw new Error("Temporal returned an incomplete workflow list.");
      }
      seenPageTokens.add(nextPageToken);
    }
  } while (nextPageToken);
  return executions.size;
}

export async function pollWorkflow({
  temporalUrl, atenxionToken, workflowId, runId, namespace, followContinuation = true,
}) {
  const route = `/workflows/${encodeURIComponent(workflowId)}`;
  const describe = async (id) => {
    const query = id ? `?${new URLSearchParams({ "execution.runId": id })}` : "";
    const response = await requestTemporal(temporalUrl, route + query, atenxionToken, undefined, namespace);
    const body = await response.json();
    const info = body?.workflowExecutionInfo;
    const state = workflowState(info?.status ?? body?.status);
    const execution = info?.execution;
    if (!WORKFLOW_STATES.includes(state) && !TERMINAL.has(state)) {
      throw new Error("Temporal did not return a workflow status.");
    }
    if (execution?.workflowId && execution.workflowId !== workflowId) {
      throw new Error("Temporal returned a different workflow.");
    }
    if (id && execution?.runId && execution.runId !== id) {
      throw new Error("Temporal returned a different run.");
    }
    return { state, runId: execution?.runId || id };
  };

  let workflow = await describe(runId);
  if (followContinuation && workflow.state === "CONTINUED_AS_NEW" && runId) {
    workflow = await describe();
  }
  return {
    workflowStatus: STATUS_PREFIX + workflow.state,
    runId: workflow.runId || runId,
  };
}
