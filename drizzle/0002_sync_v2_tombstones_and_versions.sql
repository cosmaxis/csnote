CREATE TABLE "note_tombstones" (
	"user_id" integer NOT NULL,
	"note_id" text NOT NULL,
	"deleted_at" timestamp NOT NULL,
	CONSTRAINT "note_tombstones_user_id_note_id_pk" PRIMARY KEY("user_id","note_id")
);
--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "note_tombstones" ADD CONSTRAINT "note_tombstones_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "note_tombstones_user_deleted_idx" ON "note_tombstones" USING btree ("user_id","deleted_at");