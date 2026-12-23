import { SqliteDeliveryJournal } from "../../src/ingress/journal.ts";

/**
 * A child process that opens the journal file it is told to at the moment it
 * is told to, so several of them can meet on one brand-new file. It holds the
 * file open until its next message, as a receiver and a worker would.
 */
let journal: SqliteDeliveryJournal | undefined;
const reply = (message: object): void => {
  process.send?.(message);
};

process.on("message", (message: { location: string; at: number } | null) => {
  journal?.close();
  journal = undefined;
  if (message === null) {
    process.disconnect?.();
    return;
  }
  while (Date.now() < message.at) {
    // Spin: a timer would wake the processes too far apart to collide.
  }
  try {
    journal = new SqliteDeliveryJournal(message.location);
    reply({ error: null });
  } catch (error) {
    reply({ error: String(error) });
  }
});
reply({ ready: true });
