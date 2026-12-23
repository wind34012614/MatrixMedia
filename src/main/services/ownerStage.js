import fs from "node:fs";
import path from "node:path";
import { buildAccountPartition } from "../../shared/accountPartition.js";

export function prepareOwnerStage(app, root, sub, uid = process.getuid?.()) {
  if (uid === undefined || !path.isAbsolute(root) || fs.realpathSync(root) !== root ||
      sub?.length !== 1 || sub[0] !== "owner-stage-login") {
    throw new Error("invalid_owner_stage_request");
  }
  const info = fs.lstatSync(root);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o777) !== 0o700 ||
      fs.readdirSync(root).length !== 0) {
    throw new Error("owner_stage_requires_empty_private_directory");
  }
  for (const name of ["userData", "sessionData", "documents", "logs"]) {
    const target = path.join(root, name);
    fs.mkdirSync(target, { mode: 0o700 });
    app.setPath(name, target);
  }
  return {
    partition: buildAccountPartition("ownercandidate", "抖音"),
    qr: path.join(root, "qr.png"),
    marker: path.join(root, "candidate.json"),
  };
}

export function recordUnverifiedStage(marker) {
  fs.writeFileSync(marker, JSON.stringify({ state: "candidate_unverified", platform: "抖音" }),
    { flag: "wx", mode: 0o600 });
}
