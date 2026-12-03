CREATE TABLE `event_position_log` (
	`id` text PRIMARY KEY NOT NULL,
	`event_id` text NOT NULL,
	`position_id` text NOT NULL,
	`user_id` text NOT NULL,
	`action` text NOT NULL,
	`by_user_id` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `event_position_log_event_id_idx` ON `event_position_log` (`event_id`);--> statement-breakpoint
ALTER TABLE `event_booking_problems` ADD `kind` text DEFAULT 'unknown' NOT NULL;