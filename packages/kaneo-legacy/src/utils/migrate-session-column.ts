import { sql } from "drizzle-orm";
import db from "../database";

/**
 * Adds the created_at column to the invitation table if it doesn't exist.
 * This runs before Drizzle migrations to ensure the columns match the schema.
 */
export async function migrateSessionColumn() {
  try {
    // Migrate invitation table - add created_at column
    console.log(
      "🔄 Checking invitation table for created_at column migration...",
    );

    const invitationTableExists = await db.execute(sql`
      SELECT EXISTS (
        SELECT 1
        FROM information_schema.tables
        WHERE table_name = 'invitation'
      ) AS exists;
    `);

    const invitationExists =
      invitationTableExists.rows[0]?.exists === true ||
      invitationTableExists.rows[0]?.exists === "t";

    if (invitationExists) {
      const hasCreatedAt = await db.execute(sql`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_name = 'invitation'
        AND column_name = 'created_at'
      `);

      if (hasCreatedAt.rows.length === 0) {
        console.log("📝 Adding created_at column to invitation table...");
        // Add column as nullable first
        await db.execute(sql`
          ALTER TABLE "invitation" 
          ADD COLUMN "created_at" timestamp;
        `);

        // Set default value for existing rows (use expires_at - 1 month as a reasonable default)
        await db.execute(sql`
          UPDATE "invitation" 
          SET "created_at" = COALESCE("expires_at" - INTERVAL '1 month', NOW())
          WHERE "created_at" IS NULL;
        `);

        // Now make it NOT NULL with default
        await db.execute(sql`
          ALTER TABLE "invitation" 
          ALTER COLUMN "created_at" SET DEFAULT NOW(),
          ALTER COLUMN "created_at" SET NOT NULL;
        `);
        console.log(
          "✅ Successfully added created_at column to invitation table",
        );
      } else {
        console.log(
          "✅ created_at column already exists in invitation table — skipping migration.",
        );
      }
    } else {
      console.log("🛈 invitation table does not exist — skipping migration.");
    }
  } catch (error) {
    console.error("❌ Error during migration:", error);
    throw error;
  }
}
