import { DEFAULT_POLL_WAIT_SECONDS, MAX_FILES, normalizeUrl } from "../utils.js";
import { reservedPayloadKeys } from "./atenxion.js";

export const MIN_POLL_WAIT_SECONDS = 1;
export const MAX_POLL_WAIT_SECONDS = 3600;

export function normalizePollWaitSeconds(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds)) return DEFAULT_POLL_WAIT_SECONDS;
  const rounded = Math.round(seconds);
  if (rounded < MIN_POLL_WAIT_SECONDS) return MIN_POLL_WAIT_SECONDS;
  if (rounded > MAX_POLL_WAIT_SECONDS) return MAX_POLL_WAIT_SECONDS;
  return rounded;
}

const EMPTY_SERVER = {
  atenxionUrl: "",
  temporalUrl: "",
  atenxionToken: "",
  agentIds: [],
};

export function normalizeAgentIds(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of input) {
    const id = String(raw || "")
      .trim()
      .toLowerCase();
    if (!id || seen.has(id)) continue;
    if (!/^[a-f0-9]{24}$/.test(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function normalizeServers(config) {
  if (Array.isArray(config?.servers) && config.servers.length) {
    return config.servers.map((server) => ({
      _id: server._id,
      atenxionUrl: server.atenxionUrl || "",
      temporalUrl: server.temporalUrl || "",
      atenxionToken: server.atenxionToken || "",
      agentIds: normalizeAgentIds(server.agentIds),
    }));
  }
  if (config?.atenxionUrl || config?.temporalUrl || config?.atenxionToken) {
    return [
      {
        atenxionUrl: config.atenxionUrl || "",
        temporalUrl: config.temporalUrl || "",
        atenxionToken: config.atenxionToken || "",
        agentIds: [],
      },
    ];
  }
  return [{ ...EMPTY_SERVER }];
}

export function normalizeAdditionalPayload(input) {
  if (!Array.isArray(input)) return [];
  return input
    .filter(
      (row) => String(row?.key || "").trim() && !reservedPayloadKeys.has(String(row.key).trim())
    )
    .map((row) => ({
      key: String(row?.key ?? "").trim(),
      value: String(row?.value ?? ""),
    }));
}

function validateHttpUrl(value, label) {
  const url = normalizeUrl(value);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${label} must be a valid HTTP or HTTPS URL.`);
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error(`${label} must start with http or https.`);
  }
  return url;
}

export function validateDestination(server, index) {
  const label = `Destination ${index + 1}`;
  const atenxionToken = String(server?.atenxionToken || "").trim();
  if (!server?.atenxionUrl || !server.temporalUrl || !atenxionToken) {
    throw new Error(`${label} needs a backend URL, Temporal URL, and token.`);
  }
  return {
    atenxionUrl: validateHttpUrl(server.atenxionUrl, `${label} backend URL`),
    temporalUrl: validateHttpUrl(server.temporalUrl, `${label} Temporal URL`),
    atenxionToken,
    agentIds: normalizeAgentIds(server.agentIds),
  };
}

export function panelDispatchSettings(panel) {
  const servers = normalizeServers(panel).map(validateDestination);
  const maxConcurrent = Number(panel.maxConcurrent ?? panel.batchSize);
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > MAX_FILES) {
    throw new Error(`Max concurrent APIs must be between 1 and ${MAX_FILES}.`);
  }
  return {
    servers,
    maxConcurrent,
    includeDocId: Boolean(panel.includeDocId),
    additionalPayload: normalizeAdditionalPayload(panel.additionalPayload),
    pollWaitSeconds: normalizePollWaitSeconds(panel.pollWaitSeconds ?? DEFAULT_POLL_WAIT_SECONDS),
  };
}
