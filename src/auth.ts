import { randomBytes } from "node:crypto";
import type { Request, RequestHandler, Response } from "express";

export type UserRole = "admin" | "user";

export interface AuthenticatedUser {
  id: string;
  role: UserRole;
}

export interface DemoCredential {
  user: AuthenticatedUser;
  token: string;
}

export interface Auth {
  credentials: readonly DemoCredential[];
  authenticate: RequestHandler;
  requireAdmin: RequestHandler;
}

const DEMO_USERS: readonly AuthenticatedUser[] = [
  { id: "admin", role: "admin" },
  { id: "alice", role: "user" },
  { id: "bob", role: "user" },
];

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

function unauthorized(res: Response): void {
  res.status(401).json({ error: "Unauthorized" });
}

function readBearerToken(header: string | undefined): string | null {
  if (header === undefined) {
    return null;
  }

  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match?.[1] ?? null;
}

/**
 * Local demo auth. Tokens are random, exist only in memory, and are never
 * read from the request body. Callers must use req.user after authenticate.
 */
export function createAuth(): Auth {
  const usersByToken = new Map<string, AuthenticatedUser>();
  const credentials: DemoCredential[] = DEMO_USERS.map((user) => {
    const token = randomBytes(32).toString("hex");
    usersByToken.set(token, user);
    return { user, token };
  });

  const authenticate: RequestHandler = (req: Request, res: Response, next) => {
    const token = readBearerToken(req.header("authorization"));
    if (token === null) {
      unauthorized(res);
      return;
    }

    const user = usersByToken.get(token);
    if (user === undefined) {
      unauthorized(res);
      return;
    }

    req.user = user;
    next();
  };

  const requireAdmin: RequestHandler = (req: Request, res: Response, next) => {
    const user = req.user;
    if (user === undefined) {
      unauthorized(res);
      return;
    }

    if (user.role !== "admin") {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    next();
  };

  return { credentials, authenticate, requireAdmin };
}
