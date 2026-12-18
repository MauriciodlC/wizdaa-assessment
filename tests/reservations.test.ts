import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import express from "express";
import type { DatabaseSync } from "node:sqlite";
import request from "supertest";
import type { Auth } from "../src/auth.js";
import { createAuth } from "../src/auth.js";
import type { AppContext } from "../src/app.js";
import { createApp } from "../src/app.js";
import { DEFAULT_DATABASE_PATH, openDatabase, withTransaction } from "../src/database.js";

interface EventBody {
  id: string;
  date: string;
  capacity: number;
  available: number;
}

interface ReservationBody {
  id: string;
  eventId: string;
  seats: number;
  status: "active" | "cancelled";
}

function withTempDatabase(run: (db: DatabaseSync) => void): void {
  const directory = mkdtempSync(path.join(tmpdir(), "wizdaa-"));
  const db = openDatabase(path.join(directory, "events.sqlite"));
  try {
    run(db);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function insertEvent(db: DatabaseSync, id: string, capacity = 10): void {
  db.prepare("INSERT INTO events (id, date, capacity) VALUES (?, ?, ?)").run(
    id,
    "2026-06-01",
    capacity,
  );
}

async function withApp(
  run: (ctx: AppContext & { app: ReturnType<typeof createApp> }) => Promise<void>,
): Promise<void> {
  const directory = mkdtempSync(path.join(tmpdir(), "wizdaa-"));
  const db = openDatabase(path.join(directory, "events.sqlite"));
  const auth = createAuth();
  const app = createApp({ db, auth });
  try {
    await run({ app, db, auth });
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function tokenFor(auth: Auth, userId: string): string {
  const credential = auth.credentials.find((item) => item.user.id === userId);
  assert.ok(credential);
  return credential.token;
}

function bearer(token: string): string {
  return `Bearer ${token}`;
}

async function createEvent(
  app: ReturnType<typeof createApp>,
  token: string,
  input: { date: string; capacity: number },
): Promise<EventBody> {
  const response = await request(app)
    .post("/events")
    .set("Authorization", bearer(token))
    .send(input);

  assert.equal(response.status, 201);
  assert.equal(response.body.date, input.date);
  assert.equal(response.body.capacity, input.capacity);
  assert.equal(response.body.available, input.capacity);
  assert.match(response.body.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  return response.body as EventBody;
}

describe("database", () => {
  it("uses events.sqlite unless a path is provided", () => {
    assert.equal(DEFAULT_DATABASE_PATH, "events.sqlite");
  });

  it("enables foreign keys and busy timeout", () => {
    withTempDatabase((db) => {
      const foreignKeys = db.prepare("PRAGMA foreign_keys").get();
      const busyTimeout = db.prepare("PRAGMA busy_timeout").get();

      assert.equal(foreignKeys?.foreign_keys, 1);
      assert.equal(busyTimeout?.timeout, 3000);
    });
  });

  it("indexes active reservations by event and reports remaining seats", () => {
    withTempDatabase((db) => {
      insertEvent(db, "concert", 10);
      const insert = db.prepare(
        `INSERT INTO reservations
           (id, user_id, event_id, seats, idempotency_key, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      insert.run("r1", "alice", "concert", 3, "alice-1", "active", "2026-06-01T00:00:00.000Z");
      insert.run("r2", "bob", "concert", 2, "bob-1", "active", "2026-06-01T00:00:01.000Z");
      insert.run("r3", "alice", "concert", 4, "alice-2", "cancelled", "2026-06-01T00:00:02.000Z");

      const index = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'reservations_active_event_id'",
        )
        .get();
      const availability = db
        .prepare(
          "SELECT capacity, available_seats FROM event_availability WHERE event_id = ?",
        )
        .get("concert");

      assert.equal(typeof index?.sql, "string");
      assert.match(String(index?.sql), /event_id/i);
      assert.match(String(index?.sql), /status\s*=\s*'active'/i);
      assert.equal(availability?.capacity, 10);
      assert.equal(availability?.available_seats, 5);
    });
  });

  it("rolls back a transaction when work throws", () => {
    withTempDatabase((db) => {
      insertEvent(db, "concert");

      assert.throws(() => {
        withTransaction(db, (transaction) => {
          transaction
            .prepare(
              `INSERT INTO reservations
                 (id, user_id, event_id, seats, idempotency_key, created_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run("r1", "alice", "concert", 1, "alice-1", "2026-06-01T00:00:00.000Z");
          throw new Error("fail");
        });
      }, /fail/);

      const count = db.prepare("SELECT COUNT(*) AS count FROM reservations").get();
      assert.equal(count?.count, 0);
    });
  });

  it("commits a successful transaction", () => {
    withTempDatabase((db) => {
      withTransaction(db, (transaction) => {
        insertEvent(transaction, "concert", 4);
      });

      const event = db.prepare("SELECT capacity FROM events WHERE id = ?").get("concert");
      assert.equal(event?.capacity, 4);
    });
  });

  it("rejects reservations that break foreign keys or status rules", () => {
    withTempDatabase((db) => {
      insertEvent(db, "concert");

      assert.throws(() => {
        db.prepare(
          `INSERT INTO reservations
             (id, user_id, event_id, seats, idempotency_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run("missing", "alice", "missing-event", 1, "k1", "2026-06-01T00:00:00.000Z");
      });

      assert.throws(() => {
        db.prepare(
          `INSERT INTO reservations
             (id, user_id, event_id, seats, idempotency_key, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run("bad-status", "alice", "concert", 1, "k2", "pending", "2026-06-01T00:00:00.000Z");
      });

      assert.throws(() => {
        insertEvent(db, "empty", 0);
      });

      const insert = db.prepare(
        `INSERT INTO reservations
           (id, user_id, event_id, seats, idempotency_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      insert.run("r1", "alice", "concert", 1, "same-key", "2026-06-01T00:00:00.000Z");
      insert.run("r2", "bob", "concert", 1, "same-key", "2026-06-01T00:00:00.000Z");
      assert.throws(() => {
        insert.run("r3", "alice", "concert", 1, "same-key", "2026-06-01T00:00:01.000Z");
      });
    });
  });
});

describe("authentication middleware", () => {
  it("does not print tokens when auth is created", () => {
    const originalLog = console.log;
    const lines: string[] = [];
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };

    try {
      createAuth();
    } finally {
      console.log = originalLog;
    }

    assert.deepEqual(lines, []);
  });

  it("returns 401 from admin middleware when the request is anonymous", async () => {
    const auth = createAuth();
    const app = express();
    app.get("/admin", auth.requireAdmin, (_req, res) => {
      res.json({ ok: true });
    });

    const response = await request(app).get("/admin");
    assert.equal(response.status, 401);
    assert.deepEqual(response.body, { error: "Unauthorized" });
  });
});

describe("HTTP API", () => {
  it("GET /health returns okay", async () => {
    await withApp(async ({ app }) => {
      const response = await request(app).get("/health");

      assert.equal(response.status, 200);
      assert.deepEqual(response.body, { status: "okay" });
    });
  });

  it("creates events for an admin and lists them publicly by date", async () => {
    await withApp(async ({ app, auth }) => {
      const admin = tokenFor(auth, "admin");
      const later = await createEvent(app, admin, {
        date: "2099-10-01T18:00:00Z",
        capacity: 8,
      });
      const earlier = await createEvent(app, admin, {
        date: "2099-09-01T18:00:00Z",
        capacity: 5,
      });

      const anonymous = await request(app).post("/events").send({
        date: "2099-11-01T18:00:00Z",
        capacity: 5,
      });
      const alice = await request(app)
        .post("/events")
        .set("Authorization", bearer(tokenFor(auth, "alice")))
        .send({ date: "2099-11-01T18:00:00Z", capacity: 5 });
      const invalidToken = await request(app)
        .post("/events")
        .set("Authorization", "Bearer not-a-token")
        .send({ date: "2099-11-01T18:00:00Z", capacity: 5 });
      const past = await request(app)
        .post("/events")
        .set("Authorization", bearer(admin))
        .send({ date: "2000-01-01T00:00:00Z", capacity: 5 });
      const offset = await request(app)
        .post("/events")
        .set("Authorization", bearer(admin))
        .send({ date: "2099-09-01T18:00:00-05:00", capacity: 5 });
      const huge = await request(app)
        .post("/events")
        .set("Authorization", bearer(admin))
        .send({ date: "2099-09-01T18:00:00Z", capacity: 1_000_001 });
      const listed = await request(app).get("/events");

      assert.equal(anonymous.status, 401);
      assert.deepEqual(anonymous.body, { error: "Unauthorized" });
      assert.equal(alice.status, 403);
      assert.deepEqual(alice.body, { error: "Forbidden" });
      assert.equal(invalidToken.status, 401);
      assert.deepEqual(invalidToken.body, { error: "Unauthorized" });
      assert.equal(past.status, 400);
      assert.deepEqual(past.body, { error: "Invalid input" });
      assert.equal(offset.status, 400);
      assert.deepEqual(offset.body, { error: "Invalid input" });
      assert.equal(huge.status, 400);
      assert.deepEqual(huge.body, { error: "Invalid input" });
      assert.equal(listed.status, 200);
      assert.deepEqual(listed.body, [earlier, later]);
    });
  });

  it("reserves seats for the token user and does not book them twice", async () => {
    await withApp(async ({ app, auth, db }) => {
      const admin = tokenFor(auth, "admin");
      const alice = tokenFor(auth, "alice");
      const event = await createEvent(app, admin, {
        date: "2099-09-01T18:00:00Z",
        capacity: 5,
      });

      const created = await request(app)
        .post(`/events/${event.id}/reservations`)
        .set("Authorization", bearer(alice))
        .set("Idempotency-Key", "alice-concert")
        .send({ seats: 3, userId: "admin", role: "admin" });
      const beforeReplay = await request(app).get("/events");
      const replay = await request(app)
        .post(`/events/${event.id}/reservations`)
        .set("Authorization", bearer(alice))
        .set("Idempotency-Key", "alice-concert")
        .send({ seats: 3 });
      const afterReplay = await request(app).get("/events");
      const mine = await request(app)
        .get("/me/reservations")
        .set("Authorization", bearer(alice));
      const adminList = await request(app)
        .get("/me/reservations")
        .set("Authorization", bearer(admin));
      const stored = db
        .prepare("SELECT user_id, seats, status FROM reservations WHERE id = ?")
        .get(created.body.id);

      const reservation: ReservationBody = {
        id: created.body.id,
        eventId: event.id,
        seats: 3,
        status: "active",
      };

      assert.equal(created.status, 201);
      assert.deepEqual(created.body, reservation);
      assert.equal(replay.status, 200);
      assert.deepEqual(replay.body, reservation);
      assert.deepEqual(beforeReplay.body, [{ ...event, available: 2 }]);
      assert.deepEqual(afterReplay.body, [{ ...event, available: 2 }]);
      assert.deepEqual(mine.body, [reservation]);
      assert.deepEqual(adminList.body, []);
      assert.equal(stored?.user_id, "alice");
      assert.equal(stored?.seats, 3);
      assert.equal(stored?.status, "active");
    });
  });

  it("rejects bad reservation requests, unknown events, key reuse, and overbooking", async () => {
    await withApp(async ({ app, auth }) => {
      const admin = tokenFor(auth, "admin");
      const alice = tokenFor(auth, "alice");
      const bob = tokenFor(auth, "bob");
      const first = await createEvent(app, admin, {
        date: "2099-09-01T18:00:00Z",
        capacity: 4,
      });
      const second = await createEvent(app, admin, {
        date: "2099-10-01T18:00:00Z",
        capacity: 4,
      });

      const anonymous = await request(app)
        .post(`/events/${first.id}/reservations`)
        .set("Idempotency-Key", "missing-auth")
        .send({ seats: 1 });
      const invalidToken = await request(app)
        .post(`/events/${first.id}/reservations`)
        .set("Authorization", "Bearer not-a-token")
        .set("Idempotency-Key", "bad-token")
        .send({ seats: 1 });
      const missingKey = await request(app)
        .post(`/events/${first.id}/reservations`)
        .set("Authorization", bearer(alice))
        .send({ seats: 1 });
      const zeroSeats = await request(app)
        .post(`/events/${first.id}/reservations`)
        .set("Authorization", bearer(alice))
        .set("Idempotency-Key", "zero")
        .send({ seats: 0 });
      const fractional = await request(app)
        .post(`/events/${first.id}/reservations`)
        .set("Authorization", bearer(alice))
        .set("Idempotency-Key", "fraction")
        .send({ seats: 1.5 });
      const missingEvent = await request(app)
        .post("/events/missing-event/reservations")
        .set("Authorization", bearer(alice))
        .set("Idempotency-Key", "missing-event")
        .send({ seats: 1 });
      const booked = await request(app)
        .post(`/events/${first.id}/reservations`)
        .set("Authorization", bearer(alice))
        .set("Idempotency-Key", "shared-key")
        .send({ seats: 3 });
      const changedSeats = await request(app)
        .post(`/events/${first.id}/reservations`)
        .set("Authorization", bearer(alice))
        .set("Idempotency-Key", "shared-key")
        .send({ seats: 1 });
      const otherEvent = await request(app)
        .post(`/events/${second.id}/reservations`)
        .set("Authorization", bearer(alice))
        .set("Idempotency-Key", "shared-key")
        .send({ seats: 3 });
      const otherUser = await request(app)
        .post(`/events/${first.id}/reservations`)
        .set("Authorization", bearer(bob))
        .set("Idempotency-Key", "shared-key")
        .send({ seats: 1 });
      const overbooked = await request(app)
        .post(`/events/${first.id}/reservations`)
        .set("Authorization", bearer(bob))
        .set("Idempotency-Key", "bob-extra")
        .send({ seats: 1 });
      const listed = await request(app).get("/events");
      const aliceReservations = await request(app)
        .get("/me/reservations")
        .set("Authorization", bearer(alice));

      assert.equal(anonymous.status, 401);
      assert.deepEqual(anonymous.body, { error: "Unauthorized" });
      assert.equal(invalidToken.status, 401);
      assert.deepEqual(invalidToken.body, { error: "Unauthorized" });
      assert.equal(missingKey.status, 400);
      assert.deepEqual(missingKey.body, { error: "Invalid input" });
      assert.equal(zeroSeats.status, 400);
      assert.deepEqual(zeroSeats.body, { error: "Invalid input" });
      assert.equal(fractional.status, 400);
      assert.deepEqual(fractional.body, { error: "Invalid input" });
      assert.equal(missingEvent.status, 404);
      assert.deepEqual(missingEvent.body, { error: "Event not found" });
      assert.equal(booked.status, 201);
      assert.deepEqual(booked.body, {
        id: booked.body.id,
        eventId: first.id,
        seats: 3,
        status: "active",
      });
      assert.equal(changedSeats.status, 409);
      assert.deepEqual(changedSeats.body, { error: "Idempotency key already used" });
      assert.equal(otherEvent.status, 409);
      assert.deepEqual(otherEvent.body, { error: "Idempotency key already used" });
      assert.equal(otherUser.status, 201);
      assert.deepEqual(otherUser.body, {
        id: otherUser.body.id,
        eventId: first.id,
        seats: 1,
        status: "active",
      });
      assert.equal(overbooked.status, 409);
      assert.deepEqual(overbooked.body, { error: "Not enough seats" });
      assert.deepEqual(listed.body, [
        { ...first, available: 0 },
        { ...second, available: 4 },
      ]);
      assert.deepEqual(aliceReservations.body, [
        { id: booked.body.id, eventId: first.id, seats: 3, status: "active" },
      ]);
    });
  });

  it("returns cancelled seats to availability and keeps the cancellation idempotent", async () => {
    await withApp(async ({ app, auth }) => {
      const admin = tokenFor(auth, "admin");
      const alice = tokenFor(auth, "alice");
      const bob = tokenFor(auth, "bob");
      const earlier = await createEvent(app, admin, {
        date: "2099-09-01T18:00:00Z",
        capacity: 10,
      });
      const later = await createEvent(app, admin, {
        date: "2099-10-01T18:00:00Z",
        capacity: 10,
      });

      const active = await request(app)
        .post(`/events/${earlier.id}/reservations`)
        .set("Authorization", bearer(alice))
        .set("Idempotency-Key", "alice-active")
        .send({ seats: 3 });
      const toCancel = await request(app)
        .post(`/events/${earlier.id}/reservations`)
        .set("Authorization", bearer(bob))
        .set("Idempotency-Key", "bob-cancel")
        .send({ seats: 4 });
      const held = await request(app).get("/events");

      const anonymous = await request(app).delete(`/reservations/${toCancel.body.id}`);
      const notOwner = await request(app)
        .delete(`/reservations/${toCancel.body.id}`)
        .set("Authorization", bearer(alice));
      const missing = await request(app)
        .delete("/reservations/missing-reservation")
        .set("Authorization", bearer(bob));
      const cancelled = await request(app)
        .delete(`/reservations/${toCancel.body.id}`)
        .set("Authorization", bearer(bob));
      const cancelledAgain = await request(app)
        .delete(`/reservations/${toCancel.body.id}`)
        .set("Authorization", bearer(bob));
      const replay = await request(app)
        .post(`/events/${earlier.id}/reservations`)
        .set("Authorization", bearer(bob))
        .set("Idempotency-Key", "bob-cancel")
        .send({ seats: 4 });
      const afterCancel = await request(app).get("/events");
      const mine = await request(app)
        .get("/me/reservations")
        .set("Authorization", bearer(alice));
      const bobs = await request(app)
        .get("/me/reservations")
        .set("Authorization", bearer(bob));
      const rebooked = await request(app)
        .post(`/events/${earlier.id}/reservations`)
        .set("Authorization", bearer(bob))
        .set("Idempotency-Key", "bob-rebook")
        .send({ seats: 7 });
      const filled = await request(app).get("/events");

      const activeReservation: ReservationBody = {
        id: active.body.id,
        eventId: earlier.id,
        seats: 3,
        status: "active",
      };
      const cancelledReservation: ReservationBody = {
        id: toCancel.body.id,
        eventId: earlier.id,
        seats: 4,
        status: "cancelled",
      };

      assert.equal(active.status, 201);
      assert.equal(toCancel.status, 201);
      assert.deepEqual(held.body, [
        { ...earlier, available: 3 },
        { ...later, available: 10 },
      ]);
      assert.equal(anonymous.status, 401);
      assert.deepEqual(anonymous.body, { error: "Unauthorized" });
      assert.equal(notOwner.status, 404);
      assert.deepEqual(notOwner.body, { error: "Reservation not found" });
      assert.equal(missing.status, 404);
      assert.deepEqual(missing.body, { error: "Reservation not found" });
      assert.equal(cancelled.status, 200);
      assert.deepEqual(cancelled.body, cancelledReservation);
      assert.equal(cancelledAgain.status, 200);
      assert.deepEqual(cancelledAgain.body, cancelledReservation);
      assert.equal(replay.status, 200);
      assert.deepEqual(replay.body, cancelledReservation);
      assert.deepEqual(afterCancel.body, [
        { ...earlier, available: 7 },
        { ...later, available: 10 },
      ]);
      assert.deepEqual(mine.body, [activeReservation]);
      assert.deepEqual(bobs.body, [cancelledReservation]);
      assert.equal(rebooked.status, 201);
      assert.deepEqual(rebooked.body, {
        id: rebooked.body.id,
        eventId: earlier.id,
        seats: 7,
        status: "active",
      });
      assert.deepEqual(filled.body, [
        { ...earlier, available: 0 },
        { ...later, available: 10 },
      ]);
    });
  });

  it("rejects malformed JSON, oversized bodies, and injection-shaped ids", async () => {
    await withApp(async ({ app, auth }) => {
      const admin = tokenFor(auth, "admin");
      const alice = tokenFor(auth, "alice");
      const event = await createEvent(app, admin, {
        date: "2099-09-01T18:00:00Z",
        capacity: 5,
      });
      const created = await request(app)
        .post(`/events/${event.id}/reservations`)
        .set("Authorization", bearer(alice))
        .set("Idempotency-Key", "alice-safe")
        .send({ seats: 2 });

      const malformed = await request(app)
        .post("/events")
        .set("Authorization", bearer(admin))
        .set("Content-Type", "application/json")
        .send('{"date":"2099-09-01T18:00:00Z",');
      const oversized = await request(app)
        .post("/events")
        .set("Authorization", bearer(admin))
        .set("Content-Type", "application/json")
        .send(`{"date":"2099-09-01T18:00:00Z","capacity":5,"note":"${"x".repeat(9000)}"}`);
      const injectedEvent = await request(app)
        .post("/events/missing'%20OR%201=1--/reservations")
        .set("Authorization", bearer(alice))
        .set("Idempotency-Key", "inject-event")
        .send({ seats: 1 });
      const injectedReservation = await request(app)
        .delete("/reservations/missing'%20OR%201=1--")
        .set("Authorization", bearer(alice));
      const anonymousList = await request(app).get("/me/reservations");
      const listed = await request(app).get("/events");
      const mine = await request(app)
        .get("/me/reservations")
        .set("Authorization", bearer(alice));

      assert.equal(created.status, 201);
      assert.equal(malformed.status, 400);
      assert.deepEqual(malformed.body, { error: "Invalid input" });
      assert.equal(JSON.stringify(malformed.body).includes("2099-09-01"), false);
      assert.equal(oversized.status, 413);
      assert.deepEqual(oversized.body, { error: "Payload too large" });
      assert.equal(JSON.stringify(oversized.body).includes("xxxx"), false);
      assert.equal(injectedEvent.status, 404);
      assert.deepEqual(injectedEvent.body, { error: "Event not found" });
      assert.equal(injectedReservation.status, 404);
      assert.deepEqual(injectedReservation.body, { error: "Reservation not found" });
      assert.equal(anonymousList.status, 401);
      assert.deepEqual(anonymousList.body, { error: "Unauthorized" });
      assert.deepEqual(listed.body, [{ ...event, available: 3 }]);
      assert.deepEqual(mine.body, [
        { id: created.body.id, eventId: event.id, seats: 2, status: "active" },
      ]);
    });
  });

  it("does not oversell the last seats across two database connections", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "wizdaa-"));
    const databasePath = path.join(directory, "events.sqlite");
    const auth = createAuth();
    const firstDb = openDatabase(databasePath);
    const secondDb = openDatabase(databasePath);
    const firstApp = createApp({ db: firstDb, auth });
    const secondApp = createApp({ db: secondDb, auth });

    try {
      const event = await createEvent(firstApp, tokenFor(auth, "admin"), {
        date: "2099-09-01T18:00:00Z",
        capacity: 1,
      });

      const [alice, bob] = await Promise.all([
        request(firstApp)
          .post(`/events/${event.id}/reservations`)
          .set("Authorization", bearer(tokenFor(auth, "alice")))
          .set("Idempotency-Key", "alice-last-seat")
          .send({ seats: 1 }),
        request(secondApp)
          .post(`/events/${event.id}/reservations`)
          .set("Authorization", bearer(tokenFor(auth, "bob")))
          .set("Idempotency-Key", "bob-last-seat")
          .send({ seats: 1 }),
      ]);

      const statuses = [alice.status, bob.status].sort((left, right) => left - right);
      const listed = await request(firstApp).get("/events");
      const reservedSeats = firstDb
        .prepare(
          "SELECT COALESCE(SUM(seats), 0) AS seats FROM reservations WHERE event_id = ? AND status = 'active'",
        )
        .get(event.id);

      assert.deepEqual(statuses, [201, 409]);
      assert.deepEqual(listed.body, [{ ...event, available: 0 }]);
      assert.equal(reservedSeats?.seats, 1);
    } finally {
      firstDb.close();
      secondDb.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
