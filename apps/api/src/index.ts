import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { closeDeps, createDeps } from "./deps.js";

const config = loadConfig();
const deps = createDeps(config);
const server = createApp(deps).listen(config.API_PORT, () => {
  deps.logger.info(`API listening on http://localhost:${config.API_PORT}`);
});

// Finish in-flight requests, then close the pool and Redis, on Ctrl-C or a container stop.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    deps.logger.info({ signal }, "shutting down");
    server.close(() => {
      void closeDeps(deps).then(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
