import fs from "fs";
import path from "path";
import express from "express";
import multer from "multer";
import { loadPanel } from "./panels.js";
import { DEFAULT_EMAIL, ownerScope } from "../middleware/auth.js";
import { FileModel } from "../models/File.js";
import { uploadsDir } from "../paths.js";
import { resolvePublicOrigin } from "../publicOrigin.js";
import {
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  MAX_FILES,
  createStoredName,
  isAllowedFile,
  publicFileUrl,
} from "../utils.js";

fs.mkdirSync(uploadsDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, _file, cb) => {
    const folder = req.user.email === DEFAULT_EMAIL ? "" : req.user.shortId;
    if (folder !== "" && !/^\d{6}$/.test(folder)) return cb(new Error("Invalid upload folder."));
    req.uploadFolder = folder;
    const dir = path.join(uploadsDir, folder);
    fs.mkdir(dir, { recursive: true }, error => cb(error, dir));
  },
  filename: async (req, file, cb) => {
    let timestamp = Date.now();
    try {
      while (true) {
        const name = createStoredName(file.originalname, timestamp++);
        try {
          const handle = await fs.promises.open(path.join(uploadsDir, req.uploadFolder, name), "wx");
          await handle.close();
          return cb(null, name);
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
        }
      }
    } catch (error) { cb(error); }
  },
});

const upload = multer({
  storage,
  defParamCharset: "utf8",
  limits: {
    fileSize: MAX_FILE_BYTES,
    files: MAX_FILES,
  },
  fileFilter: (_req, file, cb) => {
    if (!isAllowedFile(file.originalname, file.mimetype)) {
      cb(new Error("INVALID_TYPE"));
      return;
    }
    cb(null, true);
  },
});

function multerErrorMessage(error) {
  if (error?.message === "INVALID_TYPE") {
    return {
      status: 400,
      error: "Only PDF, DOCX, and XLSX files are supported.",
    };
  }
  if (error instanceof multer.MulterError) {
    if (error.code === "LIMIT_FILE_SIZE") {
      return { status: 400, error: "File exceeds the 50 MB limit." };
    }
    if (error.code === "LIMIT_FILE_COUNT") {
      return { status: 400, error: "Maximum 500 files." };
    }
  }
  return { status: 500, error: error.message || "Upload failed." };
}

export function filesRouter(getPort) {
  const router = express.Router();

  router.post("/upload", loadPanel({ forSubmission: true }), (req, res) => {
    upload.array("files", MAX_FILES)(req, res, async (error) => {
      if (error) {
        const mapped = multerErrorMessage(error);
        res.status(mapped.status).json({ error: mapped.error });
        return;
      }

      const incoming = req.files || [];
      if (!incoming.length) {
        res.status(400).json({ error: "No files received." });
        return;
      }

      const totalBytes = incoming.reduce((sum, file) => sum + file.size, 0);
      if (totalBytes > MAX_TOTAL_BYTES) {
        incoming.forEach((file) => fs.rmSync(file.path, { force: true }));
        res.status(400).json({ error: "The total upload exceeds the 1 GB limit." });
        return;
      }

      let records = [];
      try {
        const port = typeof getPort === "function" ? getPort() : getPort;
        const origin = resolvePublicOrigin(req, port);
        const relativeName = file => path.posix.join(req.uploadFolder, file.filename);
        records = incoming.map((file) => new FileModel({
            ownerId: req.user._id,
            panelId: req.panel._id,
            originalName: file.originalname,
            storedName: relativeName(file),
            mimeType: file.mimetype,
            size: file.size,
            publicUrl: publicFileUrl(origin, relativeName(file)),
          }));
        const docs = await FileModel.insertMany(records);

        res.json({
          files: docs.map((doc) => ({
            _id: doc._id.toString(),
            id: doc._id.toString(),
            originalName: doc.originalName,
            storedName: doc.storedName,
            mimeType: doc.mimeType,
            size: doc.size,
            publicUrl: doc.publicUrl,
          })),
        });
      } catch (saveError) {
        await Promise.allSettled([
          FileModel.deleteMany({ _id: { $in: records.map(file => file._id) } }),
          ...incoming.map(file => fs.promises.unlink(file.path)),
        ]);
        res.status(500).json({ error: saveError.message || "Upload failed." });
      }
    });
  });

  router.get("/files/:id/download", async (req, res) => {
    const doc = await FileModel.findOne({ _id: req.params.id, ...ownerScope(req.user) });
    if (!doc || doc.removedAt) {
      res.status(404).json({ error: "File not found." });
      return;
    }
    const filePath = path.join(uploadsDir, doc.storedName);
    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: "File missing on disk." });
      return;
    }
    res.download(filePath, doc.originalName);
  });

  return router;
}
