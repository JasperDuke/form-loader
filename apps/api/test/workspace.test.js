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

const apiDir = fileURLToPath(new URL("../", import.meta.url));
const webDir = fileURLToPath(new URL("../../web/", import.meta.url));
const email = "system@atenxion.ai";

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
  const firstAgentId = "0123456789abcdef01234567";
  const secondAgentId = "abcdef0123456789abcdef01";
  const otherAgentId = "fedcba9876543210fedcba98";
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
        if (destination === "gated" && executions.length > 1) {
          const next = url.searchParams.has("nextPageToken");
          return res.end(JSON.stringify(next
            ? { executions: executions.slice(1) }
            : { executions: executions.slice(0, 1), nextPageToken: "page-two" }));
        }
        return res.end(JSON.stringify({ executions }));
      }
      const isHistory = url.pathname.endsWith("/history");
      const workflowId = decodeURIComponent(url.pathname.split("/").at(isHistory ? -2 : -1));
      const workflow = workflows.get(workflowId);
      if (!workflow || url.searchParams.get("execution.runId") !== workflow.runId) {
        res.statusCode = 404;
        return res.end('{"message":"Wrong workflow or run ID"}');
      }
      if (isHistory) {
        if (workflow.historyUnavailable) {
          res.statusCode = 403;
          return res.end('{"message":"History unavailable"}');
        }
        const close = workflow.state === "FAILED"
          ? { workflowExecutionFailedEventAttributes: {} }
          : { workflowExecutionCompletedEventAttributes: {} };
        if (!workflow.children?.length || workflow.hideChild) {
          return res.end(JSON.stringify({ history: { events: [close] } }));
        }
        if (!url.searchParams.has("nextPageToken")) {
          return res.end(JSON.stringify({
            history: { events: workflow.children.map((childId, index) => ({
              eventId: String(index + 2),
              startChildWorkflowExecutionInitiatedEventAttributes: {
                workflowId: childId, namespace: "default",
              },
            })) },
            nextPageToken: "child-start-page",
          }));
        }
        return res.end(JSON.stringify({
          history: { events: [...workflow.children.map((childId, index) => ({
            childWorkflowExecutionStartedEventAttributes: {
              initiatedEventId: String(index + 2),
              workflowExecution: { workflowId: childId, runId: workflows.get(childId).runId },
            },
          })), close] },
        }));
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
    const workflowId = "chat-temporal-agent-" + firstAgentId + "-" + payload.event_id;
    const runId = "run-" + payload.event_id;
    const destination = url.pathname.split("/")[1];
    const state = ["rolling", "paired", "multi-paired"].includes(destination) ? "RUNNING" : "COMPLETED";
    const workflow = { state, runId, destination };
    if (destination === "paired" || destination === "multi-paired") {
      const childAgents = destination === "paired" ? [secondAgentId] : [secondAgentId, otherAgentId, firstAgentId];
      workflow.children = childAgents.map((agentId) => {
        const childId = "chat-temporal-agent-" + agentId + "-child-" + payload.event_id;
        workflows.set(childId, { state, runId: "child-run-" + childId, destination });
        return childId;
      });
    }
    workflows.set(workflowId, workflow);
    triggers.push({ url: req.url, payload, workflowId });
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
  assert.equal((await call("/jobs", alice)).jobs.length, 1);
  assert.equal((await call("/jobs", admin)).jobs.length, 3);
  const historyPage = await call("/jobs?limit=1&page=2", admin);
  assert.equal(historyPage.page, 2);
  assert.equal(historyPage.pages, 3);
  assert.equal(historyPage.jobs.length, 1);
  assert.equal((await call("/jobs?q=bob%40example.test", alice)).total, 0);
  assert.equal((await call("/jobs?q=April&panel=" + panel.id, admin)).total, 1);
  for (const [route, method] of [
    ["/jobs/" + ja._id, "GET"],
    ["/jobs/" + ja._id + "/cancel", "POST"],
    ["/jobs/" + ja._id + "/delete-files", "POST"],
    ["/jobs/" + ja._id, "DELETE"],
    ["/files/" + a._id + "/download", "GET"],
  ]) {
    await call(route, bob, method, undefined, 404);
  }
  await eventually(
    () =>
      adminEvents.some((e) => e.job?._id === jb._id) &&
      aliceEvents.some((e) => e.job?._id === ja._id)
  );
  assert.ok(!aliceEvents.some((e) => e.job?._id === jb._id));
  assert.ok(!bobEvents.some((e) => e.job?._id === ja._id));
  await call("/jobs/" + ja._id, alice, "DELETE", undefined, 204);
  await eventually(() => aliceEvents.some((e) => e.type === "job-deleted"));
  assert.ok(!bobEvents.some((e) => e.type === "job-deleted"));
  assert.equal((await fetch(a.publicUrl)).status, 404);
  t.diagnostic(
    "Verified migration, password retention, SMTP delivery and resend, per-panel triggers, public filenames, retries, scoped history and live updates."
  );

  if (process.env.TEST_BROWSER_BIN) {
    const { chromium } = await import("playwright-core");
    const port = await freePort();
    const next = fileURLToPath(
      new URL("../../../node_modules/next/dist/bin/next", import.meta.url)
    );
    web = processFixture(process.execPath, [next, "start", "-p", String(port), "-H", "127.0.0.1"], {
      cwd: webDir,
      env: { ...process.env, NEXT_PUBLIC_API_URL: base },
    });
    const url = "http://127.0.0.1:" + port;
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
      await page.goto(url + "/login");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill("New-admin-test-password");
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
      await page.getByLabel("Temporal URL").fill(remoteUrl);
      assert.equal(await page.getByLabel("Agent-wide limit", { exact: true }).count(), 0);
      assert.equal(await page.getByLabel("Subagent to wait for", { exact: true }).count(), 0);
      await page.getByLabel("Atenxion Token").fill("test-destination");
      await page.getByLabel("Destination 1 agent ID 1").fill("0123456789abcdef01234567");
      await page.getByRole("button", { name: "Save Configuration" }).click();
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "Extra payload" }).click();
      await page.getByRole("dialog").getByLabel("Key", { exact: true }).fill("source");
      await page.getByRole("dialog").getByLabel("Value", { exact: true }).fill("customer");
      await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "Team members" }).click();
      await page.getByText("alice@example.test", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Sign out" }).click();
      await page.getByLabel("Email", { exact: true }).fill("alice@example.test");
      await page.getByLabel("Password", { exact: true }).fill("Member-password-123");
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
      await eventually(() =>
        triggers.some((e) => e.url.startsWith("/intake/") && e.payload.source === "customer")
      );
      const downloadReady = page.waitForEvent("download");
      await page.getByRole("button", { name: "Download", exact: true }).first().click();
      assert.equal((await downloadReady).suggestedFilename(), "Flow.pdf");
      await page.getByRole("button", { name: "Sign out" }).click();
      await page.getByLabel("Email", { exact: true }).fill("delivery@example.test");
      await page.getByLabel("Password", { exact: true }).fill(firstLoginPassword);
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.getByRole("heading", { name: "Document panels" }).waitFor();
      await page.getByRole("button", { name: "My account", exact: true }).click();
      await page.getByLabel("Current password", { exact: true }).fill(firstLoginPassword);
      await page
        .getByLabel("New password", { exact: false })
        .first()
        .fill("New-member-password-123");
      await page.getByLabel("Confirm new password").fill("New-member-password-123");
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
  await eventually(async () =>
    (await first.getJob()).servers[0].agentRunningCount === 6 &&
    (await second.getJob()).servers[0].agentRunningCount === 6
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
  t.diagnostic("Verified two simultaneous 10-file submissions each maintain three independent workflow slots.");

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
  externalWorkflow(firstAgentId);
  externalWorkflow(otherAgentId);
  const gateFile = await upload(alice, gatedPanel.id, "agent limit fixture");
  const gateJob = (await submit(alice, gatedPanel.id, gateFile)).job;
  await eventually(async () => (await call("/jobs/" + gateJob._id, alice)).job.status === "completed");
  assert.equal(triggers.filter(({ url }) => url.startsWith("/gated/")).length, 1);
  assert.equal((await call("/jobs/" + gateJob._id, alice)).job.servers[0].agentRunningCount, 1);
  t.diagnostic("Verified a legacy saved agent-wide limit does not pause dispatch and the main workflow covers its listed Agent ID.");

  const pairedPanel = (await call("/panels", admin, "POST", { name: "Paired workflows" }, 201)).panel;
  const pairedConfig = {
    ...config(["paired"]),
    maxConcurrent: 3,
    servers: [{ ...destination("paired"), agentIds: [firstAgentId, secondAgentId] }],
  };
  const pairedSettings = await call("/config?panelId=" + pairedPanel.id, admin, "PUT", pairedConfig);
  assert.deepEqual(pairedSettings.config.servers[0].agentIds, [firstAgentId, secondAgentId]);
  const pairedFiles = await Promise.all(
    Array.from({ length: 4 }, (_, index) => upload(alice, pairedPanel.id, "paired file " + index))
  );
  const { job: pairedJob } = await call("/analyze", alice, "POST", {
    panelId: pairedPanel.id,
    fileIds: pairedFiles.map((file) => file._id),
  }, 201);
  const pairedTriggers = () => triggers.filter(({ url }) => url.startsWith("/paired/"));
  const jobDestination = async () => (await call("/jobs/" + pairedJob._id, alice)).job.servers[0];
  await eventually(async () => pairedTriggers().length === 3 && (await jobDestination()).agentRunningCount === 6);
  const firstPair = workflow(pairedTriggers()[0]);
  const firstChild = firstPair.children[0];
  const firstItem = async () =>
    (await jobDestination()).items.find((item) => item.workflowId === pairedTriggers()[0].workflowId);

  firstPair.hideChild = true;
  firstPair.state = "COMPLETED";
  await eventually(async () => /link every configured Agent ID/.test((await firstItem())?.error || ""));
  assert.equal(pairedTriggers().length, 3);
  firstPair.hideChild = false;
  await eventually(async () =>
    (await firstItem())?.subagentWorkflows?.[0]?.temporalStatus === "WORKFLOW_EXECUTION_STATUS_RUNNING"
  );
  assert.equal((await firstItem()).status, "running");
  assert.equal(pairedTriggers().length, 3);

  const readsBeforeRestart = workflowReads.get(firstChild);
  await api.stop();
  api = startApi();
  await apiReady();
  try {
    await eventually(() => workflowReads.get(firstChild) > readsBeforeRestart);
  } catch (error) {
    const { job } = await call("/jobs/" + pairedJob._id, alice);
    const item = await firstItem();
    t.diagnostic(JSON.stringify({
      resumedJobState: job.status,
      fileState: item?.status,
      error: item?.error,
      readsBeforeRestart,
      currentReads: workflowReads.get(firstChild),
      apiLogs: api.logs(),
    }));
    throw error;
  }
  assert.equal(pairedTriggers().length, 3);
  workflows.get(firstChild).state = "COMPLETED";
  await eventually(() => pairedTriggers().length === 4);
  assert.equal((await firstItem()).status, "sent");
  await eventually(async () =>
    (await jobDestination()).items.filter((item) => item.status === "running").length === 3
  );
  const remaining = pairedTriggers().slice(1);
  for (const trigger of remaining) {
    const main = workflow(trigger);
    main.state = "COMPLETED";
    workflows.get(main.children[0]).state = "COMPLETED";
  }
  workflows.get(workflow(remaining.at(-1)).children[0]).state = "FAILED";
  await eventually(() =>
    call("/jobs/" + pairedJob._id, alice).then(({ job }) => job.status === "partial")
  );
  assert.ok((await jobDestination()).items.some((item) => item.error === "Subagent workflow failed."));
  t.diagnostic("Verified three files can use six workflows and a fourth dispatches only after both workflows for one file finish.");

  async function submitMultiAgent(agentIds) {
    await call("/config?panelId=" + pairedPanel.id, admin, "PUT", {
      ...config(["multi-paired"]),
      servers: [{ ...destination("multi-paired"), agentIds }],
    });
    const file = await upload(alice, pairedPanel.id, "multiple workflows");
    const { job } = await submit(alice, pairedPanel.id, file);
    const findTrigger = () => triggers.find((trigger) => trigger.payload.file_urls[0] === file.publicUrl);
    await eventually(findTrigger);
    return {
      main: workflow(findTrigger()),
      getJob: async () => (await call("/jobs/" + job._id, alice)).job,
    };
  }
  const multiple = await submitMultiAgent([firstAgentId, secondAgentId, otherAgentId]);
  multiple.main.state = "COMPLETED";
  workflows.get(multiple.main.children[0]).state = "COMPLETED";
  await eventually(async () => {
    const item = (await multiple.getJob()).servers[0].items[0];
    return item.status === "running" && item.subagentWorkflows?.length === 2 &&
      item.subagentWorkflows.some((child) => child.temporalStatus === "WORKFLOW_EXECUTION_STATUS_COMPLETED");
  });
  workflows.get(multiple.main.children[1]).state = "COMPLETED";
  await eventually(async () => (await multiple.getJob()).status === "completed");
  assert.equal(workflows.get(multiple.main.children[2]).state, "RUNNING");

  const mainMatches = await submitMultiAgent([firstAgentId]);
  mainMatches.main.historyUnavailable = true;
  mainMatches.main.state = "COMPLETED";
  await eventually(async () => (await mainMatches.getJob()).status === "completed");
  assert.ok(mainMatches.main.children.every((childId) => workflows.get(childId).state === "RUNNING"));
  assert.equal((await mainMatches.getJob()).servers[0].items[0].subagentWorkflows, undefined);

  const mainOnly = await submitMultiAgent([]);
  mainOnly.main.state = "COMPLETED";
  await eventually(async () => (await mainOnly.getJob()).status === "completed");
  assert.ok(mainOnly.main.children.every((childId) => workflows.get(childId).state === "RUNNING"));
  assert.equal((await mainOnly.getJob()).servers[0].items[0].subagentWorkflows, undefined);
  t.diagnostic("Verified the main workflow covers its own Agent ID without child history access and waits for every other listed agent.");
});
