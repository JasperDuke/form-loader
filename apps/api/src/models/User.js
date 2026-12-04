import mongoose from "mongoose";

const userSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, lowercase: true, trim: true, unique: true },
    role: { type: String, enum: ["admin", "user"], default: "user" },
    shortId: { type: String, unique: true, sparse: true },
    passwordHash: { type: String, select: false },
    credentialVersion: { type: Number, default: 0 },
    invitationStatus: { type: String, enum: ["sending", "sent", "failed", "accepted"] },
  },
  { timestamps: true }
);

const sessionSchema = new mongoose.Schema({
  _id: String,
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  version: { type: Number, required: true },
  expiresAt: { type: Date, expires: 0, required: true },
});

export const User = mongoose.model("User", userSchema);
export const Session = mongoose.model("Session", sessionSchema);
