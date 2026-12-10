import "./env";
import { afterEach, beforeEach, mock } from "bun:test";
import { resetDbConnection } from "../../src/db";
import { envConfig } from "../../src/env";
import { resetImageModelCaches } from "../../src/imageGen/index";
import { resetChatGptModelCache } from "../../src/models/chatgpt";
import { invalidateOllamaClientCache } from "../../src/models/ollamaClient";
import {
  openRouterCatalog,
  vercelGatewayCatalog,
} from "../../src/models/openRouterModels";
import { resetCatalogSyncState } from "../../src/models/openRouterPreferences";
import { bindEnvConfig, restoreEnv, wipeDataRoot } from "./env";
import { abortEventWatchers } from "./events";
import { closeActiveServers } from "./http";
import { closeActiveMcpServers } from "./mcpServer";
import { net } from "./net";
import { drainRuntimes } from "./runtime";
import { restoreSandbox } from "./sandbox";
import { assertNoPendingUntil } from "./until";

bindEnvConfig(envConfig);
net.install();

function resetSharedCaches(): void {
  resetDbConnection();
  resetImageModelCaches();
  resetChatGptModelCache();
  invalidateOllamaClientCache();
  resetCatalogSyncState();
  openRouterCatalog.reset();
  vercelGatewayCatalog.reset();
}

beforeEach(() => {
  resetSharedCaches();
  net.clear();
});

afterEach(async () => {
  abortEventWatchers();
  try {
    await drainRuntimes();
  } finally {
    await Promise.all([closeActiveServers(), closeActiveMcpServers()]);
    restoreSandbox();
    mock.restore();
    restoreEnv();
    net.clear();
    resetSharedCaches();
    wipeDataRoot();
  }
  assertNoPendingUntil();
});
