'use strict';

// Persistence. The gateway keeps its working state in memory and, when a store
// is configured, writes every changed record through to it. A store is any
// object with:
//   load()         -> iterable of [collection, id, record], in insertion order
//   write(changes) -> atomically applies [[collection, id, record | null], …]
//                     (null deletes the record) and throws if it cannot
//   close()
// Records are plain JSON values.

const fs = require('fs');

// Stores records in a SQLite file using Node's built-in driver (Node.js
// 22.13 or later). The file is locked for as long as it is open because two
// gateways with separate in-memory state must not share it.
class SqliteStore {
  constructor(file) {
    if (typeof file !== 'string' || !file) throw new Error('The database path must be a non-empty string.');
    let DatabaseSync;
    try {
      ({ DatabaseSync } = require('node:sqlite'));
    } catch {
      throw new Error('SQLite persistence requires Node.js 22.13 or later.');
    }
    // Create the file first so that only the owner can read it. Opening and
    // closing an existing SQLite file can release this process's advisory locks.
    if (file !== ':memory:') {
      try {
        fs.closeSync(fs.openSync(file, 'wx', 0o600));
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        if (fs.statSync(file).isFile()) fs.chmodSync(file, 0o600);
      }
    }
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(`
        PRAGMA locking_mode = EXCLUSIVE;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS records (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          collection TEXT NOT NULL,
          id TEXT NOT NULL,
          data TEXT NOT NULL,
          UNIQUE (collection, id)
        );
        COMMIT;
      `);
    } catch (err) {
      this.db.close();
      if (/locked|busy/i.test(err.message)) throw new Error('The database is in use by another process.');
      throw err;
    }
    // Updating a record keeps its seq, and with it the insertion order.
    this.upsert = this.db.prepare(`
      INSERT INTO records (collection, id, data) VALUES (?, ?, ?)
      ON CONFLICT (collection, id) DO UPDATE SET data = excluded.data`);
    this.remove = this.db.prepare('DELETE FROM records WHERE collection = ? AND id = ?');
  }

  load() {
    return this.db.prepare('SELECT collection, id, data FROM records ORDER BY seq').all()
      .map(({ collection, id, data }) => [collection, id, JSON.parse(data)]);
  }

  write(changes) {
    this.db.exec('BEGIN');
    try {
      for (const [collection, id, record] of changes) {
        if (record === null) this.remove.run(collection, id);
        else this.upsert.run(collection, id, JSON.stringify(record));
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // SQLite may already have rolled back; report the original error.
      }
      throw err;
    }
  }

  close() {
    this.db.close();
  }
}

module.exports = { SqliteStore };
