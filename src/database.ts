import { DatabaseSync } from "node:sqlite";

export const DEFAULT_DATABASE_PATH = "events.sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  capacity INTEGER NOT NULL CHECK (capacity > 0)
);

CREATE TABLE IF NOT EXISTS reservations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  event_id TEXT NOT NULL REFERENCES events (id),
  seats INTEGER NOT NULL CHECK (seats > 0),
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled')),
  created_at TEXT NOT NULL,
  UNIQUE (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS reservations_active_event_id
  ON reservations (event_id)
  WHERE status = 'active';

CREATE VIEW IF NOT EXISTS event_availability AS
SELECT
  events.id AS event_id,
  events.capacity AS capacity,
  events.capacity - COALESCE(SUM(reservations.seats), 0) AS available_seats
FROM events
LEFT JOIN reservations
  ON reservations.event_id = events.id
 AND reservations.status = 'active'
GROUP BY events.id, events.capacity;
`;

export function openDatabase(path = DEFAULT_DATABASE_PATH): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 3000");
  db.exec(SCHEMA);
  return db;
}

/**
 * Runs synchronous work in a BEGIN IMMEDIATE transaction.
 * Rolls back if work or COMMIT throws. Do not pass an async function.
 */
export function withTransaction<T>(db: DatabaseSync, work: (db: DatabaseSync) => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work(db);
    if (isPromise(result)) {
      throw new Error("withTransaction requires synchronous work");
    }
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Keep the original failure when the connection is already rolled back.
    }
    throw error;
  }
}

function isPromise(value: unknown): value is Promise<unknown> {
  return value instanceof Promise;
}
