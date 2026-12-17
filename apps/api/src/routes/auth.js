import express from "express";
import { randomBytes, randomInt } from "node:crypto";
import nodemailer from "nodemailer";
import { Session, User } from "../models/User.js";
import { disconnectUser } from "../services/live.js";
import {
  acceptInvitation,
  adminOnly,
  createSession,
  endSession,
  hashPassword,
  identify,
  matchesPassword,
  publicUser,
} from "../middleware/auth.js";

let userMutationLock = Promise.resolve();
function withUserMutationLock(fn) {
  const next = userMutationLock.catch(() => {}).then(fn);
  userMutationLock = next;
  return next;
}

async function deliverInvitation(user, password) {
  if (!process.env.SMTP_HOST || !process.env.SMTP_FROM || !process.env.PORTAL_URL)
    throw new Error("Invitation email is not configured.");
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === "true",
    auth: process.env.SMTP_USER
      ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD }
      : undefined,
    connectionTimeout: 10000,
    socketTimeout: 20000,
  });
  await transport.sendMail({
    from: process.env.SMTP_FROM,
    to: user.email,
    subject: "Your RAM Data Extraction Portal invitation",
    text: [
      "You have been invited to the RAM Data Extraction Portal.",
      "Sign in at " + process.env.PORTAL_URL,
      "Email: " + user.email,
      "Temporary password: " + password,
      "You can change your password anytime in My account.",
    ].join("\n\n"),
  });
}

async function sendPassword(user, password, res) {
  const filter = {
    _id: user._id,
    credentialVersion: user.credentialVersion,
    invitationStatus: "sending",
  };
  try {
    await deliverInvitation(user, password);
  } catch {
    await User.updateOne(filter, { $set: { invitationStatus: "failed" } });
    return res
      .status(502)
      .json({
        error: "Invitation saved. Email delivery failed. Check SMTP settings, then resend.",
      });
  }
  await User.updateOne(filter, { $set: { invitationStatus: "sent" } });
  res.json({ ok: true });
}

export function authRouter() {
  const router = express.Router();
  router.post("/auth/login", async (req, res) => {
    const email = String(req.body?.email || "")
      .trim()
      .toLowerCase();
    const user = await User.findOne({ email }).select("+passwordHash");
    if (!user || !(await matchesPassword(req.body?.password, user.passwordHash)))
      return res.status(401).json({ error: "Invalid email or password." });
    const account = await acceptInvitation(user);
    if (!account) return res.status(401).json({ error: "Invalid email or password." });
    res.json({ token: await createSession(account), user: publicUser(account) });
  });
  router.get("/auth/me", identify, (req, res) => res.json({ user: publicUser(req.user) }));
  router.post("/auth/logout", identify, async (req, res) => {
    await endSession(req.token);
    res.sendStatus(204);
  });
  router.post("/auth/password", identify, async (req, res) => {
    const { currentPassword, password } = req.body || {};
    if (
      typeof password !== "string" ||
      password.length < 10 ||
      password.length > 256 ||
      password === currentPassword
    ) {
      return res
        .status(400)
        .json({ error: "Choose a different password between 10 and 256 characters." });
    }
    const user = await User.findById(req.user._id).select("+passwordHash");
    if (!(await matchesPassword(currentPassword, user.passwordHash)))
      return res.status(400).json({ error: "Current password is incorrect." });
    const updated = await User.findOneAndUpdate(
      { _id: user._id, passwordHash: user.passwordHash },
      {
        $set: {
          passwordHash: await hashPassword(password),
        },
        $inc: { credentialVersion: 1 },
      },
      { new: true }
    );
    if (!updated)
      return res.status(409).json({ error: "Your credentials changed. Please sign in again." });
    res.json({ token: await createSession(updated), user: publicUser(updated) });
  });

  const admins = [identify, adminOnly];
  router.get("/users", ...admins, async (_req, res) => {
    const users = await User.find().sort({ createdAt: -1 });
    res.json({ users: users.map(publicUser) });
  });
  router.post("/users", ...admins, async (req, res) => {
    const email = String(req.body?.email || "")
      .trim()
      .toLowerCase();
    if (email.length > 254 || !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(email))
      return res.status(400).json({ error: "Enter a valid email address." });
    const role = req.body?.role === undefined ? "user" : String(req.body.role);
    if (!["admin", "user"].includes(role))
      return res.status(400).json({ error: "Select a valid role." });
    const password = randomBytes(18).toString("base64url");
    const passwordHash = await hashPassword(password);
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        const user = await User.create({
          email,
          role,
          shortId: String(randomInt(100000, 1000000)),
          passwordHash,
          invitationStatus: "sending",
        });
        return await sendPassword(user, password, res);
      } catch (error) {
        if (error.code === 11000 && error.keyPattern?.shortId) continue;
        if (error.code === 11000)
          return res.status(409).json({ error: "This account already exists." });
        throw error;
      }
    }
    res.status(503).json({ error: "Could not allocate an upload folder. Please retry." });
  });
  router.post("/users/:id/resend", ...admins, async (req, res) => {
    const password = randomBytes(18).toString("base64url");
    const user = await User.findOneAndUpdate(
      {
        _id: req.params.id,
        $or: [
          { invitationStatus: { $in: ["sent", "failed"] } },
          { invitationStatus: "sending", updatedAt: { $lt: new Date(Date.now() - 60000) } },
        ],
      },
      {
        $set: { passwordHash: await hashPassword(password), invitationStatus: "sending" },
        $inc: { credentialVersion: 1 },
      },
      { new: true }
    );
    if (!user)
      return res
        .status(409)
        .json({
          error: "Only pending invitations can be resent. Wait for any current delivery to finish.",
        });
    await sendPassword(user, password, res);
  });
  router.delete("/users/:id", ...admins, async (req, res) => {
    const outcome = await withUserMutationLock(async () => {
      const actor = await User.findOne({ _id: req.user._id, role: "admin" });
      if (!actor) return { status: 401, error: "Please sign in again." };
      if (String(req.params.id) === String(actor._id)) {
        return { status: 400, error: "You cannot remove your own account." };
      }
      const target = await User.findById(req.params.id);
      if (!target) return { status: 404, error: "User not found." };
      if (target.role === "admin") {
        const adminCount = await User.countDocuments({ role: "admin" });
        if (adminCount <= 1) {
          return { status: 409, error: "At least one administrator must remain." };
        }
      }
      await Session.deleteMany({ userId: target._id });
      await User.deleteOne({ _id: target._id });
      disconnectUser(target._id);
      return { status: 204 };
    });
    if (outcome.status === 204) return res.sendStatus(204);
    res.status(outcome.status).json({ error: outcome.error });
  });
  return router;
}
