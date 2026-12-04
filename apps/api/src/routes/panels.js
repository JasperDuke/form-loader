import express from "express";
import { randomUUID } from "node:crypto";
import { ConfigModel } from "../models/Config.js";
import { adminOnly } from "../middleware/auth.js";
import { panelDispatchSettings } from "../services/config.js";

export function panelSummary(panel) {
  let destinationCount = 0;
  try {
    destinationCount = panelDispatchSettings(panel).servers.length;
  } catch {
    // A panel can be created before its destination settings are ready.
  }
  return {
    id: panel._id,
    name: panel.name || "Default",
    description: panel.description || "",
    destinationCount,
  };
}

export function loadPanel({ forSubmission = false } = {}) {
  return async (req, res, next) => {
    const defaultId = forSubmission ? undefined : "primary";
    const id = req.params.panelId ?? req.query.panelId ?? req.body?.panelId ?? defaultId;
    if (typeof id !== "string" || !id.trim()) {
      return res.status(400).json({ error: "Select a valid panel." });
    }
    req.panel = await ConfigModel.findById(id).lean();
    if (!req.panel) return res.status(404).json({ error: "Panel not found." });

    if (forSubmission) {
      try {
        req.dispatchSettings = panelDispatchSettings(req.panel);
      } catch (error) {
        return res.status(400).json({
          error: `Configure this panel before submitting. ${error.message}`,
        });
      }
    }
    next();
  };
}

export function panelsRouter() {
  const router = express.Router();
  router.get("/panels", async (_req, res) => {
    const panels = await ConfigModel.find().sort({ createdAt: 1 });
    res.json({ panels: panels.map(panelSummary) });
  });
  const save = async (req, res) => {
    const name = String(req.body?.name || "").trim();
    const description = String(req.body?.description || "").trim();
    if (!name || name.length > 80 || description.length > 320)
      return res
        .status(400)
        .json({ error: "Enter a panel name up to 80 characters and a description up to 320." });
    const panel = req.params.panelId
      ? await ConfigModel.findByIdAndUpdate(
          req.params.panelId,
          { name, description },
          { new: true }
        )
      : await ConfigModel.create({ _id: randomUUID(), name, description });
    if (!panel) return res.status(404).json({ error: "Panel not found." });
    res.status(req.params.panelId ? 200 : 201).json({ panel: panelSummary(panel) });
  };
  router.post("/panels", adminOnly, save);
  router.patch("/panels/:panelId", adminOnly, save);
  return router;
}
