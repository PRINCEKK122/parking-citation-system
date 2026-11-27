import { createGateway } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig();
const log = (msg: string, extra?: object) =>
  console.info(JSON.stringify({ service: "gateway", msg, ...extra }));
const gateway = createGateway({ config, log });
const server = gateway.app.listen(config.GATEWAY_PORT, () => {
  log(`Simulated gateway listening on http://localhost:${config.GATEWAY_PORT}`, {
    faultRate: config.GATEWAY_FAULT_RATE,
    seed: config.GATEWAY_SEED,
  });
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    gateway.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  });
}
