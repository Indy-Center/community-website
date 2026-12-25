ALTER TABLE `event_booking_problems` ADD `shift_id` text;--> statement-breakpoint
ALTER TABLE `event_booking_problems` ADD `shift_start` integer;--> statement-breakpoint
ALTER TABLE `event_booking_problems` ADD `shift_end` integer;--> statement-breakpoint
ALTER TABLE `event_position_log` ADD `shift_start` integer;--> statement-breakpoint
ALTER TABLE `event_position_log` ADD `shift_end` integer;--> statement-breakpoint
ALTER TABLE `event_positions` ADD `shift_id` text;--> statement-breakpoint
ALTER TABLE `event_positions` ADD `shift_start` integer;--> statement-breakpoint
ALTER TABLE `event_positions` ADD `shift_end` integer;