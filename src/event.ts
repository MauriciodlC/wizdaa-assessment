import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { Router } from "express";
import { z } from "zod";
import type { Auth } from "./auth.js";
import { withTransaction } from "./database.js";

const MAX_CAPACITY = 1_000_000;
const UTC_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/;

const createEventBody = z.object({
  date: z.string().refine(isFutureUtcDate),
  capacity: z.int().positive().max(MAX_CAPACITY),
});

const eventColumns = `
  events.id AS id,
  events.date AS date,
  event_availability.capacity AS capacity,
  event_availability.available_seats AS available
`;

interface EventResponse {
  id: string;
  date: string;
  capacity: number;
  available: number;
}

export function createEventRouter(db: DatabaseSync, auth: Auth): Router {
  const router = Router();
  const insertEvent = db.prepare(
    "INSERT INTO events (id, date, capacity) VALUES (?, ?, ?)",
  );
  const listEvents = db.prepare(`
    SELECT ${eventColumns}
    FROM event_availability
    JOIN events ON events.id = event_availability.event_id
    ORDER BY events.date, events.id
  `);
  const findEvent = db.prepare(`
    SELECT ${eventColumns}
    FROM event_availability
    JOIN events ON events.id = event_availability.event_id
    WHERE events.id = ?
  `);

  router.get("/events", (_req, res) => {
    res.json(listEvents.all().map(toEvent));
  });

  router.post("/events", auth.authenticate, auth.requireAdmin, (req, res) => {
    const parsed = createEventBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid input" });
      return;
    }

    const created = withTransaction(db, () => {
      const id = randomUUID();
      insertEvent.run(id, parsed.data.date, parsed.data.capacity);

      const row = findEvent.get(id);
      if (row === undefined) {
        throw new Error("Created event could not be loaded");
      }
      return toEvent(row);
    });

    res.status(201).json(created);
  });

  return router;
}

function isFutureUtcDate(value: string): boolean {
  const match = UTC_DATE_TIME.exec(value);
  if (match === null) {
    return false;
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) {
    return false;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() + 1 === month &&
    parsed.getUTCDate() === day &&
    parsed.getUTCHours() === hour &&
    parsed.getUTCMinutes() === minute &&
    parsed.getUTCSeconds() === second
  );
}

function toEvent(row: Record<string, SQLOutputValue>): EventResponse {
  const { id, date, capacity, available } = row;
  if (
    typeof id !== "string" ||
    typeof date !== "string" ||
    typeof capacity !== "number" ||
    typeof available !== "number"
  ) {
    throw new Error("Unexpected event row");
  }

  return { id, date, capacity, available };
}
