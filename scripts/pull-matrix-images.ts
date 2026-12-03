// Pulls every image the multi-IdP matrix runs (npm run test:matrix:pull). The
// only matrix command that needs network.
import { execFileSync } from "node:child_process";
import { IMAGES } from "../test/auth-matrix/idps/images.js";

for (const ref of Object.values(IMAGES)) {
  console.log(`pulling ${ref}`);
  execFileSync("docker", ["pull", ref], { stdio: "inherit" });
}
