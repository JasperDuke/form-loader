import { normalizeUrl } from "../utils.js";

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

const CHILD_OUTCOMES = {
  childWorkflowExecutionCompletedEventAttributes: "COMPLETED",
  childWorkflowExecutionFailedEventAttributes: "FAILED",
  childWorkflowExecutionCanceledEventAttributes: "CANCELED",
  childWorkflowExecutionTerminatedEventAttributes: "TERMINATED",
  childWorkflowExecutionTimedOutEventAttributes: "TIMED_OUT",
  startChildWorkflowExecutionFailedEventAttributes: "FAILED",
};

const CLOSED_RUN_ATTRIBUTES = [
  "workflowExecutionCompletedEventAttributes",
  "workflowExecutionFailedEventAttributes",
  "workflowExecutionTimedOutEventAttributes",
  "workflowExecutionContinuedAsNewEventAttributes",
  "workflowExecutionCanceledEventAttributes",
  "workflowExecutionTerminatedEventAttributes",
];

export function agentIdOfWorkflow(workflowId) {
  return workflowId?.match(/^chat-temporal-agent-([a-f0-9]{24})-/i)?.[1]?.toLowerCase();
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
  const configured = new Set(agentIds.map((id) => id.toLowerCase()));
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
    for (const row of page.executions || []) {
      const { workflowId, runId } = row.execution || {};
      if (configured.has(agentIdOfWorkflow(workflowId))) {
        executions.add(runId ? `${workflowId}/${runId}` : workflowId);
      }
    }
    nextPageToken = page.nextPageToken;
    if (nextPageToken) {
      if (seenPageTokens.has(nextPageToken) || seenPageTokens.size >= 50) {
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

async function visitClosedHistory(
  { temporalUrl, atenxionToken, workflowId, runId, namespace },
  visit,
  { closeOnly = false, signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS) } = {}
) {
  if (!runId) throw new Error("Temporal did not provide the run ID needed to link the subagent.");
  const query = new URLSearchParams({ "execution.runId": runId, maximumPageSize: "200" });
  if (closeOnly) query.set("historyEventFilterType", "HISTORY_EVENT_FILTER_TYPE_CLOSE_EVENT");
  const route = `/workflows/${encodeURIComponent(workflowId)}/history`;
  const seenPageTokens = new Set();
  let closed;
  while (true) {
    const response = await requestTemporal(temporalUrl, `${route}?${query}`, atenxionToken, signal, namespace);
    const page = await response.json();
    const events = page?.history?.events;
    if (!Array.isArray(events)) throw new Error("Temporal did not return workflow history.");
    for (const event of events) {
      visit(event);
      for (const attribute of CLOSED_RUN_ATTRIBUTES) {
        if (event[attribute]) {
          closed = event[attribute];
          break;
        }
      }
    }
    const next = page.nextPageToken;
    if (!next) break;
    if (seenPageTokens.has(next) || seenPageTokens.size >= 50) {
      throw new Error("Temporal returned incomplete workflow history.");
    }
    seenPageTokens.add(next);
    query.set("nextPageToken", next);
  }
  if (!closed) throw new Error("Temporal has yet to confirm the workflow's closing event.");
  return closed.newExecutionRunId;
}

function recordChildEvent(event, expectedAgentIds, children) {
  const initiated = event.startChildWorkflowExecutionInitiatedEventAttributes;
  if (initiated && expectedAgentIds.has(agentIdOfWorkflow(initiated.workflowId))) {
    children.set(String(event.eventId), { workflowId: initiated.workflowId, namespace: initiated.namespace });
    return;
  }

  const started = event.childWorkflowExecutionStartedEventAttributes;
  const outcome = Object.keys(CHILD_OUTCOMES).find((key) => event[key]);
  const attributes = started || (outcome && event[outcome]);
  const child = children.get(String(attributes?.initiatedEventId));
  if (!child) return;
  child.namespace = attributes.namespace || child.namespace;
  if (attributes.workflowExecution?.runId) child.runId = attributes.workflowExecution.runId;
  if (outcome) child.temporalStatus = STATUS_PREFIX + CHILD_OUTCOMES[outcome];
}

export async function listLinkedSubagents(connection, root, expectedAgentIds, firstRunId) {
  const linked = [];
  const visitedRuns = new Set();
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let runId = root.runId;
  do {
    if (visitedRuns.has(runId) || visitedRuns.size >= 50) {
      throw new Error("Temporal returned an incomplete workflow run chain.");
    }
    visitedRuns.add(runId);
    const children = new Map();
    let previousRunId;
    const nextRunId = await visitClosedHistory({ ...connection, ...root, runId }, (event) => {
      previousRunId ||= event.workflowExecutionStartedEventAttributes?.continuedExecutionRunId;
      recordChildEvent(event, expectedAgentIds, children);
    }, { signal });
    if (runId === root.runId && nextRunId) return { nextRunId };
    linked.push(...children.values());
    if (runId === firstRunId) break;
    if (!previousRunId && firstRunId) {
      throw new Error("Temporal could not link the main workflow to its original run.");
    }
    runId = previousRunId;
  } while (runId);
  return { linked };
}

export async function pollLinkedSubagent(connection, child) {
  if (isTerminalWorkflow(child.temporalStatus)) return child;
  const reference = { ...connection, ...child };
  const workflow = await pollWorkflow({ ...reference, followContinuation: false });
  if (isTerminalWorkflow(workflow.workflowStatus) || workflow.workflowStatus === STATUS_PREFIX + "CONTINUED_AS_NEW") {
    const nextRunId = await visitClosedHistory({ ...reference, runId: workflow.runId }, () => {}, { closeOnly: true });
    if (nextRunId) {
      return { ...child, runId: nextRunId, temporalStatus: STATUS_PREFIX + "CONTINUED_AS_NEW" };
    }
  }
  return { ...child, runId: workflow.runId, temporalStatus: workflow.workflowStatus };
}
