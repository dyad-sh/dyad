ALTER TABLE `chat_workspaces` ADD `setup_sync_pending` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `chat_workspaces` ADD `last_active_at` integer;--> statement-breakpoint
ALTER TABLE `chat_workspaces` ADD `preview_history` text;