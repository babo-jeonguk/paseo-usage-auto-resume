import { homedir } from "node:os";
import { join } from "node:path";

export const paseoHome = (env: Readonly<NodeJS.ProcessEnv>) =>
  env.PASEO_HOME || join(homedir(), ".paseo");
