import { createMiddleware } from "hono/factory";
import { eq } from "drizzle-orm";
import type { Db } from "./db/client";
import { users } from "./db/schema";

export type CurrentUser = { id: string; role: "staff" | "student" };
export type AppEnv = { Variables: { user: CurrentUser } };

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// DEV ONLY: trusts whoever the X-User-Id header says you are.
// Replaced by real sign-in later; nothing else needs to change when it is.
export const devIdentity = (db: Db) =>
  createMiddleware<AppEnv>(async (c, next) => {
    const id = c.req.header("x-user-id");
    if (!id || !UUID.test(id)) return c.json({ error: "Missing or invalid X-User-Id header" }, 401);

    const [user] = await db
      .select({ id: users.id, role: users.role })
      .from(users)
      .where(eq(users.id, id))
      .limit(1);
    if (!user) return c.json({ error: "Unknown user" }, 401);

    c.set("user", user);
    await next();
  });