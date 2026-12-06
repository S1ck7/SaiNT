import { pruneSessions } from "./pruneSessions";

const ledgerPath = process.argv[2];
if (!ledgerPath) throw new Error("The ledger file path is required");

const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
const removed = pruneSessions(ledgerPath, yesterday);
console.log(`Removed ${removed} expired sessions without ledger proofs.`);
