import { BubblewrapSandboxRunner } from "../../src/sandbox/SandboxRunner";

if (process.platform !== "linux") {
  throw new Error(
    `tests/linux/ requires Linux with bubblewrap (current platform: ${process.platform}).`,
  );
}

const capability = await new BubblewrapSandboxRunner().capability();
if (!capability.capable) {
  throw new Error(
    `tests/linux/ requires Linux with working bubblewrap containment: ${capability.reason}`,
  );
}
