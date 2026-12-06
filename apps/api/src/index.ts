import { buildServer } from "./server";

const app = buildServer({ logger: true }, process.env.HP_LEDGER_PATH ?? "ledger.sqlite");

await app.listen({ host: "127.0.0.1", port: 3001 });
