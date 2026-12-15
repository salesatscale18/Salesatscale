CREATE TYPE "public"."quote_qty_source" AS ENUM('buyer', 'one_per_order', 'one_per_site');--> statement-breakpoint
ALTER TABLE "catalog_items" ADD COLUMN "quote_qty" "quote_qty_source";