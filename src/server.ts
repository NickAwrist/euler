import { app } from "./app";
import { envConfig } from "./env";
import { startPushNotifications } from "./notifications";
import { logEvent } from "./observability/logger";
import { warmModelCatalogs } from "./rpc/models";

startPushNotifications();

const PORT = envConfig.backendPort;
app.listen(PORT, envConfig.backendHost, () => {
  logEvent("info", "server.listening", {
    port: PORT,
    host: envConfig.backendHost,
  });
  void warmModelCatalogs();
});
