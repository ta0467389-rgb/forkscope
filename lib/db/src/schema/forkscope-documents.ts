import { createInsertSchema } from "drizzle-zod";
import { index, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { z } from "zod/v4";

export const forkscopeDocumentsTable = pgTable(
  "forkscope_documents",
  {
    collection: text("collection").notNull(),
    documentId: text("document_id").notNull(),
    document: jsonb("document").$type<Record<string, unknown>>().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.collection, table.documentId] }),
    index("forkscope_documents_collection_idx").on(table.collection),
    index("forkscope_documents_json_gin_idx").using("gin", table.document),
  ],
);

export const insertForkscopeDocumentSchema = createInsertSchema(forkscopeDocumentsTable).omit({
  updatedAt: true,
});
export type InsertForkscopeDocument = z.infer<typeof insertForkscopeDocumentSchema>;
export type ForkscopeDocument = typeof forkscopeDocumentsTable.$inferSelect;
