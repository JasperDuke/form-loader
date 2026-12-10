import { WebSocketServer } from "ws";
import { JobModel } from "../models/Job.js";
import { sessionUser } from "../middleware/auth.js";

export const JOB_POPULATE_PATHS = [
  { path: "files" },
  { path: "servers.items.file" },
  { path: "batches.files" },
];
let wss;

export function attachLive(server) {
  wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", async (socket, request) => {
    try {
      const [protocol, token] = String(request.headers["sec-websocket-protocol"] || "")
        .split(",")
        .map((value) => value.trim());
      if (protocol !== "atenxion-portal-live" && protocol !== "ram-live") {
        return socket.close(4401, "Unauthorized");
      }
      const user = await sessionUser(token);
      if (!user) return socket.close(4401, "Unauthorized");
      socket.sessionToken = token;
      socket.ownerId = String(user._id);
      socket.isAdmin = user.role === "admin";
      if (socket.readyState === 1) socket.send(JSON.stringify({ type: "hello" }));
    } catch {
      socket.close(1011);
    }
  });
  const timer = setInterval(() => {
    for (const socket of wss.clients) if (socket.readyState === 1) socket.ping();
  }, 25000);
  wss.on("close", () => clearInterval(timer));
}

async function broadcast(ownerId, event) {
  if (!wss) return;
  await Promise.all(
    Array.from(wss.clients, async (socket) => {
      if (!socket.sessionToken || (!socket.isAdmin && socket.ownerId !== String(ownerId))) return;
      const user = await sessionUser(socket.sessionToken);
      if (!user) return socket.close(4401, "Session ended");
      if (user.role !== "admin" && String(user._id) !== String(ownerId)) return;
      if (socket.readyState === 1) socket.send(JSON.stringify(event));
    })
  );
}

export async function emitJob(jobId) {
  if (!wss?.clients.size) return;
  const job = await JobModel.findById(jobId)
    .select("-atenxionToken -servers.atenxionToken")
    .populate(JOB_POPULATE_PATHS);
  if (job) await broadcast(job.ownerId, { type: "job", job });
}

export function emitJobDeleted(jobId, ownerId) {
  return broadcast(ownerId, { type: "job-deleted", id: String(jobId) });
}
