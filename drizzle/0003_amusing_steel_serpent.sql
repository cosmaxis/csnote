CREATE TABLE "otp_share_attempt_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"share_id" text NOT NULL,
	"attempted_at_ms" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rate_limit_windows" (
	"bucket_key" text NOT NULL,
	"window_start_ms" bigint NOT NULL,
	"request_count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "rate_limit_windows_bucket_key_window_start_ms_pk" PRIMARY KEY("bucket_key","window_start_ms")
);
--> statement-breakpoint
CREATE INDEX "otp_share_attempt_events_share_idx" ON "otp_share_attempt_events" USING btree ("share_id","attempted_at_ms");