// Drizzle schema for HydroDiag AI.
//
// sessions: one diagnostic session (a sequence of drawings + questions).
// documents: metadata of each drawing attached to a session (file bytes and
// rendered page images stay in the browser; only name/kind/page count persist).
// turns: one row per question asked and the Markdown diagnosis returned.
// chatMessages: follow-up conversation after a diagnosis — user questions and
// assistant replies, with an optional attachment name/kind (file bytes and
// page images are not persisted; only the attachment the user sent is read
// once, at send time).

import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const sessions = sqliteTable("sessions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const documents = sqliteTable("documents", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: integer("session_id")
    .notNull()
    .references(() => sessions.id),
  name: text("name").notNull(),
  kind: text("kind", { enum: ["pdf", "image"] }).notNull(),
  pageCount: integer("page_count").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const chatMessages = sqliteTable("chat_messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: integer("session_id")
    .notNull()
    .references(() => sessions.id),
  role: text("role", { enum: ["user", "assistant"] }).notNull(),
  content: text("content").notNull(),
  attachmentName: text("attachment_name"),
  attachmentKind: text("attachment_kind", { enum: ["pdf", "image"] }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const turns = sqliteTable("turns", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: integer("session_id")
    .notNull()
    .references(() => sessions.id),
  question: text("question").notNull(),
  focus: text("focus"),
  markdown: text("markdown").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
