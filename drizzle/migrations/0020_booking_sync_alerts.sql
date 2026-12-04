CREATE TABLE `booking_sync_alerts` (
	`id` text PRIMARY KEY NOT NULL,
	`signature` text NOT NULL,
	`alerted_at` integer NOT NULL
);
