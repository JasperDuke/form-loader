import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import mongoose from "mongoose";
import { WebSocket } from "ws";
import { hashPassword } from "../src/middleware/auth.js";
import { countRunningAgentWorkflows } from "../src/services/temporal.js";

const apiDir = fileURLToPath(new URL("../", import.meta.url));
const webDir = fileURLToPath(new URL("../../web/", import.meta.url));
const email = "system@atenxion.ai";

test("Temporal counts exact agent names and legacy IDs once per execution", async (t) => {
  const workflowIds = [
    "chat-temporal-agent-RAM Financial for Scanned Documents-0edbb78029b3472b8799b9d22d356f22",
    "chat-temporal-agent-RAM Master Chain-efefb0fe25214ae5a8ba14eafdf4c543",
    "chat-temporal-agent-BDO with LLM Extraction_Prod-802b299f1c4a4cfc9da61bd8b8faced2",
    "chat-temporal-agent-0123456789abcdef01234567-event_legacy",
    "chat-temporal-agent-RAM Master Chain-Extra-efefb0fe25214ae5a8ba14eafdf4c543",
    "chat-temporal-agent-ram master chain-efefb0fe25214ae5a8ba14eafdf4c543",
  ];
  const rows = workflowIds.map((workflowId, i) => ({
    execution: { workflowId, runId: String(i) }, status: "WORKFLOW_EXECUTION_STATUS_RUNNING",
  }));
  t.mock.method(globalThis, "fetch", async () => Response.json({ executions: [...rows, rows[0]] }));
  const count = (agentIds) => countRunningAgentWorkflows({ temporalUrl: "http://temporal.test", agentIds });
  assert.equal(await count(["RAM Financial for Scanned Documents", "RAM Master Chain",
    "BDO with LLM Extraction_Prod", "0123456789ABCDEF01234567"]), 4);
  assert.equal(await count(["RAM Master Chain-Extra"]), 1);
  assert.equal(await count(["RAM Master", "BDO with LLM Extraction_prod"]), 0);
});

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
async function freePort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function eventually(check, timeout = 20000) {
  const start = Date.now();
  let lastError;
  while (Date.now() - start < timeout) {
    try {
      if (await check()) return;
    } catch (err) {
      lastError = err;
    }
    await delay(100);
  }
  throw lastError || new Error("Timed out waiting for test service.");
}
function processFixture(exe, args, options) {
  const child = spawn(exe, args, {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
  let log = "";
  const collect = (chunk) => {
    log = (log + chunk.toString()).slice(-3500);
  };
  child.stderr.on("data", collect);
  child.stdout.on("data", collect);
  const stopped = new Promise((resolve) => {
    child.once("exit", resolve);
    child.once("error", (err) => {
      collect(err.message);
      resolve();
    });
  });
  return {
    logs: () => log,
    check() {
      if (child.exitCode !== null || !child.pid)
        throw new Error("Test service failed to start. " + log);
    },
    async stop() {
      if (child.exitCode === null) child.kill();
      await stopped;
    },
  };
}
// Local SMTP sink. Test credentials never leave loopback.
function mailSink(messages, envelope) {
  return net.createServer((socket) => {
    socket.setEncoding("utf8");
    socket.write("220 localhost SMTP\r\n");
    let buffer = "",
      body = "",
      data = false;
    socket.on("data", (chunk) => {
      buffer += chunk;
      while (buffer.includes("\r\n")) {
        const end = buffer.indexOf("\r\n");
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data && line !== ".") {
          body += line + "\n";
          continue;
        }
        if (data) {
          data = false;
          if (envelope.reject) {
            body = "";
            socket.write("550 Delivery refused\r\n");
            continue;
          }
          messages.push(body);
          body = "";
        }
        if (/^DATA$/i.test(line)) {
          data = true;
          socket.write("354 Send message\r\n");
        } else if (/^QUIT$/i.test(line)) socket.end("221 Bye\r\n");
        else socket.write("250 OK\r\n");
      }
    });
  });
}

test("workspace migration, invitations, routing and isolation", { timeout: 180000 }, async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "ram-workspace-test-"));
  const dbPath = path.join(temp, "mongo");
  const uploads = path.join(temp, "uploads");
  await Promise.all([fs.mkdir(dbPath), fs.mkdir(uploads)]);
  const mongoPort = await freePort();
  const uri = "mongodb://127.0.0.1:" + mongoPort + "/test";
  const mongo = processFixture(process.env.TEST_MONGOD_BIN || "mongod", [
    "--dbpath",
    dbPath,
    "--bind_ip",
    "127.0.0.1",
    "--port",
    String(mongoPort),
    "--logpath",
    path.join(temp, "mongo.log"),
  ]);
  let api, web, browser;
  const sockets = [];
  const messages = [],
    triggers = [];
  const blockedTemporalDestinations = new Set();
  let failNextCountPage = false;
  const firstAgentId = "0123456789abcdef01234567";
  const secondAgentId = "abcdef0123456789abcdef01";
  const otherAgentId = "fedcba9876543210fedcba98";
  const separatePanelAgent = "a".repeat(24);
  const intakeSubagent = "chat-temporal-agent-BDO with LLM Extraction_Prod-802b299f1c4a4cfc9da61bd8b8faced2";
  const workflows = new Map();
  const workflowReads = new Map();
  const envelope = { reject: false };
  const smtp = mailSink(messages, envelope);
  const remote = http.createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.includes("/namespaces/default")) {
      if (blockedTemporalDestinations.has(url.pathname.split("/")[1])) {
        res.statusCode = 401;
        return res.end('{"message":"Unauthorized"}');
      }
      if (url.pathname.endsWith("/namespaces/default")) return res.end('{"namespaceInfo":{}}');
      if (url.pathname.endsWith("/workflows")) {
        assert.equal(url.searchParams.get("query"), 'ExecutionStatus="Running"');
        const destination = url.pathname.split("/")[1];
        const executions = Array.from(workflows)
          .filter(([, workflow]) => workflow.destination === destination && workflow.state === "RUNNING")
          .map(([workflowId, workflow]) => ({ execution: { workflowId, runId: workflow.runId } }));
        if (["gated", "counted"].includes(destination) && executions.length > 1) {
          const next = url.searchParams.has("nextPageToken");
          if (next && failNextCountPage) {
            res.statusCode = 503;
            return res.end(JSON.stringify({ message: "Visibility unavailable" }));
          }
          return res.end(JSON.stringify(next
            ? { executions: executions.slice(1) }
            : { executions: executions.slice(0, 1), nextPageToken: "page-two" }));
        }
        return res.end(JSON.stringify({ executions }));
      }
      if (url.pathname.endsWith("/history")) {
        res.statusCode = 403;
        return res.end('{"message":"History unavailable"}');
      }
      const workflowId = decodeURIComponent(url.pathname.split("/").at(-1));
      const workflow = workflows.get(workflowId);
      if (!workflow || url.searchParams.get("execution.runId") !== workflow.runId) {
        res.statusCode = 404;
        return res.end('{"message":"Wrong workflow or run ID"}');
      }
      workflowReads.set(workflowId, (workflowReads.get(workflowId) || 0) + 1);
      return res.end(JSON.stringify({
        workflowExecutionInfo: {
          execution: { workflowId, runId: workflow.runId },
          status: "WORKFLOW_EXECUTION_STATUS_" + workflow.state,
        },
      }));
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw);
    const agentId = req.headers.authorization === "test-separate-agent" ? separatePanelAgent : firstAgentId;
    const destination = url.pathname.split("/")[1];
    const workflowAgent = destination === "intake" ? "RAM Financial for Scanned Documents" : agentId;
    const workflowId = "chat-temporal-agent-" + workflowAgent + "-" + payload.event_id;
    const runId = "run-" + payload.event_id;
    const state = ["rolling", "counted"].includes(destination) ? "RUNNING" : "COMPLETED";
    const workflow = { state, runId, destination };
    workflows.set(workflowId, workflow);
    if (destination === "intake") {
      workflows.set(intakeSubagent, { destination, runId: "intake-child", state: "RUNNING" });
    }
    triggers.push({ url: req.url, method: req.method, authorization: req.headers.authorization, payload, workflowId });
    res.end(JSON.stringify({ workflowId, runId }));
  });
  t.after(async () => {
    sockets.forEach((s) => s.terminate());
    await browser?.close();
    await web?.stop();
    await api?.stop();
    await mongoose.disconnect();
    await mongo.stop();
    smtp.close();
    remote.closeAllConnections();
    remote.close();
    if (
      path.dirname(temp) === os.tmpdir() &&
      path.basename(temp).startsWith("ram-workspace-test-")
    ) {
      await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
  const smtpPort = await listen(smtp),
    remotePort = await listen(remote),
    apiPort = await freePort();
  await eventually(async () => {
    mongo.check();
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 350 });
    return true;
  });
  const db = mongoose.connection.db;
  const password = "Legacy-test-password";
  await db.collection("users").insertOne({
    email, passwordHash: await hashPassword(password), mustChangePassword: true,
  });
  await db
    .collection("configs")
    .insertOne({ _id: "primary", additionalPayload: [{ key: "department", value: "legacy" }] });
  const legacyFile = await db
    .collection("files")
    .insertOne({
      originalName: "Legacy.pdf",
      storedName: "Legacy-1000.pdf",
      publicUrl: "http://127.0.0.1:" + apiPort + "/files/Legacy-1000.pdf",
      size: 6,
    });
  await fs.writeFile(path.join(uploads, "Legacy-1000.pdf"), "legacy");
  await db
    .collection("jobs")
    .insertOne({
      eventId: "old-event",
      jobDescription: "Old job description",
      status: "completed",
      files: [legacyFile.insertedId],
      createdAt: new Date(),
    });
  const base = "http://127.0.0.1:" + apiPort;
  const startApi = (database = uri, bootstrapPassword = "Bootstrap-test-password") =>
    processFixture(process.execPath, ["src/index.js"], {
      cwd: apiDir,
      env: {
        ...process.env,
        MONGODB_URI: database,
        BOOTSTRAP_ADMIN_PASSWORD: bootstrapPassword,
        UPLOADS_DIR: uploads,
        PUBLIC_API_URL: base,
        API_PORT: String(apiPort),
        SMTP_HOST: "127.0.0.1",
        SMTP_PORT: String(smtpPort),
        SMTP_USER: "",
        SMTP_PASSWORD: "",
        SMTP_SECURE: "false",
        SMTP_FROM: "portal@example.test",
        PORTAL_URL: "http://localhost/login",
      },
    });
  async function apiReady() {
    await eventually(async () => {
      api.check();
      return (await fetch(base + "/api/health")).ok;
    });
  }
  api = startApi();
  await apiReady();
  async function call(route, token, method = "GET", body, status = 200) {
    const form = body instanceof FormData;
    const response = await fetch(base + "/api" + route, {
      method,
      headers: {
        ...(token && { Authorization: token }),
        ...(!form && { "Content-Type": "application/json" }),
      },
      body: form ? body : JSON.stringify(body),
    });
    const value = response.status === 204 ? {} : await response.json();
    assert.equal(response.status, status, method + " " + route + " " + (value.error || ""));
    return value;
  }
  const login = (email, password) => call("/auth/login", "", "POST", { email, password });
  await api.stop();
  api = startApi(uri + "_fresh", "");
  await apiReady();
  const fresh = await login(email, "admin");
  assert.equal(fresh.user.role, "admin");
  assert.equal((await call("/panels", fresh.token)).panels[0].name, "Default");
  await api.stop();
  api = startApi();
  await apiReady();
  const signedIn = await login(email, password);
  assert.equal(signedIn.user.role, "admin");
  await call("/users", signedIn.token);
  const changed = await call("/auth/password", signedIn.token, "POST", {
    currentPassword: password,
    password: "New-admin-test-password",
  });
  await call("/auth/me", signedIn.token, "GET", undefined, 401);
  await api.stop();
  api = startApi();
  await apiReady();
  const admin = (await login(email, "New-admin-test-password")).token;
  assert.ok(changed.token);
  assert.equal((await call("/config", admin)).config.additionalPayload[0].value, "legacy");
  const [legacy] = (await call("/jobs", admin)).jobs;
  assert.equal(legacy.panelName, "Default");
  assert.equal(legacy.ownerEmail, email);
  assert.equal(Object.hasOwn(legacy, "jobDescription"), false);
  assert.equal(await (await fetch(legacy.files[0].publicUrl)).text(), "legacy");
  const panel = (
    await call("/panels", admin, "POST", { name: "Contracts", description: "Contract review" }, 201)
  ).panel;
  for (const route of ["/upload", "/analyze"]) {
    const draft = await call(route + "?panelId=" + panel.id, admin, "POST", {}, 400);
    assert.match(draft.error, /Configure this panel/);
    const missing = await call(route, admin, "POST", {}, 400);
    assert.match(missing.error, /Select a valid panel/);
    await call(route + "?panelId=missing-panel", admin, "POST", {}, 404);
  }
  const remoteUrl = "http://127.0.0.1:" + remotePort;
  const destination = (name) => ({
    atenxionUrl: remoteUrl + "/" + name,
    temporalUrl: remoteUrl + "/" + name,
    atenxionToken: "test-destination",
    agentIds: [firstAgentId],
  });
  const config = (names) => ({
    servers: names.map(destination),
    maxConcurrent: 2,
    pollWaitSeconds: 1,
    includeDocId: true,
  });
  await call("/config", admin, "PUT", config(["invoice-a", "invoice-b"]));
  await call("/config?panelId=" + panel.id, admin, "PUT", config(["contracts"]));
  await db.collection("configs").updateOne(
    { _id: panel.id },
    { $push: { servers: { ...destination("incomplete"), temporalUrl: "" } } }
  );
  const incomplete = await call("/analyze", admin, "POST", { panelId: panel.id }, 400);
  assert.match(incomplete.error, /Destination 2 needs/);
  const listed = (await call("/panels", admin)).panels.find((item) => item.id === panel.id);
  assert.equal(listed.destinationCount, 0);
  await call("/config?panelId=" + panel.id, admin, "PUT", config(["contracts"]));
  await call(
    "/config/additional-payload",
    admin,
    "PUT",
    { additionalPayload: [{ key: "event_id", value: "invalid" }] },
    400
  );
  async function invite(address, resend) {
    await call("/users", admin, "POST", { email: address });
    const initialPassword = messages.at(-1).match(/Temporary password: ([\w-]+)/)[1];
    let temporary = initialPassword;
    if (resend) {
      const user = (await call("/users", admin)).users.find((u) => u.email === address);
      await call("/users/" + user.id + "/resend", admin, "POST");
      temporary = messages.at(-1).match(/Temporary password: ([\w-]+)/)[1];
      assert.notEqual(temporary, initialPassword);
      await call("/auth/login", "", "POST", { email: address, password: initialPassword }, 401);
    }
    const invitation = await login(address, temporary);
    assert.equal(invitation.user.invitationStatus, "accepted");
    await call("/panels", invitation.token);
    await call("/users/" + invitation.user.id + "/resend", admin, "POST", undefined, 409);
    if (!resend) return (await login(address, temporary)).token;
    const activated = await call("/auth/password", invitation.token, "POST", {
      currentPassword: temporary,
      password: "Member-password-123",
    });
    return activated.token;
  }
  envelope.reject = true;
  await call("/users", admin, "POST", { email: "delivery@example.test" }, 502);
  const failed = (await call("/users", admin)).users.find(
    (u) => u.email === "delivery@example.test"
  );
  assert.equal(failed.invitationStatus, "failed");
  envelope.reject = false;
  await call("/users/" + failed.id + "/resend", admin, "POST");
  const firstLoginPassword = messages.at(-1).match(/Temporary password: ([\w-]+)/)[1];
  const alice = await invite("alice@example.test", true),
    bob = await invite("bob@example.test");
  await call("/users", alice, "GET", undefined, 403);
  await call("/config", bob, "GET", undefined, 403);
  assert.equal((await call("/panels", alice)).panels.length, 2);
  async function watch(token) {
    const socket = new WebSocket(base.replace("http:", "ws:") + "/ws", ["ram-live", token]);
    sockets.push(socket);
    const events = [];
    socket.on("message", (data) => events.push(JSON.parse(data)));
    await eventually(() => events.some((e) => e.type === "hello"));
    return events;
  }
  const [aliceEvents, bobEvents, adminEvents] = await Promise.all([
    watch(alice),
    watch(bob),
    watch(admin),
  ]);
  async function upload(token, panelId, content) {
    const form = new FormData();
    form.append("files", new Blob([content], { type: "application/pdf" }), "April Invoice.pdf");
    return (await call("/upload?panelId=" + panelId, token, "POST", form)).files[0];
  }
  const [a, b, adminFile, a2] = await Promise.all([
    upload(alice, "primary", "alice"),
    upload(bob, panel.id, "bob"),
    upload(admin, panel.id, "admin"),
    upload(alice, "primary", "second"),
  ]);
  assert.match(a.publicUrl, /\/files\/\d{6}\/April-Invoice-\d+\.pdf$/);
  assert.notEqual(a.publicUrl, a2.publicUrl);
  assert.notEqual(a.storedName.split("/")[0], b.storedName.split("/")[0]);
  assert.match(adminFile.publicUrl, /\/files\/April-Invoice-\d+\.pdf$/);
  assert.equal(await (await fetch(a.publicUrl)).text(), "alice");
  const download = await fetch(base + "/api/files/" + a._id + "/download", {
    headers: { Authorization: alice },
  });
  assert.match(download.headers.get("Content-Disposition"), /April Invoice.pdf/);
  const submit = (token, panelId, file, status = 201) =>
    call("/analyze", token, "POST", { panelId, fileIds: [file._id] }, status);
  await submit(alice, panel.id, a, 400);
  await submit(bob, "primary", a, 400);
  blockedTemporalDestinations.add("invoice-b");
  const ja = (
      await call(
        "/analyze",
        alice,
        "POST",
        {
          panelId: "primary",
          fileIds: [a._id],
          jobDescription: "Ignored legacy input",
          servers: [destination("client-override")],
        },
        201
      )
    ).job,
    jb = (await submit(bob, panel.id, b)).job;
  const storedJob = await db.collection("jobs").findOne({ eventId: ja.eventId });
  assert.equal(Object.hasOwn(storedJob, "jobDescription"), false);
  assert.equal((await submit(alice, "primary", a, 200)).job._id, ja._id);
  await eventually(
    async () =>
      (await call("/jobs/" + jb._id, bob)).job.status === "completed" &&
      triggers.some((trigger) => trigger.url.startsWith("/invoice-a/"))
  );
  assert.equal((await call("/jobs/" + ja._id, alice)).job.servers[1].items[0].status, "pending");
  assert.ok(!triggers.some((trigger) => trigger.url.startsWith("/invoice-b/")));
  await call("/config", admin, "PUT", config(["updated-invoice"]));
  blockedTemporalDestinations.delete("invoice-b");
  await eventually(
    async () =>
      (await call("/jobs/" + jb._id, bob)).job.status === "completed" &&
      (await call("/jobs/" + ja._id, alice)).job.status === "completed"
  );
  assert.equal(triggers.length, 3);
  assert.deepEqual(
    triggers.map((trigger) => trigger.url.split("/")[1]).sort(),
    ["contracts", "invoice-a", "invoice-b"]
  );
  assert.equal(new Set(triggers.map((e) => e.payload.event_id)).size, 3);
  assert.equal(
    new Set(triggers.filter((e) => e.url.startsWith("/invoice-")).map((e) => e.payload.Doc_ID))
      .size,
    1
  );
  for (const trigger of triggers) {
    assert.equal(Object.hasOwn(trigger.payload, "jobDescription"), false);
    assert.deepEqual(trigger.payload.file_urls, trigger.payload.attachments);
    assert.deepEqual(trigger.payload.file_urls, [
      trigger.url.startsWith("/contracts/") ? b.publicUrl : a.publicUrl,
    ]);
  }
  assert.equal((await call("/jobs", alice)).jobs.length, 3);
  assert.equal((await call("/jobs", admin)).jobs.length, 3);
  const historyPage = await call("/jobs?limit=1&page=2", admin);
  assert.equal(historyPage.page, 2);
  assert.equal(historyPage.pages, 3);
  assert.equal(historyPage.jobs.length, 1);
  assert.equal((await call("/jobs?q=bob%40example.test", alice)).total, 1);
  assert.equal((await call("/jobs?q=April&panel=" + panel.id, admin)).total, 1);
  assert.equal((await call("/jobs/" + ja._id, bob)).job._id, ja._id);
  const sharedDownload = await fetch(base + "/api/files/" + a._id + "/download", {
    headers: { Authorization: bob },
  });
  assert.equal(sharedDownload.status, 200);
  for (const [route, method] of [
    ["/jobs/" + ja._id + "/cancel", "POST"],
    ["/jobs/" + ja._id + "/delete-files", "POST"],
    ["/jobs/" + ja._id, "DELETE"],
  ]) {
    await call(route, bob, method, undefined, 403);
  }
  await eventually(
    () =>
      adminEvents.some((e) => e.job?._id === jb._id) &&
      aliceEvents.some((e) => e.job?._id === jb._id) &&
      bobEvents.some((e) => e.job?._id === ja._id)
  );
  await call("/jobs/" + ja._id, alice, "DELETE", undefined, 204);
  await eventually(
    () =>
      aliceEvents.some((e) => e.type === "job-deleted") &&
      bobEvents.some((e) => e.type === "job-deleted")
  );
  assert.equal((await fetch(a.publicUrl)).status, 404);

  // Multi-admin invite and user removal protections.
  const primaryAdmin = (await call("/auth/me", admin)).user;
  await call("/users/" + primaryAdmin.id, admin, "DELETE", undefined, 400);
  await call("/users", admin, "POST", { email: "coadmin@example.test", role: "invalid" }, 400);
  await call("/users", admin, "POST", { email: "coadmin@example.test", role: "admin" });
  let coAdminRecord = (await call("/users", admin)).users.find((u) => u.email === "coadmin@example.test");
  assert.equal(coAdminRecord.role, "admin");
  await call("/users/" + coAdminRecord.id + "/resend", admin, "POST");
  const coAdminPassword = messages.at(-1).match(/Temporary password: ([\w-]+)/)[1];
  const coAdminLogin = await login("coadmin@example.test", coAdminPassword);
  assert.equal(coAdminLogin.user.role, "admin");
  assert.equal(coAdminLogin.user.invitationStatus, "accepted");
  await call("/users/" + coAdminLogin.user.id, coAdminLogin.token, "DELETE", undefined, 400);
  await call("/users", admin, "POST", { email: "temp-member@example.test" });
  const tempPassword = messages.at(-1).match(/Temporary password: ([\w-]+)/)[1];
  const tempLogin = await login("temp-member@example.test", tempPassword);
  await call("/users/" + primaryAdmin.id, bob, "DELETE", undefined, 403);
  await call("/users/" + tempLogin.user.id, coAdminLogin.token, "DELETE", undefined, 204);
  await call("/auth/me", tempLogin.token, "GET", undefined, 401);
  await call("/users/" + coAdminLogin.user.id, admin, "DELETE", undefined, 204);
  await call("/auth/me", coAdminLogin.token, "GET", undefined, 401);
  await call("/users/" + primaryAdmin.id, admin, "DELETE", undefined, 400);
  t.diagnostic(
    "Verified migration, password retention, SMTP delivery and resend, multi-admin removal rules, per-panel triggers, public filenames, retries, shared history and live updates."
  );

  if (process.env.TEST_BROWSER_BIN) {
    const { chromium } = await import("playwright-core");
    const port = await freePort();
    const next = fileURLToPath(
      new URL("../../../node_modules/next/dist/bin/next", import.meta.url)
    );
    const temporalUiUrl = "http://127.0.0.1:" + port + "/workflow-console";
    web = processFixture(process.execPath, [next, "start", "-p", String(port), "-H", "127.0.0.1"], {
      cwd: webDir,
      env: {
        ...process.env,
        NEXT_PUBLIC_API_URL: base,
        NEXT_PUBLIC_TEMPORAL_UI_URL: temporalUiUrl + "/",
      },
    });
    const url = "http://127.0.0.1:" + port + (process.env.NEXT_PUBLIC_BASE_PATH || "");
    await eventually(async () => {
      web.check();
      return (await fetch(url + "/login")).ok;
    });
    browser = await chromium.launch({
      executablePath: process.env.TEST_BROWSER_BIN,
      headless: true,
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const activity = [];
    page.on("response", (response) => {
      const u = new URL(response.url());
      if (u.pathname.startsWith("/api/") || response.request().resourceType() === "document")
        activity.push(response.status() + " " + u.pathname);
    });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", (route) =>
      new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort()
    );
    const screenshot = async (name) => {
      if (process.env.TEST_SCREENSHOT_DIR) {
        await fs.mkdir(process.env.TEST_SCREENSHOT_DIR, { recursive: true });
        await page.screenshot({
          path: path.join(process.env.TEST_SCREENSHOT_DIR, name + ".png"),
          fullPage: true,
        });
      }
    };
    try {
      await page.goto(url);
      await page.waitForURL(url + "/login");
      await page.getByRole("heading", { name: "Sign in" }).waitFor();
      assert.equal(await page.locator(".login-brand").getByText("RAM", { exact: true }).count(), 0);
      assert.equal(await page.evaluate(() => document.activeElement instanceof HTMLInputElement), false);
      await page.getByLabel("Email", { exact: true }).fill(email);
      const password = page.getByLabel("Password", { exact: true });
      await password.fill("New-admin-test-password");
      assert.equal(await password.evaluate((input) => getComputedStyle(input).outlineStyle), "none");
      await page.getByRole("button", { name: "Show password", exact: true }).click();
      assert.equal(await password.getAttribute("type"), "text");
      await page.getByRole("button", { name: "Hide password", exact: true }).click();
      assert.equal(await password.getAttribute("type"), "password");
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.getByRole("button", { name: "Open Contracts" }).waitFor();
      await screenshot("panels-desktop");
      await page.getByRole("button", { name: "Create panel" }).click();
      await page.getByLabel("Panel name").fill("Customer intake");
      await page.getByRole("dialog").getByRole("button", { name: "Create panel" }).click();
      await page.getByRole("heading", { name: "Customer intake" }).waitFor();
      await page.getByRole("button", { name: "Destinations", exact: true }).click();
      await page
        .getByRole("dialog")
        .getByRole("heading", { name: "Customer intake · Destinations" })
        .waitFor();
      await page.getByLabel("Atenxion Backend URL").fill(remoteUrl + "/intake");
      await page.getByLabel("Temporal URL").fill(remoteUrl + "/intake");
      assert.equal(await page.getByLabel("Agent-wide limit", { exact: true }).count(), 0);
      assert.equal(await page.getByLabel("Subagent to wait for", { exact: true }).count(), 0);
      await page.getByLabel("Atenxion Token").fill("test-destination");
      await page.getByLabel("Destination 1 agent name or ID 1").fill("BDO with LLM Extraction_Prod");
      await page.getByRole("button", { name: "Save Configuration" }).click();
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      const intakePanel = (await call("/panels", admin)).panels.find(panel => panel.name === "Customer intake");
      const intakeSettings = await call("/config?panelId=" + intakePanel.id, admin);
      assert.deepEqual(intakeSettings.config.servers[0].agentIds, ["BDO with LLM Extraction_Prod"]);
      await page.getByRole("button", { name: "Extra payload" }).click();
      await page.getByRole("dialog").getByLabel("Key", { exact: true }).fill("source");
      await page.getByRole("dialog").getByLabel("Value", { exact: true }).fill("customer");
      await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "Team members" }).click();
      await page.getByText("alice@example.test", { exact: true }).waitFor();
      const memberEmail = "intake-member@example.test";
      await page.getByLabel("Email address").fill(memberEmail);
      await page.getByRole("button", { name: "Send invitation" }).click();
      await page.getByText("Invitation sent to " + memberEmail + ".", { exact: true }).waitFor();
      const memberPassword = messages.at(-1).match(/Temporary password: ([\w-]+)/)[1];
      await page.getByRole("button", { name: "Sign out" }).click();
      await page.waitForURL(url + "/login");
      await page.getByLabel("Email", { exact: true }).fill(memberEmail);
      await page.getByLabel("Password", { exact: true }).fill(memberPassword);
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.getByRole("button", { name: "Open Customer intake" }).click();
      assert.equal(await page.getByLabel("Job description", { exact: false }).count(), 0);
      await page
        .locator('input[type="file"]')
        .setInputFiles({
          name: "Flow.pdf",
          mimeType: "application/pdf",
          buffer: Buffer.from("browser fixture"),
        });
      const dispatchRequest = page.waitForRequest(
        (request) =>
          request.method() === "POST" && new URL(request.url()).pathname === "/api/analyze"
      );
      await page.getByRole("button", { name: "Submit to Customer intake" }).click();
      assert.equal(Object.hasOwn((await dispatchRequest).postDataJSON(), "jobDescription"), false);
      await page.getByText("Flow.pdf", { exact: true }).first().waitFor();
      const intakeTriggers = () => triggers.filter((entry) => entry.url.startsWith("/intake/"));
      await eventually(() => intakeTriggers().length > 0);
      const [intakeTrigger] = intakeTriggers();
      assert.equal(intakeTrigger.url, "/intake/api/trigger/agent-trigger");
      assert.equal(intakeTrigger.method, "POST");
      assert.equal(intakeTrigger.authorization, "test-destination");
      assert.equal(intakeTrigger.payload.source, "customer");
      assert.deepEqual(intakeTrigger.payload.file_urls, intakeTrigger.payload.attachments);
      assert.equal(intakeTrigger.payload.file_urls.length, 1);
      const publicFile = new URL(intakeTrigger.payload.file_urls[0]);
      assert.equal(publicFile.origin, base);
      assert.match(publicFile.pathname, /^\/files\/\d{6}\/Flow-\d+\.pdf$/);
      const publicResponse = await fetch(publicFile);
      assert.equal(publicResponse.status, 200);
      assert.equal(await publicResponse.text(), "browser fixture");
      await page.getByText("Waiting for agents", { exact: true }).waitFor();
      const trace = page.getByRole("link", { name: /Trace Flow\.pdf in Temporal/ });
      const traceUrl = temporalUiUrl + "/namespaces/default/workflows/" +
        encodeURIComponent(intakeTrigger.workflowId) + "/" + workflows.get(intakeTrigger.workflowId).runId + "/timeline";
      assert.equal(await trace.getAttribute("href"), traceUrl);
      await page.context().route((url) => url.href === traceUrl, (route) =>
        route.fulfill({ contentType: "text/html", body: "<h1>Temporal timeline fixture</h1>" })
      );
      const traceTab = page.waitForEvent("popup");
      await trace.click();
      const timeline = await traceTab;
      await timeline.getByRole("heading", { name: "Temporal timeline fixture" }).waitFor();
      assert.equal(timeline.url(), traceUrl);
      await timeline.close();
      assert.equal(await page.getByText("Completed", { exact: true }).count(), 0);
      workflows.get(intakeSubagent).state = "COMPLETED";
      await page.getByText("Completed", { exact: true }).first().waitFor();
      assert.equal(intakeTriggers().length, 1);
      const downloadReady = page.waitForEvent("download");
      await page.getByRole("button", { name: "Download", exact: true }).first().click();
      assert.equal((await downloadReady).suggestedFilename(), "Flow.pdf");
      await page.getByRole("button", { name: "Sign out" }).click();
      await page.waitForURL(url + "/login");
      await page.getByLabel("Email", { exact: true }).fill("delivery@example.test");
      await page.getByLabel("Password", { exact: true }).fill(firstLoginPassword);
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.getByRole("heading", { name: "Document panels" }).waitFor();
      await page.getByRole("button", { name: "My account", exact: true }).click();
      for (const label of ["Current password", "New password", "Confirm new password"]) {
        const field = page.getByLabel(label, { exact: true });
        assert.equal(await field.getAttribute("type"), "password");
        await page.getByRole("button", { name: "Show " + label.toLowerCase(), exact: true }).click();
        assert.equal(await field.getAttribute("type"), "text");
        await page.getByRole("button", { name: "Hide " + label.toLowerCase(), exact: true }).click();
        assert.equal(await field.getAttribute("type"), "password");
      }
      await page.getByLabel("Current password", { exact: true }).fill(firstLoginPassword);
      await page.getByLabel("New password", { exact: true }).fill("New-member-password-123");
      await page.getByLabel("Confirm new password", { exact: true }).fill("New-member-password-123");
      await page.getByRole("button", { name: "Save password" }).click();
      await page.getByText("Password updated.", { exact: true }).waitFor();
      await login("delivery@example.test", "New-member-password-123");
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole("button", { name: "Panels", exact: true }).click();
      await page.getByRole("heading", { name: "Document panels" }).waitFor();
      assert.equal(await page.getByRole("button", { name: "Team members" }).count(), 0);
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true
      );
      assert.deepEqual(errors, []);
      await screenshot("panels-mobile");
      await page.evaluate(() => localStorage.setItem("ram_auth_token", "expired-test-session"));
      await page.reload();
      await page.waitForURL(url + "/login");
      await page.getByRole("heading", { name: "Sign in" }).waitFor();
    } catch (error) {
      await screenshot("browser-failure");
      throw new Error(
        error.message +
          "\nBrowser view: " +
          (await page.locator("body").innerText()).slice(0, 1500) +
          "\nPage errors: " +
          errors.join(", ") +
          "\nRecent requests: " +
          activity.slice(-24).join(", ")
      );
    }
    t.diagnostic(
      "Verified desktop admin navigation, panel creation, member upload and mobile layout in Chromium."
    );
  }

  const rollingPanel = (await call("/panels", admin, "POST", { name: "Rolling test" }, 201)).panel;
  await call("/config?panelId=" + rollingPanel.id, admin, "PUT", {
    ...config(["rolling"]),
    servers: [{ ...destination("rolling"), agentIds: [] }],
    maxConcurrent: 3,
  });
  const submissions = await Promise.all([alice, bob].map(async (token) => {
    const files = await Promise.all(
      Array.from({ length: 10 }, (_, index) => upload(token, rollingPanel.id, "file " + index))
    );
    const { job } = await call("/analyze", token, "POST", {
      panelId: rollingPanel.id,
      fileIds: files.map((file) => file._id),
    }, 201);
    const urls = new Set(files.map((file) => file.publicUrl));
    return {
      getJob: async () => (await call("/jobs/" + job._id, token)).job,
      sent: () => triggers.filter((trigger) => urls.has(trigger.payload.file_urls[0])),
    };
  }));
  const [first, second] = submissions;
  const waitForCounts = (firstCount, secondCount) =>
    eventually(() => first.sent().length === firstCount && second.sent().length === secondCount);
  await waitForCounts(3, 3);
  await eventually(() =>
    [...first.sent(), ...second.sent()].every((trigger) => workflowReads.has(trigger.workflowId))
  );

  const workflow = (trigger) => workflows.get(trigger.workflowId);
  workflow(first.sent()[0]).state = "COMPLETED";
  await waitForCounts(4, 3);
  workflow(second.sent()[0]).state = "FAILED";
  await waitForCounts(4, 4);
  assert.ok((await second.getJob()).servers[0].items.some((item) => item.status === "failed"));

  async function finish(submission) {
    for (let count = submission.sent().length; count <= 10;) {
      const active = submission.sent().filter((trigger) => workflow(trigger).state === "RUNNING");
      assert.ok(active.length <= 3);
      active.forEach((trigger) => { workflow(trigger).state = "COMPLETED"; });
      if (count === 10) break;
      await eventually(() => submission.sent().length > count);
      count = submission.sent().length;
    }
  }
  await finish(first);
  await eventually(async () => (await first.getJob()).status === "completed");
  assert.equal(second.sent().length, 4);
  assert.equal((await second.getJob()).status, "sending");
  await finish(second);
  await eventually(async () => (await second.getJob()).status === "partial");
  assert.equal(new Set([...first.sent(), ...second.sent()].map((trigger) => trigger.workflowId)).size, 20);
  t.diagnostic("Verified independent per-submission file slots when agent IDs are empty.");

  const gatedPanel = (await call("/panels", admin, "POST", { name: "Legacy settings test" }, 201)).panel;
  await call("/config?panelId=" + gatedPanel.id, admin, "PUT", config(["gated"]));
  await db.collection("configs").updateOne({ _id: gatedPanel.id }, {
    $set: { "servers.0.agentMaxConcurrent": 1, "servers.0.subagentId": secondAgentId },
  });
  const legacySettings = (await call("/config?panelId=" + gatedPanel.id, admin)).config.servers[0];
  assert.equal(Object.hasOwn(legacySettings, "agentMaxConcurrent"), false);
  assert.equal(Object.hasOwn(legacySettings, "subagentId"), false);
  function externalWorkflow(agentId) {
    const workflowId = "chat-temporal-agent-" + agentId + "-external";
    const run = { destination: "gated", state: "RUNNING", runId: workflowId + "-run" };
    workflows.set(workflowId, run);
    return run;
  }
  const matchingExternal = externalWorkflow(firstAgentId);
  externalWorkflow(otherAgentId);
  const gateFile = await upload(alice, gatedPanel.id, "agent limit fixture");
  const gateJob = (await submit(alice, gatedPanel.id, gateFile)).job;
  await eventually(async () => {
    const { job } = await call("/jobs/" + gateJob._id, alice);
    const [item] = job.servers[0].items;
    return job.status === "sending" && item.status === "running" &&
      item.temporalStatus === "WORKFLOW_EXECUTION_STATUS_COMPLETED" && job.servers[0].agentRunningCount === 1;
  });
  assert.equal(triggers.filter(({ url }) => url.startsWith("/gated/")).length, 1);
  matchingExternal.state = "COMPLETED";
  await eventually(async () => (await call("/jobs/" + gateJob._id, alice)).job.status === "completed");
  t.diagnostic("Verified one matching external workflow leaves one slot at a configured limit of two.");

  const countedPanel = (await call("/panels", admin, "POST", { name: "Counted agents" }, 201)).panel;
  await call("/config?panelId=" + countedPanel.id, admin, "PUT", {
    ...config(["counted"]),
    maxConcurrent: 1,
    servers: [{ ...destination("counted"), agentIds: [firstAgentId, "RAM Master Chain",
      "RAM Financial for Scanned Documents", "BDO with LLM Extraction_Prod"] }],
  });
  const files = await Promise.all([1, 2, 3].map(i => upload(alice, countedPanel.id, "counted " + i)));
  const { job: countedJob } = await call("/analyze", alice, "POST", {
    panelId: countedPanel.id, fileIds: files.map(file => file._id),
  }, 201);
  const sent = () => triggers.filter(trigger =>
    trigger.url.startsWith("/counted/") && trigger.authorization === "test-destination"
  );
  const getJob = async () => (await call("/jobs/" + countedJob._id, alice)).job;
  await eventually(async () => sent().length === 1 && (await getJob()).servers[0].agentRunningCount === 1);

  // The subagent has no parent link. A different panel's agent on the same server is also active.
  function runningAgent(id) {
    const run = { runId: id + "-run", state: "RUNNING", destination: "counted" };
    workflows.set(id, run);
    return run;
  }
  const separatePanel = (await call("/panels", admin, "POST", { name: "Separate agent" }, 201)).panel;
  await call("/config?panelId=" + separatePanel.id, admin, "PUT", {
    ...config(["counted"]),
    maxConcurrent: 1,
    servers: [{ ...destination("counted"), atenxionToken: "test-separate-agent", agentIds: [separatePanelAgent] }],
  });
  const separateFile = await upload(bob, separatePanel.id, "second panel");
  const { job: separateJob } = await submit(bob, separatePanel.id, separateFile);
  const separateTrigger = () => triggers.find(trigger => trigger.payload.file_urls[0] === separateFile.publicUrl);
  await eventually(separateTrigger);
  assert.equal(separateTrigger().url, sent()[0].url);
  assert.equal(separateTrigger().authorization, "test-separate-agent");
  const unrelated = workflow(separateTrigger());
  const subagent = runningAgent("chat-temporal-agent-BDO with LLM Extraction_Prod-802b299f1c4a4cfc9da61bd8b8faced2");
  workflow(sent()[0]).state = "COMPLETED";
  await eventually(async () => {
    const server = (await getJob()).servers[0];
    return server.items[0].status === "running" &&
      server.items[0].temporalStatus === "WORKFLOW_EXECUTION_STATUS_COMPLETED" && server.agentRunningCount === 1;
  });
  assert.equal(sent().length, 1);

  // A failed second page must never allow dispatch from a partial or previous count.
  failNextCountPage = true;
  await api.stop();
  api = startApi();
  await apiReady();
  await eventually(async () => (await getJob()).servers[0].agentCountError?.includes("503"));
  assert.equal((await getJob()).servers[0].items[0].status, "running");
  assert.equal(sent().length, 1);
  failNextCountPage = false;
  await eventually(async () => (await getJob()).servers[0].agentRunningCount === 1);
  assert.equal(sent().length, 1);
  subagent.state = "COMPLETED";
  await eventually(() => sent().length === 2);
  assert.equal((await getJob()).servers[0].items[0].status, "sent");
  await eventually(async () => (await getJob()).servers[0].agentRunningCount === 1);
  assert.equal(sent().length, 2);
  workflow(sent()[1]).state = "FAILED";
  await eventually(() => sent().length === 3);
  workflow(sent()[2]).state = "COMPLETED";
  await eventually(async () => (await getJob()).status === "partial");
  assert.equal(unrelated.state, "RUNNING");
  unrelated.state = "COMPLETED";
  await eventually(async () => (await call("/jobs/" + separateJob._id, bob)).job.status === "completed");
  assert.deepEqual((await getJob()).servers[0].items.map(item => item.status), ["sent", "failed", "sent"]);
  assert.deepEqual(sent().map(trigger => trigger.payload.file_urls[0]), files.map(file => file.publicUrl));
  t.diagnostic("Verified three files with four configured agent IDs and one slot, including an independent subagent, restart, and visibility outage.");
});
