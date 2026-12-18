CREATE TABLE IF NOT EXISTS "blob_objects" (
	"blob_key" text PRIMARY KEY NOT NULL,
	"owner_uid" text NOT NULL,
	"content_type" text DEFAULT 'application/octet-stream' NOT NULL,
	"byte_length" integer DEFAULT 0 NOT NULL,
	"sha256" text NOT NULL,
	"storage_backend" text DEFAULT 'pg_blob_store' NOT NULL,
	"payload" text DEFAULT '' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "notes" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"category" text DEFAULT 'Uncategorized' NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"pinned" boolean DEFAULT false NOT NULL,
	"ai_status" text DEFAULT 'organized' NOT NULL,
	"sort_rank" integer,
	"sealed" boolean DEFAULT false NOT NULL,
	"content_digest" text,
	"blob_key" text,
	"blob_tier" text DEFAULT 'postgres_inline' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "otp_shares" (
	"share_id" text PRIMARY KEY NOT NULL,
	"owner_uid" text NOT NULL,
	"owner_name" text NOT NULL,
	"title_hint" text NOT NULL,
	"otp_hash" text NOT NULL,
	"salt_hex" text NOT NULL,
	"iv_base64" text NOT NULL,
	"encrypted_payload" text NOT NULL,
	"expires_at_ms" bigint NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "starknet_batches" (
	"batch_id" text PRIMARY KEY NOT NULL,
	"owner_uid" text NOT NULL,
	"merkle_root" text NOT NULL,
	"leaf_count" integer DEFAULT 0 NOT NULL,
	"tx_hash" text NOT NULL,
	"network" text DEFAULT 'Starknet Sepolia Testnet' NOT NULL,
	"algorithm" text DEFAULT 'ML-KEM-768 + SLH-DSA + ZK-STARK Merkle' NOT NULL,
	"anchor_mode" text DEFAULT 'sepolia_block_bound' NOT NULL,
	"sepolia_block_number" integer,
	"sepolia_block_hash" text,
	"explorer_url" text,
	"pq_signature_alg" text,
	"pq_signature_hex" text,
	"pq_public_key_hex" text,
	"signer_address" text,
	"strk_fee" text DEFAULT '0' NOT NULL,
	"sponsored_by_paymaster" boolean DEFAULT true NOT NULL,
	"proofs_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"anchored_at_ms" bigint NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "users" (
	"id" serial PRIMARY KEY NOT NULL,
	"uid" text NOT NULL,
	"email" text NOT NULL,
	"display_name" text DEFAULT 'Cosmaxis User' NOT NULL,
	"photo_url" text,
	"pq_public_key_fingerprint" text DEFAULT 'pending-pq-key' NOT NULL,
	"shard_bucket" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "users_uid_unique" UNIQUE("uid")
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "notes" ADD CONSTRAINT "notes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "blob_objects_owner_idx" ON "blob_objects" USING btree ("owner_uid");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "notes_user_updated_idx" ON "notes" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "notes_user_category_idx" ON "notes" USING btree ("user_id","category");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "otp_shares_owner_idx" ON "otp_shares" USING btree ("owner_uid");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "starknet_batches_owner_idx" ON "starknet_batches" USING btree ("owner_uid","anchored_at_ms");