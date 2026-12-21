ALTER TABLE `document_reading_stages` ADD COLUMN `kind` text DEFAULT 'chunk' NOT NULL;
--> statement-breakpoint
CREATE TABLE `document_files` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session_id` integer NOT NULL REFERENCES `sessions`(`id`),
	`document_id` integer NOT NULL REFERENCES `documents`(`id`),
	`total_chunks` integer NOT NULL DEFAULT 0,
	`byte_size` integer NOT NULL DEFAULT 0,
	`complete` integer NOT NULL DEFAULT 0,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `document_file_chunks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`document_id` integer NOT NULL REFERENCES `documents`(`id`),
	`chunk_index` integer NOT NULL,
	`data` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `document_reading_jobs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session_id` integer NOT NULL REFERENCES `sessions`(`id`),
	`document_id` integer NOT NULL REFERENCES `documents`(`id`),
	`status` text NOT NULL DEFAULT 'queued',
	`error` text,
	`attempts` integer NOT NULL DEFAULT 0,
	`claim_token` text,
	`claimed_at` integer,
	`heartbeat_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
