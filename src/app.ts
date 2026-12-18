import type { DatabaseSync } from "node:sqlite";
import express, { type ErrorRequestHandler, type Express } from "express";
import helmet from "helmet";
import type { Auth } from "./auth.js";
import { createEventRouter } from "./event.js";
import { createReservationRouter } from "./reservation.js";

const errorHandler: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }

  const clientStatus = clientErrorStatus(err);
  if (clientStatus === 400) {
    res.status(400).json({ error: "Invalid input" });
    return;
  }
  if (clientStatus === 413) {
    res.status(413).json({ error: "Payload too large" });
    return;
  }

  console.error(err instanceof Error ? err.message : "Unexpected error");
  res.status(500).json({ error: "Internal Server Error" });
};

function clientErrorStatus(err: unknown): 400 | 413 | undefined {
  if (typeof err !== "object" || err === null) {
    return undefined;
  }

  const status = "status" in err ? err.status : "statusCode" in err ? err.statusCode : undefined;
  if (status === 400 || status === 413) {
    return status;
  }
  return undefined;
}

export interface AppContext {
  db: DatabaseSync;
  auth: Auth;
}

export function createApp(context: AppContext): Express {
  const app = express();

  app.use(helmet());
  app.use(express.json({ limit: "8kb" }));

  app.get("/health", (_req, res) => {
    res.json({ status: "okay" });
  });

  app.use(createEventRouter(context.db, context.auth));
  app.use(createReservationRouter(context.db, context.auth));

  app.use(errorHandler);

  return app;
}
