import { DatabaseSync } from "node:sqlite";

/**
 * SQLite store for user upload counts and preferences.
 */
export class Store {
  /** @param {DatabaseSync} db */
  constructor(db) {
    this.db = db;
  }

  /**
   * Open the SQLite database and ensure the users table exists.
   * @param {string} [dbPath="data/bot.sqlite"]
   * @returns {Store}
   */
  static open(dbPath = "data/bot.sqlite") {
    const db = new DatabaseSync(dbPath);
    db.exec(
      "CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, total INTEGER DEFAULT 0, preview INTEGER DEFAULT 1, lang TEXT DEFAULT 'en')"
    );
    return new Store(db);
  }

  close() {
    this.db.close();
  }

  /**
   * Increment published upload count for a user.
   * @param {bigint | number} id
   */
  recordUpload(id) {
    this.db.prepare("UPDATE users SET total = total + 1 WHERE id = ?").run(Number(id));
  }

  /**
   * Read and optionally update user preferences.
   * @param {bigint | number} id
   * @param {string} [action=""]
   * @returns {{ total: number, preview: boolean, language: string }}
   */
  preferences(id, action = "") {
    const uid = Number(id);
    this.db.prepare("INSERT OR IGNORE INTO users(id) VALUES(?)").run(uid);
    if (action === "en" || action === "zh") {
      this.db.prepare("UPDATE users SET lang = ? WHERE id = ?").run(action, uid);
    } else if (action === "on" || action === "off") {
      this.db.prepare("UPDATE users SET preview = ? WHERE id = ?").run(action === "on" ? 1 : 0, uid);
    }
    const row = this.db.prepare("SELECT total, preview, lang FROM users WHERE id = ?").get(uid);
    return {
      total: Number(row.total),
      preview: Boolean(row.preview),
      language: String(row.lang),
    };
  }
}
