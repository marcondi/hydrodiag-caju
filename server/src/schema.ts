// Drizzle schema for HydroDiag AI.
//
// sessions: one diagnostic session (a sequence of drawings + questions).
// documents: metadata of each drawing attached to a session (file bytes and
// rendered page images stay in the browser; only name/kind/page count persist).
// turns: one row per question asked and the Markdown diagnosis returned.
// documentReadings: the ONE-TIME full technical reading (inventory findings
// blocks) of a document, extracted once from its pages and then reused by
// every later question of the session — including after the session is
// resumed from the history — so a caderno is never re-read per question.
// documentReadingStages: the per-chunk findings of a reading that is still
// IN PROGRESS — one row per completed 2-page stage, saved the moment the
// stage finishes. A 100-page caderno takes 50 stages; if the reading is
// interrupted (tab closed, connection lost, session reopened another day),
// the next attempt resumes at the first unfinished stage instead of
// starting over. Rows are deleted when the reading completes and the
// consolidated blocks land in documentReadings.
// chatMessages: follow-up conversation after a diagnosis — user questions and
// assistant replies, with an optional attachment name/kind (file bytes and
// page images are not persisted; only the attachment the user sent is read
// once, at send time).
// documentFiles + documentFileChunks: the ORIGINAL file bytes of a drawing
// (PDF or field photo), uploaded by the browser in base64 chunks right after
// the file is attached. They exist for TWO purposes: the background reading
// pipeline — the server can only convert (pdftoppm/gm) and read a drawing
// after the operator leaves the page if it holds the bytes itself — AND the
// folha viewer, which renders diagnosis page links from them. RETENTION
// POLICY (operator decision 2026-12-08, "Restaura este e guarda os
// próximos"): the bytes are KEPT after the document's one-time reading
// completes — deleting them broke every folha link of finished readings.
// They are deleted only when the session is deleted. (Before 2026-12-08
// they were deleted the moment the reading was saved.)
// documentPageImages: the DURABLE rendered image (1350px JPEG, base64) of
// each page of a document, stored on the server. They exist so the folha
// viewer behind the diagnosis page links can serve a page WITHOUT any
// on-the-fly privileged render: pages are rendered once — during the
// background reading (each converted stage saves its pages here) or by
// the page-image backfill below — and getDocumentPageImage then answers
// from this table. Before this table existed, every viewer open
// re-rendered the page through ctx.executePrivileged(convertPdfPages),
// re-sending the whole PDF whenever the host cache file was gone — a
// call that kept failing with ECONNRESET, so the folha never opened.
// documentPageImageJobs: one row per background BACKFILL job that fills
// documentPageImages for a document whose reading was saved before the
// page images existed (stored file bytes + saved reading, but no stored
// page images). Driven stage by stage by processPageImageJobs, spawned
// by startPageImageBackfill via ctx.agent.spawnTask — the daemon path,
// which is the one that can carry the whole-PDF render call. Rendering
// only: a backfill NEVER runs inference and never touches readings,
// turns or diagnoses.
// documentReadingJobs: one row per background conversion+reading job of a
// document. A job is created when the file upload completes (or when a
// question first needs the reading) and is driven stage by stage by the
// processReadingJobs action — called in a loop by a background agent task
// (ctx.agent.spawnTask) and, while the page is open, also by the page
// itself. claimedAt/claimToken implement a simple lease so two drivers
// never process the same stage at the same time; heartbeatAt marks the
// last completed stage so a stalled job can be detected and restarted.

