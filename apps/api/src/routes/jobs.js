import express from "express";
import { loadPanel } from "./panels.js";
import { FileModel } from "../models/File.js";
import { JobModel } from "../models/Job.js";
import { enqueueJob, withJobLock } from "../services/queue.js";
import { removeStoredFiles } from "../services/storage.js";
import { emitJob, emitJobDeleted, JOB_POPULATE_PATHS } from "../services/live.js";
import {
  createDocId,
  createEventId,
  MAX_FILES,
} from "../utils.js";

function canManageJob(user, job) {
  return user.role === "admin" || Boolean(job.ownerId && String(job.ownerId) === String(user._id));
}

export function jobsRouter() {
  const router = express.Router();

  router.post("/analyze", loadPanel({ forSubmission: true }), async (req, res) => {
    try {
      const { fileIds } = req.body || {};
      const {
        servers: destinations,
        maxConcurrent,
        includeDocId,
        additionalPayload,
        pollWaitSeconds,
      } = req.dispatchSettings;
      const ids = Array.isArray(fileIds)
        ? fileIds.map(String).filter((id) => id && id !== "undefined")
        : [];
      if (!ids.length) {
        res.status(400).json({ error: "No files to send." });
        return;
      }
      if (ids.length > MAX_FILES) {
        res.status(400).json({ error: "Maximum 500 files." });
        return;
      }
      const files = await FileModel.find({ _id: { $in: ids }, ownerId: req.user._id, panelId: req.panel._id, removedAt: null });
      if (files.length !== ids.length) {
        res.status(400).json({ error: "One or more files were not found." });
        return;
      }

      const ordered = ids.map((id) =>
        files.find((file) => file._id.toString() === id)
      );

      const docIds = includeDocId
        ? ordered.map(() => createDocId())
        : ordered.map(() => undefined);

      const servers = destinations.map((destination) => ({
        atenxionUrl: destination.atenxionUrl,
        temporalUrl: destination.temporalUrl,
        atenxionToken: destination.atenxionToken,
        agentIds: destination.agentIds,
        status: "queued",
        items: ordered.map((file, index) => ({
          index: index + 1,
          eventId: createEventId(),
          file: file._id,
          status: "pending",
          docId: docIds[index],
        })),
      }));

      const job = await JobModel.create({
        ownerId: req.user._id, ownerEmail: req.user.email,
        panelId: req.panel._id, panelName: req.panel.name,
        eventId: createEventId(),
        atenxionUrl: destinations[0].atenxionUrl,
        temporalUrl: destinations[0].temporalUrl,
        atenxionToken: destinations[0].atenxionToken,
        maxConcurrent,
        batchSize: maxConcurrent,
        includeDocId,
        additionalPayload,
        pollWaitSeconds,
        waitTime: 0,
        status: "queued",
        dispatchFiles: ordered.map((file) => file._id),
        files: ordered.map((file) => file._id),
        servers,
        batches: [],
      });

      enqueueJob(job._id);

      const created = await JobModel.findById(job._id)
        .select("-atenxionToken -servers.atenxionToken")
        .populate(JOB_POPULATE_PATHS);

      emitJob(job._id).catch(() => {});
      res.status(201).json({ job: created });
    } catch (error) {
      if (error.code === 11000 && error.keyPattern?.dispatchFiles) {
        const job = await JobModel.findOne({ ownerId: req.user._id, panelId: req.panel._id, files: req.body.fileIds }).populate(JOB_POPULATE_PATHS);
        if (job) return res.json({ job });
        return res.status(409).json({ error: "One or more files are already part of another submission." });
      }
      if (error?.name === "CastError") {
        res.status(400).json({ error: "One or more files were not found." });
        return;
      }
      res.status(500).json({ error: error.message || "Failed to start dispatch." });
    }
  });

  router.get("/jobs", async (req, res) => {
    const filter = {};
    if (req.query.panel) filter.panelId = String(req.query.panel);
    const search = String(req.query.q || "").trim().slice(0, 160);
    if (search) {
      const text = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      const fileFilter = filter.panelId
        ? { panelId: filter.panelId, originalName: text }
        : { originalName: text };
      const files = await FileModel.distinct("_id", fileFilter);
      filter.$or = [
        { eventId: text },
        { "servers.items.eventId": text },
        { "servers.items.workflowId": text },
        { "servers.items.docId": text },
        { ownerEmail: text },
        { panelName: text },
        { files: { $in: files } },
      ];
    }
    const size = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 200));
    const requestedPage = Math.max(1, parseInt(req.query.page, 10) || 1);
    const [total, all, active] = await Promise.all([
      JobModel.countDocuments(filter),
      JobModel.countDocuments({}),
      JobModel.countDocuments({ status: { $in: ["queued", "sending", "waiting"] } }),
    ]);
    const page = Math.min(requestedPage, Math.max(1, Math.ceil(total / size)));
    const jobs = await JobModel.find(filter)
      .select("-atenxionToken -servers.atenxionToken -servers.items.responseBody -batches.responseBody")
      .populate(JOB_POPULATE_PATHS)
      .sort({ createdAt: -1, _id: -1 }).skip((page - 1) * size).limit(size);
    res.json({ jobs, page, pages: Math.max(1, Math.ceil(total / size)), total, all, active });
  });

  router.get("/jobs/:id", async (req, res) => {
    const job = await JobModel.findById(req.params.id)
      .select("-atenxionToken -servers.atenxionToken")
      .populate(JOB_POPULATE_PATHS);
    if (!job) {
      res.status(404).json({ error: "Job not found." });
      return;
    }
    res.json({ job });
  });

  router.post("/jobs/:id/delete-files", async (req, res) => {
    try {
      const job = await JobModel.findById(req.params.id).select("status files filesDeleted ownerId");
      if (!job) {
        res.status(404).json({ error: "Job not found." });
        return;
      }
      if (!canManageJob(req.user, job)) {
        res.status(403).json({ error: "You can only manage your own submissions." });
        return;
      }

      if (["queued", "sending", "waiting"].includes(job.status)) {
        res.status(409).json({
          error: "Finish or cancel the dispatch before deleting uploaded files.",
        });
        return;
      }

      if (!job.filesDeleted) {
        await removeStoredFiles(job.files);
        job.filesDeleted = true;
        await job.save();
        emitJob(job._id).catch(() => {});
      }

      const populated = await JobModel.findById(job._id)
        .select("-atenxionToken -servers.atenxionToken")
        .populate(JOB_POPULATE_PATHS);
      res.json({ job: populated });
    } catch (error) {
      res.status(500).json({ error: error.message || "Could not delete files." });
    }
  });

  router.delete("/jobs/:id", async (req, res) => {
    const job = await JobModel.findById(req.params.id).select("status files ownerId");
    if (!job) {
      res.status(404).json({ error: "Job not found." });
      return;
    }
    if (!canManageJob(req.user, job)) {
      res.status(403).json({ error: "You can only manage your own submissions." });
      return;
    }

    if (["queued", "sending", "waiting"].includes(job.status)) {
      res.status(409).json({
        error: "Cancel the active dispatch before deleting its history.",
      });
      return;
    }

    await removeStoredFiles(job.files);
    await FileModel.deleteMany({ _id: { $in: job.files } });
    await JobModel.deleteOne({ _id: job._id });
    await emitJobDeleted(job._id);
    res.status(204).send();
  });

  router.post("/jobs/:id/cancel", async (req, res) => {
    try {
      const outcome = await withJobLock(req.params.id, async () => {
        const job = await JobModel.findById(req.params.id).select(
          "-atenxionToken -servers.atenxionToken"
        );
        if (!job) return { status: 404, error: "Job not found." };
        if (!canManageJob(req.user, job)) {
          return { status: 403, error: "You can only manage your own submissions." };
        }

        if (["completed", "cancelled", "failed", "partial"].includes(job.status)) {
          return {
            job: await JobModel.findById(job._id)
              .select("-atenxionToken -servers.atenxionToken")
              .populate(JOB_POPULATE_PATHS),
          };
        }

        job.cancelledAt = new Date();
        job.status = "cancelled";
        (job.servers || []).forEach((server) => {
          server.items.forEach((item) => {
            if (item.status === "pending") item.status = "cancelled";
          });
        });
        (job.batches || []).forEach((batch) => {
          if (batch.status === "pending") batch.status = "cancelled";
        });
        await job.save();

        return {
          job: await JobModel.findById(job._id)
            .select("-atenxionToken -servers.atenxionToken")
            .populate(JOB_POPULATE_PATHS),
        };
      });

      if (!outcome.job) {
        res.status(outcome.status).json({ error: outcome.error });
        return;
      }

      emitJob(outcome.job._id).catch(() => {});
      res.json({ job: outcome.job });
    } catch (error) {
      res.status(500).json({ error: error.message || "Cancel failed." });
    }
  });

  return router;
}
