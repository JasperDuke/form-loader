import { extractWorkflowIds, normalizeUrl } from "../utils.js";

export const reservedPayloadKeys = new Set([
  "event_id",
  "attachments",
  "file_urls",
  "Doc_ID",
  "jobDescription", // Block the retired field in saved extra payloads.
  "__proto__",
  "constructor",
  "prototype",
]);

function applyAdditionalPayload(payload, pairs) {
  for (const pair of pairs || []) {
    if (!reservedPayloadKeys.has(pair.key) && pair.key) payload[pair.key] = pair.value;
  }
}

export async function triggerAgent({
  atenxionUrl,
  atenxionToken,
  eventId,
  attachments,
  docId,
  additionalPayload,
}) {
  const url = `${normalizeUrl(atenxionUrl)}/api/trigger/agent-trigger`;
  const payload = {
    event_id: eventId,
    attachments,
    file_urls: attachments,
  };
  if (docId) {
    payload.Doc_ID = docId;
  }
  applyAdditionalPayload(payload, additionalPayload);

  const response = await fetch(url, {
    method: "POST",
    signal: AbortSignal.timeout(30000),
    headers: {
      Authorization: atenxionToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  const text = await response.text();
  let body = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }

  const { workflowId, runId } = extractWorkflowIds(body);

  return {
    ok: response.ok && body?.success !== false,
    status: response.status,
    body,
    workflowId,
    runId,
  };
}
