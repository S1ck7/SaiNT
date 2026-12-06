import { buildServer } from "../apps/api/src/server";

const app = buildServer({}, ":memory:");
const addr = await app.listen({ host: "127.0.0.1", port: 0 });
process.stdout.write(`FLAGGED_API_READY ${addr}\n`);

const shutdown = async () => {
  await app.close();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
