import express from "express";
import { adminOnly } from "../middleware/auth.js";
import { loadPanel } from "./panels.js";
import { reservedPayloadKeys } from "../services/atenxion.js";
import { ConfigModel } from "../models/Config.js";
import { DEFAULT_POLL_WAIT_SECONDS } from "../utils.js";

import {
  MAX_POLL_WAIT_SECONDS,
  MIN_POLL_WAIT_SECONDS,
  normalizeAdditionalPayload,
  normalizeAgentIds,
  normalizePollWaitSeconds,
  normalizeServers,
  validateDestination,
} from "../services/config.js";

function publicConfig(config) {
  return {
    servers: normalizeServers(config).map((server) => ({
      atenxionUrl: server.atenxionUrl,
      temporalUrl: server.temporalUrl,
      atenxionToken: server.atenxionToken,
      agentIds: normalizeAgentIds(server.agentIds),
    })),
    maxConcurrent: Number(config?.maxConcurrent || config?.batchSize || 4),
    includeDocId: Boolean(config?.includeDocId),
    additionalPayload: normalizeAdditionalPayload(config?.additionalPayload),
    pollWaitSeconds: normalizePollWaitSeconds(config?.pollWaitSeconds ?? DEFAULT_POLL_WAIT_SECONDS),
  };
}

function validatePayload(req, res, next) {
  const pairs = req.body?.additionalPayload;
  if (
    pairs !== undefined &&
    (!Array.isArray(pairs) ||
      pairs.some((row) => reservedPayloadKeys.has(String(row?.key || "").trim())))
  ) {
    return res
      .status(400)
      .json({ error: "Extra fields must use custom keys. System trigger fields are reserved." });
  }
  next();
}

export function configRouter() {
  const router = express.Router();

  router.get("/config", adminOnly, loadPanel(), async (req, res) => {
    const config = req.panel;
    res.json({ config: publicConfig(config) });
  });

  router.put("/config", adminOnly, loadPanel(), validatePayload, async (req, res) => {
    const body = req.body || {};
    const maxConcurrent = Number(body.maxConcurrent ?? body.batchSize);
    const includeDocId = Boolean(body.includeDocId);
    const incoming = Array.isArray(body.servers) ? body.servers : [];

    if (!incoming.length) {
      res.status(400).json({ error: "Add at least one Atenxion destination." });
      return;
    }

    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 500) {
      res.status(400).json({ error: "Max concurrent APIs must be between 1 and 500." });
      return;
    }

    if (body.pollWaitSeconds !== undefined) {
      const raw = Number(body.pollWaitSeconds);
      if (!Number.isInteger(raw) || raw < MIN_POLL_WAIT_SECONDS || raw > MAX_POLL_WAIT_SECONDS) {
        res.status(400).json({
          error: `Temporal poll wait must be between ${MIN_POLL_WAIT_SECONDS} and ${MAX_POLL_WAIT_SECONDS} seconds.`,
        });
        return;
      }
    }

    const existing = req.panel;
    const pollWaitSeconds = normalizePollWaitSeconds(
      body.pollWaitSeconds ?? existing?.pollWaitSeconds
    );

    let servers;
    try {
      servers = incoming.map(validateDestination);
    } catch (error) {
      res.status(400).json({ error: error.message || "Configuration is invalid." });
      return;
    }

    const config = await ConfigModel.findByIdAndUpdate(
      req.panel._id,
      {
        servers,
        atenxionUrl: servers[0].atenxionUrl,
        temporalUrl: servers[0].temporalUrl,
        atenxionToken: servers[0].atenxionToken,
        maxConcurrent,
        includeDocId,
        ...(body.additionalPayload !== undefined && {
          additionalPayload: normalizeAdditionalPayload(body.additionalPayload),
        }),
        pollWaitSeconds,
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();

    res.json({ config: publicConfig(config) });
  });

  router.put(
    "/config/additional-payload",
    adminOnly,
    loadPanel(),
    validatePayload,
    async (req, res) => {
      const additionalPayload = normalizeAdditionalPayload(req.body?.additionalPayload);

      const config = await ConfigModel.findByIdAndUpdate(
        req.panel._id,
        { $set: { additionalPayload } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      ).lean();

      res.json({ config: publicConfig(config) });
    }
  );

  return router;
}
