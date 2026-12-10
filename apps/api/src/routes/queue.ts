import { Hono } from "hono";
import { and, count, eq, gt, gte, inArray, lt, or } from "drizzle-orm";
import { JoinQueueRequest, type QueueEntryResponse } from "@opendoor/shared";
import type { Db } from "../db/client";
import { officeHours, queueEntries } from "../db/schema";
import { devIdentity, UUID, type AppEnv } from "../dev-identity";

type QueueEntry = typeof queueEntries.$inferSelect;

const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

// Postgres error 23505 = a unique index refused the row
function isUniqueViolation(e: unknown): boolean {
  const err = e as { code?: string; cause?: { code?: string } };
  return err?.code === "23505" || err?.cause?.code === "23505";
}

// 1 = next up. Counts waiting entries ahead: higher priority, or same priority but joined earlier.
async function positionOf(db: Db, entry: QueueEntry): Promise<number | null> {
  if (entry.status !== "waiting") return null;
  const [row] = await db
    .select({ ahead: count() })
    .from(queueEntries)
    .where(
      and(
        eq(queueEntries.officeHoursId, entry.officeHoursId),
        eq(queueEntries.status, "waiting"),
        or(
          gt(queueEntries.priority, entry.priority),
          and(eq(queueEntries.priority, entry.priority), lt(queueEntries.joinedAt, entry.joinedAt))
        )
      )
    );
  return (row?.ahead ?? 0) + 1;
}

async function toResponse(db: Db, entry: QueueEntry): Promise<QueueEntryResponse> {
  return {
    id: entry.id,
    status: entry.status,
    position: await positionOf(db, entry),
    joinedAt: entry.joinedAt.toISOString(),
  };
}

export function queueRoutes(db: Db) {
  const r = new Hono<AppEnv>();
  const identity = devIdentity(db);

  // Join a session's queue with its join code
  r.post("/office-hours/:joinCode/queue", identity, async (c) => {
    const user = c.get("user");
    if (user.role !== "student") return c.json({ error: "Only students can join a queue" }, 403);

    // An empty body is fine: the question is optional
    const parsed = JoinQueueRequest.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: "Invalid request", issues: parsed.error.issues }, 400);

    const [session] = await db
      .select()
      .from(officeHours)
      .where(eq(officeHours.joinCode, c.req.param("joinCode")))
      .limit(1);
    if (!session) return c.json({ error: "No office hours with that join code" }, 404);
    if (session.status !== "open") return c.json({ error: "This queue isn't open right now" }, 409);

    // Fairness rule: a first visit this week goes ahead of repeat visits
    const [recent] = await db
      .select({ n: count() })
      .from(queueEntries)
      .where(
        and(
          eq(queueEntries.studentId, user.id),
          gte(queueEntries.joinedAt, new Date(Date.now() - ONE_WEEK_MS))
        )
      );
    const priority = (recent?.n ?? 0) === 0 ? 1 : 0;

    try {
      const [entry] = await db
        .insert(queueEntries)
        .values({
          officeHoursId: session.id,
          studentId: user.id,
          priority,
          question: parsed.data.question,
        })
        .returning();
      if (!entry) throw new Error("Insert returned no row");
      return c.json(await toResponse(db, entry), 201);
    } catch (e) {
      // The partial unique index enforces "one active entry per student per session"
      if (isUniqueViolation(e)) return c.json({ error: "You're already in this queue" }, 409);
      throw e;
    }
  });

    // A student's own entry and live position
  r.get("/queue-entries/:id", identity, async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    if (!UUID.test(id)) return c.json({ error: "Queue entry not found" }, 404);

    const [entry] = await db
      .select()
      .from(queueEntries)
      .where(and(eq(queueEntries.id, id), eq(queueEntries.studentId, user.id)))
      .limit(1);
    if (!entry) return c.json({ error: "Queue entry not found" }, 404);
    return c.json(await toResponse(db, entry));
  });

  // Leave the queue, only while waiting or called
  r.post("/queue-entries/:id/leave", identity, async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    if (!UUID.test(id)) return c.json({ error: "Queue entry not found" }, 404);

    // One conditional UPDATE checks ownership and status and changes it atomically,
    // so it can't race with a staff member calling this student at the same moment
    const [left] = await db
      .update(queueEntries)
      .set({ status: "left" })
      .where(
        and(
          eq(queueEntries.id, id),
          eq(queueEntries.studentId, user.id),
          inArray(queueEntries.status, ["waiting", "called"])
        )
      )
      .returning();
    if (left) return c.json(await toResponse(db, left));

    // Nothing changed: find out why
    const [entry] = await db
      .select()
      .from(queueEntries)
      .where(and(eq(queueEntries.id, id), eq(queueEntries.studentId, user.id)))
      .limit(1);
    if (!entry) return c.json({ error: "Queue entry not found" }, 404);
    if (entry.status === "left") return c.json(await toResponse(db, entry)); // leaving twice is fine
    return c.json({ error: `You can't leave once your entry is ${entry.status}` }, 409);
  });
  return r;
}