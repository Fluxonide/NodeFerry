import { run } from "./bot/bot.js";

console.info("INFO  Starting NodeFerry");
run().catch((err) => {
  console.error(`ERROR Bot stopped · ${err?.message ?? err}`);
  process.exit(1);
});
