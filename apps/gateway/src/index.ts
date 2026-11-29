import { loadConfig } from "./config.js";
import { createGateway } from "./server.js";

const config = loadConfig();
let closing = false;
let gateway: Awaited<ReturnType<typeof createGateway>> | undefined;

async function close(): Promise<void> {
  if (closing || gateway === undefined) return;
  closing = true;
  await gateway.close();
}

gateway = await createGateway(config, {
  onShutdown: () => {
    void close().finally(() => process.exit(0));
  },
});

process.once("SIGINT", () => void close().finally(() => process.exit(0)));
process.once("SIGTERM", () => void close().finally(() => process.exit(0)));

await gateway.start();
process.stdout.write(`Codex Remote Personal Gateway listening on http://${config.host}:${config.port}\n`);
process.stdout.write("Control token loaded from the private gateway data directory or environment.\n");

