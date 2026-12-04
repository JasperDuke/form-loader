import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { Session, User } from "../models/User.js";

const derive = promisify(scrypt);
export const DEFAULT_EMAIL = "system@atenxion.ai";

export async function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const key = await derive(password, salt, 64);
  return salt + ":" + key.toString("hex");
}

export async function matchesPassword(password, hash) {
  if (typeof password !== "string" || password.length > 1024 || !hash) return false;
  const [salt, key] = hash.split(":");
  const expected = Buffer.from(key || "", "hex");
  return expected.length === 64 && timingSafeEqual(await derive(password, salt, 64), expected);
}

function digest(token) {
  return createHash("sha256").update(token).digest("hex");
}

export function publicUser(user) {
  return {
    id: String(user._id),
    email: user.email,
    role: user.role,
    invitationStatus: user.invitationStatus,
  };
}

export async function acceptInvitation(user) {
  if (user.role !== "user" || !user.invitationStatus || user.invitationStatus === "accepted") {
    return user;
  }
  // A concurrent resend replaces the password and increments the version.
  return User.findOneAndUpdate(
    { _id: user._id, credentialVersion: user.credentialVersion },
    { $set: { invitationStatus: "accepted" } },
    { new: true }
  );
}

export async function createSession(user) {
  const token = randomBytes(32).toString("base64url");
  await Session.create({
    _id: digest(token),
    userId: user._id,
    version: user.credentialVersion || 0,
    expiresAt: new Date(Date.now() + 7 * 86400000),
  });
  return token;
}

export async function sessionUser(token) {
  if (typeof token !== "string" || token.length !== 43) return null;
  const session = await Session.findOne({
    _id: digest(token),
    expiresAt: { $gt: new Date() },
  }).populate("userId");
  const user = session?.userId;
  return user && session.version === (user.credentialVersion || 0) ? acceptInvitation(user) : null;
}

export function endSession(token) {
  return Session.deleteOne({ _id: digest(token) });
}

export async function identify(req, res, next) {
  try {
    req.token = req.headers.authorization;
    req.user = await sessionUser(req.token);
    if (!req.user) return res.status(401).json({ error: "Please sign in again." });
    next();
  } catch (error) {
    next(error);
  }
}

export function adminOnly(req, res, next) {
  if (req.user.role !== "admin")
    return res.status(403).json({ error: "Administrator access required." });
  next();
}

export function ownerScope(user) {
  return user.role === "admin" ? {} : { ownerId: user._id };
}
