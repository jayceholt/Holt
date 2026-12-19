import { DatabaseSync } from "node:sqlite";
import { SqliteRouteTableStore } from "./route-table-store.js";
import { SqliteTaskLedgerStore } from "./task-ledger-store.js";
import { SqliteMailboxStore } from "./mailbox-store.js";

export class HoltStateStore {
  readonly db: DatabaseSync;
  readonly routes: SqliteRouteTableStore;
  readonly tasks: SqliteTaskLedgerStore;
  readonly mailbox: SqliteMailboxStore;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.routes = new SqliteRouteTableStore(db);
    this.tasks = new SqliteTaskLedgerStore(db);
    this.mailbox = new SqliteMailboxStore(db);
  }

  static open(dbFilePath: string): HoltStateStore {
    const db = new DatabaseSync(dbFilePath);
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
      const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
      const missing = ["route_entries", "task_ledger", "mailbox_events"].filter(
        (name) => !table.get(name),
      );
      if (missing.length) {
        throw new Error(`Holt database missing required tables: ${missing.join(", ")}. Run initDataDir first.`);
      }
      return new HoltStateStore(db);
    } catch (err) {
      db.close();
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }
}
