import http from "http";
import fs from "fs";
import cors from "cors";
import dotenv from "dotenv";
import express from "express";
import mongoose from "mongoose";
import { uploadsDir } from "./paths.js";
import { identify } from "./middleware/auth.js";
import { initializeWorkspace } from "./services/bootstrap.js";
import { panelsRouter } from "./routes/panels.js";
import { forwardErrors } from "./routes/asyncRouter.js";
import { authRouter } from "./routes/auth.js";
import { filesRouter } from "./routes/files.js";
import { configRouter } from "./routes/config.js";
import { jobsRouter } from "./routes/jobs.js";
import { attachLive } from "./services/live.js";
import { resumePendingJobs } from "./services/queue.js";
import { configuredPublicApiUrl } from "./publicOrigin.js";

dotenv.config();

const PORT = Number(process.env.API_PORT || 3020);
const MONGODB_URI =
  process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/convoy";
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);
app.use(cors({ origin: "*" }));
app.use(express.json({ limit: "2mb" }));

app.use(
  "/files",
  cors({ origin: "*" }),
  express.static(uploadsDir, {
    fallthrough: true,
    setHeaders(res) {
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    },
  })
);

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    mongo: mongoose.connection.readyState === 1,
    publicApiUrl: configuredPublicApiUrl(),
  });
});

app.use("/api", forwardErrors(authRouter()));
app.use("/api", identify);
for (const router of [panelsRouter(), filesRouter(() => PORT), configRouter(), jobsRouter()]) {
  app.use("/api", forwardErrors(router));
}

app.use((error, _req, res, _next) => {
  if (error) {
    res.status(error.name === "CastError" ? 400 : error.status || 500).json({ error: error.name === "CastError" ? "Invalid identifier." : error.message || "Server error." });
  }
});

async function start() {
  fs.mkdirSync(uploadsDir, { recursive: true });

  try {
    await mongoose.connect(MONGODB_URI);
    await initializeWorkspace();
    console.log("Workspace ready");
  } catch (error) {
    console.error("Workspace initialization failed:", error.message);
    console.error("Ensure MongoDB is running and MONGODB_URI is reachable.");
    process.exit(1);
  }

  const server = http.createServer(app);
  attachLive(server);
  server.listen(PORT, () => {
    console.log(`Atenxion Document Portal API listening on port ${PORT}`);
    resumePendingJobs().catch((error) => {
      console.error("Failed to resume jobs:", error);
    });
  });

  server.headersTimeout = 30 * 60 * 1000;
  server.requestTimeout = 30 * 60 * 1000;
  server.timeout = 30 * 60 * 1000;
}

start();
