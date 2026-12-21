CREATE TABLE `document_page_images` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session_id` integer NOT NULL REFERENCES `sessions`(`id`),
	`document_id` integer NOT NULL REFERENCES `documents`(`id`),
	`page` integer NOT NULL,
	`data_base64` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `document_page_images_document_page` ON `document_page_images` (`document_id`, `page`);
--> statement-breakpoint
CREATE TABLE `document_page_image_jobs` (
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
