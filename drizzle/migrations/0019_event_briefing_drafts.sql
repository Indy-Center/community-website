PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_event_briefings` (
	`event_id` text PRIMARY KEY NOT NULL,
	`text` text NOT NULL,
	`brief_url` text,
	`message_ids` text NOT NULL,
	`sent_at` integer,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_event_briefings`("event_id", "text", "brief_url", "message_ids", "sent_at", "updated_at") SELECT "event_id", "text", "brief_url", "message_ids", "sent_at", "updated_at" FROM `event_briefings`;--> statement-breakpoint
DROP TABLE `event_briefings`;--> statement-breakpoint
ALTER TABLE `__new_event_briefings` RENAME TO `event_briefings`;--> statement-breakpoint
PRAGMA foreign_keys=ON;