import { SqliteIngressCompletionStore } from "./ingress-completion-store.js";
import { SqliteStreamClock } from "./stream-clock.js";
import { SqliteControlCommandStore } from "./control-command-store.js";
import { SqliteControlResultStore } from "./control-result-store.js";
import { SqliteWorkerReceiptStore } from "./worker-receipt-store.js";
import { SqliteWorkerRunStore } from "./worker-run-store.js";
import { SqliteApprovalExecutionStore } from "./approval-execution.js";
import { SqliteApprovalStore } from "./approval-store.js";
import { SqliteCoordinatorStore } from "./coordinator-store.js";
import { SqliteCardRoutingStore } from "./card-routing-store.js";
import { SqliteIngressCardHandoff } from "./ingress-card-handoff.js";
import { SqliteWorkerCheckpointStore, SqliteCardInboxStore } from "./card-inbox-store.js";
import { SqliteTaskCardStore } from "./task-card-store.js";
import { DatabaseSync } from "node:sqlite";
import { SqliteRouteTableStore } from "./route-table-store.js";
import { SqliteTaskLedgerStore } from "./task-ledger-store.js";
import { SqliteMailboxStore } from "./mailbox-store.js";
import { SqliteTriggerStore } from "./trigger-store.js";
import { SqliteIngressInboxStore } from "./ingress-inbox-store.js";
import { verifySchema } from "./sqlite.js";

export class HoltStateStore {
  readonly db: DatabaseSync;
  readonly controlResults: SqliteControlResultStore;
  readonly ingressCompletion: SqliteIngressCompletionStore;
  readonly controlCommands: SqliteControlCommandStore;
  readonly streamClock: SqliteStreamClock;
  readonly workerRuns: SqliteWorkerRunStore;
  readonly workerReceipts: SqliteWorkerReceiptStore;
  readonly approvals: SqliteApprovalStore;
  readonly approvalExecution: SqliteApprovalExecutionStore;
  readonly routes: SqliteRouteTableStore;
  readonly tasks: SqliteTaskLedgerStore;
  readonly coordinator: SqliteCoordinatorStore;
  readonly cards: SqliteTaskCardStore;
  readonly mailbox: SqliteMailboxStore;
  readonly ingressInbox: SqliteIngressInboxStore;
  readonly triggers: SqliteTriggerStore;
  readonly workerCheckpoints: SqliteWorkerCheckpointStore;
  readonly cardInbox: SqliteCardInboxStore;
  readonly cardRouting: SqliteCardRoutingStore;
  readonly cardHandoff: SqliteIngressCardHandoff;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.controlResults = new SqliteControlResultStore(db);
    this.ingressCompletion = new SqliteIngressCompletionStore(db, this.controlResults);
    this.controlCommands = new SqliteControlCommandStore(db);
    this.streamClock = new SqliteStreamClock(db);
    this.workerRuns = new SqliteWorkerRunStore(db);
    this.workerReceipts = new SqliteWorkerReceiptStore(db);
    this.approvals = new SqliteApprovalStore(db);
    this.approvalExecution = new SqliteApprovalExecutionStore(db);
    this.routes = new SqliteRouteTableStore(db);
    this.tasks = new SqliteTaskLedgerStore(db);
    this.coordinator = new SqliteCoordinatorStore(db);
    this.cards = new SqliteTaskCardStore(db);
    this.mailbox = new SqliteMailboxStore(db);
    this.ingressInbox = new SqliteIngressInboxStore(db);
    this.triggers = new SqliteTriggerStore(db, this.ingressInbox);
    this.workerCheckpoints = new SqliteWorkerCheckpointStore(db);
    this.cardInbox = new SqliteCardInboxStore(db);
    this.cardRouting = new SqliteCardRoutingStore(db);
    this.cardHandoff = new SqliteIngressCardHandoff(db);
  }

  static open(dbFilePath: string): HoltStateStore {
    const db = new DatabaseSync(dbFilePath);
    try {
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
      if (db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode !== "wal" ||
          db.prepare("PRAGMA foreign_keys").get()?.foreign_keys !== 1 ||
          db.prepare("PRAGMA busy_timeout").get()?.timeout !== 5000) {
        throw new Error("SQLite requires WAL, foreign_keys and a 5000 ms busy_timeout");
      }
      verifySchema(db);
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
