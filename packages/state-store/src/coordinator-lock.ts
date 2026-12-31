import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";

// A dedicated sidecar avoids holding the application database's writer lock.
// SQLite releases the OS lock on process death. All local coordinators must
// use the same canonical state file path.
export class CoordinatorLock {
  private connection?: DatabaseSync;
  constructor(private readonly stateFile: string) {}

  acquire = async () => {
    if (this.connection) return false;
    const db = new DatabaseSync(resolve(this.stateFile) + ".coordinator-lock");
    try {
      db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
      this.connection = db;
      return true;
    } catch (error) {
      db.close();
      if ((error as { errcode?: number }).errcode === 5) return false;
      throw error;
    }
  };

  owns = () => this.connection?.isTransaction === true;
  release() {
    this.connection?.close();
    this.connection = undefined;
  }
}
