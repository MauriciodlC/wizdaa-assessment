import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { Router, type Request } from "express";
import { z } from "zod";
import type { Auth } from "./auth.js";
import { withTransaction } from "./database.js";

const MAX_SEATS = 1_000_000;
const MAX_IDEMPOTENCY_KEY_LENGTH = 200;

const reserveBody = z.object({
  seats: z.int().positive().max(MAX_SEATS),
});

interface ReservationResponse {
  id: string;
  eventId: string;
  seats: number;
  status: "active" | "cancelled";
}

interface StoredReservation {
  statusCode: 200 | 201;
  reservation: ReservationResponse;
}

class ReservationRequestError extends Error {
  constructor(
    readonly statusCode: 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "ReservationRequestError";
  }
}

export function createReservationRouter(db: DatabaseSync, auth: Auth): Router {
  const router = Router();

  router.post("/events/:eventId/reservations", auth.authenticate, (req, res) => {
    const user = req.user;
    const eventId = req.params.eventId;
    const idempotencyKey = readIdempotencyKey(req);
    const parsed = reserveBody.safeParse(req.body);

    if (user === undefined) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    if (typeof eventId !== "string" || eventId.length === 0 || idempotencyKey === null || !parsed.success) {
      res.status(400).json({ error: "Invalid input" });
      return;
    }

    try {
      const result = withTransaction(db, (connection) =>
        reserve(connection, {
          userId: user.id,
          eventId,
          seats: parsed.data.seats,
          idempotencyKey,
        }),
      );
      res.status(result.statusCode).json(result.reservation);
    } catch (error) {
      if (error instanceof ReservationRequestError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      throw error;
    }
  });

  router.get("/me/reservations", auth.authenticate, (req, res) => {
    const user = req.user;
    if (user === undefined) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const rows = db
      .prepare(
        `SELECT id, event_id AS eventId, seats, status
         FROM reservations
         WHERE user_id = ?
         ORDER BY created_at, id`,
      )
      .all(user.id);
    res.json(rows.map(toReservation));
  });

  router.delete("/reservations/:reservationId", auth.authenticate, (req, res) => {
    const user = req.user;
    const reservationId = req.params.reservationId;
    if (user === undefined) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    if (typeof reservationId !== "string" || reservationId.length === 0) {
      res.status(404).json({ error: "Reservation not found" });
      return;
    }

    try {
      const reservation = withTransaction(db, (connection) =>
        cancelReservation(connection, user.id, reservationId),
      );
      res.json(reservation);
    } catch (error) {
      if (error instanceof ReservationRequestError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      throw error;
    }
  });

  return router;
}

function reserve(
  db: DatabaseSync,
  input: { userId: string; eventId: string; seats: number; idempotencyKey: string },
): StoredReservation {
  const existing = db
    .prepare(
      `SELECT id, event_id AS eventId, seats, status
       FROM reservations
       WHERE user_id = ? AND idempotency_key = ?`,
    )
    .get(input.userId, input.idempotencyKey);
  if (existing !== undefined) {
    const reservation = toReservation(existing);
    if (reservation.eventId !== input.eventId || reservation.seats !== input.seats) {
      throw new ReservationRequestError(409, "Idempotency key already used");
    }
    return { statusCode: 200, reservation };
  }

  const availability = db
    .prepare(
      `SELECT available_seats AS available
       FROM event_availability
       WHERE event_id = ?`,
    )
    .get(input.eventId);
  const available = availability?.available;
  if (availability === undefined || typeof available !== "number") {
    throw new ReservationRequestError(404, "Event not found");
  }
  if (input.seats > available) {
    throw new ReservationRequestError(409, "Not enough seats");
  }

  const id = randomUUID();
  db.prepare(
    `INSERT INTO reservations
       (id, user_id, event_id, seats, idempotency_key, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?)`,
  ).run(id, input.userId, input.eventId, input.seats, input.idempotencyKey, new Date().toISOString());

  return {
    statusCode: 201,
    reservation: {
      id,
      eventId: input.eventId,
      seats: input.seats,
      status: "active",
    },
  };
}

function cancelReservation(db: DatabaseSync, userId: string, reservationId: string): ReservationResponse {
  const existing = db
    .prepare(
      `SELECT id, event_id AS eventId, seats, status
       FROM reservations
       WHERE id = ? AND user_id = ?`,
    )
    .get(reservationId, userId);
  if (existing === undefined) {
    throw new ReservationRequestError(404, "Reservation not found");
  }

  const reservation = toReservation(existing);
  if (reservation.status === "cancelled") {
    return reservation;
  }

  db.prepare(
    `UPDATE reservations
     SET status = 'cancelled'
     WHERE id = ? AND user_id = ? AND status = 'active'`,
  ).run(reservationId, userId);

  const updated = db
    .prepare(
      `SELECT id, event_id AS eventId, seats, status
       FROM reservations
       WHERE id = ? AND user_id = ?`,
    )
    .get(reservationId, userId);
  if (updated === undefined) {
    throw new ReservationRequestError(404, "Reservation not found");
  }

  const cancelled = toReservation(updated);
  if (cancelled.status !== "cancelled") {
    throw new Error("Reservation cancellation did not persist");
  }
  return cancelled;
}

function readIdempotencyKey(req: Request): string | null {
  const header = req.get("Idempotency-Key") ?? req.get("Idempotencykey");
  if (header === undefined) {
    return null;
  }

  const key = header.trim();
  if (key.length === 0 || key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return null;
  }
  return key;
}

function toReservation(row: Record<string, SQLOutputValue>): ReservationResponse {
  const { id, eventId, seats, status } = row;
  if (
    typeof id !== "string" ||
    typeof eventId !== "string" ||
    typeof seats !== "number" ||
    (status !== "active" && status !== "cancelled")
  ) {
    throw new Error("Unexpected reservation row");
  }

  return { id, eventId, seats, status };
}