import {
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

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
  // SHA-256 (hex) of the file bytes, computed server-side when the
  // upload completes (migration 0008, rodada 1): identifies the same
  // caderno attached twice BY CONTENT, so a complete copy's reading and
  // images are reused and a failed duplicate never blocks a consultation.
  // Null for documents whose bytes never reached the server (and for
  // pre-0008 documents until their hash is computed from stored bytes).
  contentHash: text("content_hash"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const documentReadings = sqliteTable("document_readings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: integer("session_id")
    .notNull()
    .references(() => sessions.id),
  documentId: integer("document_id")
    .notNull()
    .references(() => documents.id),
  blockIndex: integer("block_index").notNull(),
  findings: text("findings").notNull(),
  totalPages: integer("total_pages").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const documentReadingStages = sqliteTable("document_reading_stages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: integer("session_id")
    .notNull()
    .references(() => sessions.id),
  documentId: integer("document_id")
    .notNull()
    .references(() => documents.id),
  chunkIndex: integer("chunk_index").notNull(),
  // "chunk": findings of one 2-page group of the reading. "batch": one
  // consolidated batch of chunk findings, saved by the background worker
  // while it assembles a large caderno's final reading blocks (the browser
  // flow keeps its batches in memory instead and never writes these).
  kind: text("kind", { enum: ["chunk", "batch"] })
    .notNull()
    .default("chunk"),
  findings: text("findings").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const documentFiles = sqliteTable("document_files", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: integer("session_id")
    .notNull()
    .references(() => sessions.id),
  documentId: integer("document_id")
    .notNull()
    .references(() => documents.id),
  totalChunks: integer("total_chunks").notNull().default(0),
  byteSize: integer("byte_size").notNull().default(0),
  // 1 once every chunk arrived and completeDocumentFileUpload confirmed
  // the count; only complete files can feed the background pipeline.
  complete: integer("complete").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const documentFileChunks = sqliteTable("document_file_chunks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  documentId: integer("document_id")
    .notNull()
    .references(() => documents.id),
  chunkIndex: integer("chunk_index").notNull(),
  // One slice of the file's base64 encoding (slices are cut on 3-byte
  // boundaries, so concatenating the slices in chunk order reproduces the
  // file's base64 exactly).
  data: text("data").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const documentReadingJobs = sqliteTable("document_reading_jobs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: integer("session_id")
    .notNull()
    .references(() => sessions.id),
  documentId: integer("document_id")
    .notNull()
    .references(() => documents.id),
  status: text("status", {
    enum: ["queued", "running", "done", "failed"],
  })
    .notNull()
    .default("queued"),
  error: text("error"),
  // Consecutive failed attempts at the current stage, counted per error
  // class; reset on every completed stage. Real stage errors fail the
  // job at 5; transient infrastructure failures (connection resets,
  // timeouts — expected over the ~55 inference calls of a 100-page
  // caderno) get a budget of 30 with a growing wait between attempts,
  // so a network hiccup never kills a reading whose pages are already
  // saved stage by stage.
  attempts: integer("attempts").notNull().default(0),
  claimToken: text("claim_token"),
  claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
  heartbeatAt: integer("heartbeat_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const documentPageImages = sqliteTable(
  "document_page_images",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sessionId: integer("session_id")
      .notNull()
      .references(() => sessions.id),
    documentId: integer("document_id")
      .notNull()
      .references(() => documents.id),
    page: integer("page").notNull(),
    // The page's rendered image: 1350px JPEG, base64 — the same render
    // the privileged converter produces for the reading pipeline.
    dataBase64: text("data_base64").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [
    uniqueIndex("document_page_images_document_page").on(
      t.documentId,
      t.page,
    ),
  ],
);

export const documentPageImageJobs = sqliteTable(
  "document_page_image_jobs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sessionId: integer("session_id")
      .notNull()
      .references(() => sessions.id),
    documentId: integer("document_id")
      .notNull()
      .references(() => documents.id),
    status: text("status", {
      enum: ["queued", "running", "done", "failed"],
    })
      .notNull()
      .default("queued"),
    error: text("error"),
    // Same failure accounting as documentReadingJobs: real stage errors
    // fail the job at 5 consecutive attempts; transient infrastructure
    // failures get a budget of 30 with a growing wait between attempts.
    attempts: integer("attempts").notNull().default(0),
    claimToken: text("claim_token"),
    claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
    heartbeatAt: integer("heartbeat_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
);

// documentPageAnnotations (rodada 2, item 5): the operator's folha
// markings (círculo/retângulo/seta/texto, image-pixel coordinates as
// JSON), persisted per session/document/page so they survive leaving
// the viewer, reloading and reopening another day. One row per page
// that HAS markings; saving an empty list deletes the row. "Salvar
// como foto" stays an export, not the only way to keep the work.
// Rows are deleted only with their document/session or by the
// operator's explicit "Limpar tudo" (with confirmation in the UI).
export const documentPageAnnotations = sqliteTable(
  "document_page_annotations",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sessionId: integer("session_id")
      .notNull()
      .references(() => sessions.id),
    documentId: integer("document_id")
      .notNull()
      .references(() => documents.id),
    page: integer("page").notNull(),
    // JSON array of AnnotShape (client/src/annotations.ts), validated
    // by the save action before it lands here.
    shapesJson: text("shapes_json").notNull(),
    shapeCount: integer("shape_count").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [
    uniqueIndex("document_page_annotations_document_page").on(
      t.documentId,
      t.page,
    ),
  ],
);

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
