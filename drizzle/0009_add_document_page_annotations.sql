CREATE TABLE document_page_annotations (
  id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  session_id integer NOT NULL REFERENCES sessions(id),
  document_id integer NOT NULL REFERENCES documents(id),
  page integer NOT NULL,
  shapes_json text NOT NULL,
  shape_count integer NOT NULL DEFAULT 0,
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX document_page_annotations_document_page ON document_page_annotations (document_id, page);
