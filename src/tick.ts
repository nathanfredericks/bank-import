import { bankSchema, postLocal, socket } from "./ipc.ts";
import { questradeDue } from "./schedule.ts";

const bank = bankSchema.parse(process.argv[2]);

if (bank === "questrade" && !questradeDue(new Date())) process.exit(0);
await postLocal(socket(bank), "/schedule", null);
