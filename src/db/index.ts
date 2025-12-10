// db.ts
import {
  type BetterSQLite3Database,
  drizzle,
} from "drizzle-orm/better-sqlite3";
import Database from "better-sqlite3";
import * as schema from "./schema";
import path from "node:path";
import fs from "node:fs";
import { getDyadAppPath, getUserDataPath } from "../paths/paths";
import log from "electron-log";
import { BackupManager } from "../backup_manager";
import { createMigrationRunner } from "./migration_runner";

const logger = log.scope("db");

// Database connection factory
let _db: ReturnType<typeof drizzle> | null = null;

/**
 * Get the database path based on the current environment
 */
export function getDatabasePath(): string {
  return path.join(getUserDataPath(), "sqlite.db");
}

/**
 * Initialize the database connection
 */
export async function initializeDatabase(): Promise<BetterSQLite3Database<typeof schema> & {
  $client: Database.Database;
}> {
  if (_db) return _db as any;

  const dbPath = getDatabasePath();
  logger.log("Initializing database at:", dbPath);

  // Check if the database file exists and remove it if it has issues
  try {
    if (fs.existsSync(dbPath)) {
      const stats = fs.statSync(dbPath);
      if (stats.size < 100) {
        logger.log("Database file exists but may be corrupted. Removing it...");
        fs.unlinkSync(dbPath);
      }
    }
  } catch (error) {
    logger.error("Error checking database file:", error);
  }

  fs.mkdirSync(getUserDataPath(), { recursive: true });
  fs.mkdirSync(getDyadAppPath("."), { recursive: true });

  const sqlite = new Database(dbPath, { timeout: 10000 });
  sqlite.pragma("foreign_keys = ON");

  _db = drizzle(sqlite, { schema });

  try {
    const migrationsFolder = path.join(__dirname, "..", "..", "drizzle");
    if (!fs.existsSync(migrationsFolder)) {
      logger.error("Migrations folder not found:", migrationsFolder);
      return _db as any;
    } else {
      logger.log("Running migrations from:", migrationsFolder);

      // Initialize backup manager for migration safety
      const settingsPath = path.join(getUserDataPath(), "settings.json");
      const backupManager = new BackupManager({
        settingsFile: settingsPath,
        dbFile: dbPath,
      });

      // Create migration runner with backup capability
      const migrationRunner = createMigrationRunner(backupManager);

      // Run migrations with backup and rollback protection
      const result = await migrationRunner.runMigrations({
        db: _db,
        migrationsFolder,
        createBackup: true,
        backupReason: "database_startup_migration",
      });

      if (!result.success) {
        logger.error("Migration failed:", result.error);
        if (result.rollbackSuccessful) {
          logger.info("Migration was successfully rolled back");
        } else {
          logger.error("Migration rollback also failed - database may be in inconsistent state");
        }
      } else {
        logger.info(`Migrations completed successfully. Applied ${result.appliedMigrations.length} migrations`);
        if (result.backupPath) {
          logger.info(`Migration backup created at: ${result.backupPath}`);
        }

        // Verify migration integrity
        const integrityOk = await migrationRunner.verifyMigrationIntegrity(_db, result.appliedMigrations);
        if (!integrityOk) {
          logger.error("Migration integrity verification failed");
        }
      }
    }
  } catch (error) {
    logger.error("Migration system error:", error);
  }

  return _db as any;
}

/**
 * Get the database instance (throws if not initialized)
 */
export function getDb(): BetterSQLite3Database<typeof schema> & {
  $client: Database.Database;
} {
  if (!_db) {
    throw new Error(
      "Database not initialized. Call initializeDatabase() first.",
    );
  }
  return _db as any;
}

export const db = new Proxy({} as any, {
  get(target, prop) {
    const database = getDb();
    return database[prop as keyof typeof database];
  },
}) as BetterSQLite3Database<typeof schema> & {
  $client: Database.Database;
};
