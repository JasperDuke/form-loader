import { User } from "../models/User.js";
import { ConfigModel } from "../models/Config.js";
import { JobModel } from "../models/Job.js";
import { FileModel } from "../models/File.js";
import { DEFAULT_EMAIL, hashPassword } from "../middleware/auth.js";

export async function initializeWorkspace() {
  await Promise.all([User.init(), JobModel.init(), FileModel.init()]);
  const email = DEFAULT_EMAIL;
  let admin = await User.findOneAndUpdate({ email }, { $set: { role: "admin" } }, { new: true });
  if (!admin) {
    admin = await User.findOne({ role: "admin" }).sort({ createdAt: 1 });
  }
  if (!admin) {
    const passwordHash = await hashPassword(process.env.BOOTSTRAP_ADMIN_PASSWORD || "admin");
    admin = await User.findOneAndUpdate(
      { email },
      {
        $set: { role: "admin" },
        $setOnInsert: {
          email,
          passwordHash,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  }
  // Earlier deployments may have pre-provisioned the account without a local credential.
  if (await User.exists({ _id: admin._id, passwordHash: null })) {
    await User.updateOne(
      { _id: admin._id, passwordHash: null },
      {
        $set: {
          passwordHash: await hashPassword(process.env.BOOTSTRAP_ADMIN_PASSWORD || "admin"),
        },
      }
    );
  }
  await ConfigModel.updateOne(
    { _id: "primary" },
    { $setOnInsert: { name: "Default" } },
    { upsert: true }
  );
  await ConfigModel.updateOne({ _id: "primary", name: null }, { $set: { name: "Default" } });
  await FileModel.updateMany(
    { ownerId: null },
    { $set: { ownerId: admin._id, panelId: "primary" } }
  );
  await JobModel.updateMany(
    { ownerId: null },
    { $set: { ownerId: admin._id, ownerEmail: admin.email, panelId: "primary", panelName: "Default" } }
  );
}
