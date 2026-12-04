import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

// The last booking-sync alert posted to #bookings-alerts: what it reported, as a signature, and
// when. The roster cron runs every five minutes, so a problem that lasts is posted again only when
// the problems change, or once a day. One row at most; deleted when a sync goes cleanly.
export const bookingSyncAlertsTable = sqliteTable('booking_sync_alerts', {
	id: text('id').primaryKey(),
	signature: text('signature').notNull(),
	alertedAt: integer('alerted_at', { mode: 'timestamp' }).notNull()
});
