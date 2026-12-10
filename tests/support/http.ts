import type { Server } from "node:http";
import { app } from "../../src/app";

export interface TestServer {
  url: string;
  close: () => Promise<void>;
}

const activeServers = new Set<() => Promise<void>>();

export function startTestServer(): Promise<TestServer> {
  return new Promise((resolve, reject) => {
    const server: Server = app.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        return reject(new Error("Failed to get server address"));
      }

      const url = `http://127.0.0.1:${address.port}`;
      let closed = false;

      const close = (): Promise<void> => {
        if (closed) return Promise.resolve();
        closed = true;
        activeServers.delete(close);
        return new Promise((resolveClose, rejectClose) => {
          server.close((err) => {
            if (
              err &&
              (err as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING"
            ) {
              rejectClose(err);
            } else {
              resolveClose();
            }
          });
          server.closeAllConnections();
        });
      };

      activeServers.add(close);
      resolve({ url, close });
    });

    server.on("error", (err) => {
      reject(err);
    });
  });
}

export async function closeActiveServers(): Promise<void> {
  await Promise.all([...activeServers].map((close) => close()));
}
