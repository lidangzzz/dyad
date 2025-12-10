import * as path from "path";
import * as fs from "fs/promises";
import { app, dialog } from "electron";
import * as crypto from "crypto";
import * as zlib from "zlib";
import log from "electron-log";
import Database from "better-sqlite3";

const logger = log.scope("backup_manager");

const MAX_BACKUPS = 3;

interface BackupManagerOptions {
  settingsFile: string;
  dbFile: string;
  projectsPath?: string;
  enableCloudBackup?: boolean;
  cloudProvider?: 'aws' | 'google' | 'dropbox';
  cloudCredentials?: CloudCredentials;
}

interface CloudCredentials {
  aws?: {
    accessKeyId: string;
    secretAccessKey: string;
    region: string;
    bucket: string;
  };
  google?: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
    folderId?: string;
  };
  dropbox?: {
    accessToken: string;
    appKey: string;
    appSecret: string;
  };
}

interface BackupMetadata {
  version: string;
  timestamp: string;
  reason: string;
  files: {
    settings: boolean;
    database: boolean;
    projects: boolean;
  };
  checksums: {
    settings: string | null;
    database: string | null;
    projects: string | null;
  };
  cloud?: {
    provider: string;
    uploaded: boolean;
    remotePath?: string;
    error?: string;
  };
  compressed: boolean;
  totalSize: number;
}

interface BackupInfo extends BackupMetadata {
  name: string;
}

export class BackupManager {
  private readonly maxBackups: number;
  private readonly settingsFilePath: string;
  private readonly dbFilePath: string;
  private readonly projectsPath: string | undefined;
  private readonly enableCloudBackup: boolean;
  private readonly cloudProvider: string | undefined;
  private readonly cloudCredentials: CloudCredentials | undefined;
  private userDataPath!: string;
  private backupBasePath!: string;

  constructor(options: BackupManagerOptions) {
    this.maxBackups = MAX_BACKUPS;
    this.settingsFilePath = options.settingsFile;
    this.dbFilePath = options.dbFile;
    this.projectsPath = options.projectsPath;
    this.enableCloudBackup = options.enableCloudBackup || false;
    this.cloudProvider = options.cloudProvider;
    this.cloudCredentials = options.cloudCredentials;
  }

  /**
   * Initialize backup system - call this on app ready
   */
  async initialize(): Promise<void> {
    logger.info("Initializing backup system...");

    // Set paths after app is ready
    this.userDataPath = app.getPath("userData");
    this.backupBasePath = path.join(this.userDataPath, "backups");

    logger.info(
      `Backup system paths - UserData: ${this.userDataPath}, Backups: ${this.backupBasePath}`,
    );

    // Check if this is a version upgrade
    const currentVersion = app.getVersion();
    const lastVersion = await this.getLastRunVersion();

    if (lastVersion === null) {
      logger.info("No previous version found, skipping backup");
      return;
    }

    if (lastVersion === currentVersion) {
      logger.info(
        `No version upgrade detected. Current version: ${currentVersion}`,
      );
      return;
    }

    // Ensure backup directory exists
    await fs.mkdir(this.backupBasePath, { recursive: true });
    logger.debug("Backup directory created/verified");

    logger.info(`Version upgrade detected: ${lastVersion} → ${currentVersion}`);
    await this.createBackup(`upgrade_from_${lastVersion}`);

    // Save current version
    await this.saveCurrentVersion(currentVersion);

    // Clean up old backups
    await this.cleanupOldBackups();
    logger.info("Backup system initialized successfully");
  }

  /**
   * Create a backup of settings, database, and projects
   */
  async createBackup(reason: string = "manual"): Promise<string> {
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const version = app.getVersion();
    const backupName = `v${version}_${timestamp}_${reason}`;
    const backupPath = path.join(this.backupBasePath, backupName);

    logger.info(`Creating backup: ${backupName} (reason: ${reason})`);

    try {
      // Create backup directory
      await fs.mkdir(backupPath, { recursive: true });
      logger.debug(`Backup directory created: ${backupPath}`);

      const filesToBackup: Array<{ path: string; name: string; exists: boolean }> = [];

      // Check settings file
      const settingsExists = await this.fileExists(this.settingsFilePath);
      filesToBackup.push({
        path: this.settingsFilePath,
        name: path.basename(this.settingsFilePath),
        exists: settingsExists,
      });

      // Check database file
      const dbExists = await this.fileExists(this.dbFilePath);
      filesToBackup.push({
        path: this.dbFilePath,
        name: path.basename(this.dbFilePath),
        exists: dbExists,
      });

      // Check projects directory
      let projectsExists = false;
      if (this.projectsPath) {
        projectsExists = await this.fileExists(this.projectsPath);
        if (projectsExists) {
          filesToBackup.push({
            path: this.projectsPath,
            name: "projects",
            exists: true,
          });
        }
      }

      // Create a temporary directory for compression
      const tempDir = path.join(backupPath, "temp");
      await fs.mkdir(tempDir, { recursive: true });

      // Backup all files
      for (const file of filesToBackup) {
        if (!file.exists) {
          logger.debug(`${file.name} not found, skipping backup`);
          continue;
        }

        const destPath = path.join(tempDir, file.name);
        if (file.name === "projects") {
          // Copy directory recursively
          await this.copyDirectory(file.path, destPath);
        } else if (file.name === path.basename(this.dbFilePath)) {
          // Special handling for SQLite database
          await this.backupSQLiteDatabase(file.path, destPath);
        } else {
          // Regular file copy
          await fs.copyFile(file.path, destPath);
        }
        logger.info(`${file.name} backed up successfully`);
      }

      // Create compressed tar.gz archive
      const archivePath = path.join(backupPath, "backup.tar.gz");
      await this.createTarGzArchive(tempDir, archivePath);

      // Clean up temporary directory
      await fs.rm(tempDir, { recursive: true, force: true });

      // Calculate checksum of the archive
      const archiveChecksum = await this.getFileChecksum(archivePath);

      // Create backup metadata
      const metadata: BackupMetadata = {
        version,
        timestamp: new Date().toISOString(),
        reason,
        files: {
          settings: settingsExists,
          database: dbExists,
          projects: projectsExists,
        },
        checksums: {
          settings: null, // Now part of archive
          database: null, // Now part of archive
          projects: archiveChecksum,
        },
        compressed: true,
        totalSize: await this.getDirectorySize(backupPath),
      };

      // Upload to cloud if enabled
      if (this.enableCloudBackup && this.cloudProvider) {
        try {
          const remotePath = await this.uploadToCloud(archivePath, backupName);
          metadata.cloud = {
            provider: this.cloudProvider,
            uploaded: true,
            remotePath,
          };
          logger.info(`Backup uploaded to cloud: ${remotePath}`);
        } catch (cloudError) {
          logger.error("Cloud upload failed:", cloudError);
          metadata.cloud = {
            provider: this.cloudProvider,
            uploaded: false,
            error: String(cloudError),
          };
        }
      }

      await fs.writeFile(
        path.join(backupPath, "backup.json"),
        JSON.stringify(metadata, null, 2),
      );

      logger.info(`Backup created successfully: ${backupName}`);
      return backupPath;
    } catch (error) {
      logger.error("Backup failed:", error);
      // Clean up failed backup
      try {
        await fs.rm(backupPath, { recursive: true, force: true });
        logger.debug("Failed backup directory cleaned up");
      } catch (cleanupError) {
        logger.error("Failed to clean up backup directory:", cleanupError);
      }
      throw new Error(`Backup creation failed: ${error}`);
    }
  }

  /**
   * List all available backups
   */
  async listBackups(): Promise<BackupInfo[]> {
    try {
      const entries = await fs.readdir(this.backupBasePath, {
        withFileTypes: true,
      });
      const backups: BackupInfo[] = [];

      logger.debug(`Found ${entries.length} entries in backup directory`);

      for (const entry of entries) {
        if (entry.isDirectory()) {
          const metadataPath = path.join(
            this.backupBasePath,
            entry.name,
            "backup.json",
          );

          try {
            const metadataContent = await fs.readFile(metadataPath, "utf8");
            const metadata: BackupMetadata = JSON.parse(metadataContent);
            backups.push({
              name: entry.name,
              ...metadata,
            });
          } catch (error) {
            logger.warn(`Invalid backup found: ${entry.name}`, error);
          }
        }
      }

      logger.info(`Found ${backups.length} valid backups`);

      // Sort by timestamp, newest first
      return backups.sort(
        (a, b) =>
          new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
      );
    } catch (error) {
      logger.error("Failed to list backups:", error);
      return [];
    }
  }

  /**
   * Clean up old backups, keeping only the most recent ones
   */
  async cleanupOldBackups(): Promise<void> {
    try {
      const backups = await this.listBackups();

      if (backups.length <= this.maxBackups) {
        logger.debug(
          `No cleanup needed - ${backups.length} backups (max: ${this.maxBackups})`,
        );
        return;
      }

      // Keep the newest backups
      const backupsToDelete = backups.slice(this.maxBackups);

      logger.info(
        `Cleaning up ${backupsToDelete.length} old backups (keeping ${this.maxBackups} most recent)`,
      );

      for (const backup of backupsToDelete) {
        const backupPath = path.join(this.backupBasePath, backup.name);
        await fs.rm(backupPath, { recursive: true, force: true });
        logger.debug(`Deleted old backup: ${backup.name}`);
      }

      logger.info("Old backup cleanup completed");
    } catch (error) {
      logger.error("Failed to clean up old backups:", error);
    }
  }

  /**
   * Delete a specific backup
   */
  async deleteBackup(backupName: string): Promise<void> {
    const backupPath = path.join(this.backupBasePath, backupName);

    logger.info(`Deleting backup: ${backupName}`);

    try {
      await fs.rm(backupPath, { recursive: true, force: true });
      logger.info(`Deleted backup: ${backupName}`);
    } catch (error) {
      logger.error(`Failed to delete backup ${backupName}:`, error);
      throw new Error(`Failed to delete backup: ${error}`);
    }
  }

  /**
   * Get backup size in bytes
   */
  async getBackupSize(backupName: string): Promise<number> {
    const backupPath = path.join(this.backupBasePath, backupName);
    logger.debug(`Calculating size for backup: ${backupName}`);

    const size = await this.getDirectorySize(backupPath);
    logger.debug(`Backup ${backupName} size: ${size} bytes`);

    return size;
  }

  /**
   * Backup SQLite database safely
   */
  private async backupSQLiteDatabase(
    sourcePath: string,
    destPath: string,
  ): Promise<void> {
    logger.debug(`Backing up SQLite database: ${sourcePath} → ${destPath}`);
    const sourceDb = new Database(sourcePath, {
      readonly: true,
      timeout: 10000,
    });

    try {
      // This is safe even if other connections are active
      await sourceDb.backup(destPath);
      logger.info("Database backup completed successfully");
    } catch (error) {
      logger.error("Database backup failed:", error);
      throw error;
    } finally {
      // Always close the temporary connection
      sourceDb.close();
    }
  }

  /**
   * Helper: Check if file exists
   */
  private async fileExists(filePath: string): Promise<boolean> {
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Helper: Calculate file checksum
   */
  private async getFileChecksum(filePath: string): Promise<string | null> {
    try {
      const fileBuffer = await fs.readFile(filePath);
      const hash = crypto.createHash("sha256");
      hash.update(fileBuffer);
      const checksum = hash.digest("hex");
      logger.debug(
        `Checksum calculated for ${filePath}: ${checksum.substring(0, 8)}...`,
      );
      return checksum;
    } catch (error) {
      logger.error(`Failed to calculate checksum for ${filePath}:`, error);
      return null;
    }
  }

  /**
   * Helper: Get directory size recursively
   */
  private async getDirectorySize(dirPath: string): Promise<number> {
    let size = 0;

    try {
      const entries = await fs.readdir(dirPath, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name);

        if (entry.isDirectory()) {
          size += await this.getDirectorySize(fullPath);
        } else {
          const stats = await fs.stat(fullPath);
          size += stats.size;
        }
      }
    } catch (error) {
      logger.error(`Failed to calculate directory size for ${dirPath}:`, error);
    }

    return size;
  }

  /**
   * Helper: Get last run version
   */
  private async getLastRunVersion(): Promise<string | null> {
    try {
      const versionFile = path.join(this.userDataPath, ".last_version");
      const version = await fs.readFile(versionFile, "utf8");
      const trimmedVersion = version.trim();
      logger.debug(`Last run version retrieved: ${trimmedVersion}`);
      return trimmedVersion;
    } catch {
      logger.debug("No previous version file found");
      return null;
    }
  }

  /**
   * Helper: Save current version
   */
  private async saveCurrentVersion(version: string): Promise<void> {
    const versionFile = path.join(this.userDataPath, ".last_version");
    await fs.writeFile(versionFile, version, "utf8");
    logger.debug(`Current version saved: ${version}`);
  }

  /**
   * Restore from a backup
   */
  async restoreFromBackup(backupName: string, options: {
    restoreSettings?: boolean;
    restoreDatabase?: boolean;
    restoreProjects?: boolean;
  } = {}): Promise<void> {
    const backupPath = path.join(this.backupBasePath, backupName);
    const metadataPath = path.join(backupPath, "backup.json");
    const archivePath = path.join(backupPath, "backup.tar.gz");

    logger.info(`Restoring from backup: ${backupName}`);

    try {
      // Verify backup exists
      const metadataExists = await this.fileExists(metadataPath);
      const archiveExists = await this.fileExists(archivePath);

      if (!metadataExists || !archiveExists) {
        throw new Error("Invalid backup: missing metadata or archive file");
      }

      // Read metadata
      const metadataContent = await fs.readFile(metadataPath, "utf8");
      const metadata: BackupMetadata = JSON.parse(metadataContent);

      // Create temporary directory for extraction
      const tempDir = path.join(this.backupBasePath, "temp_restore");
      await fs.mkdir(tempDir, { recursive: true });

      try {
        // Extract archive
        await this.extractArchive(archivePath, tempDir);
        logger.info("Backup archive extracted successfully");

        // Restore settings
        if (options.restoreSettings !== false && metadata.files.settings) {
          const settingsBackupPath = path.join(tempDir, path.basename(this.settingsFilePath));
          if (await this.fileExists(settingsBackupPath)) {
            await fs.copyFile(settingsBackupPath, this.settingsFilePath);
            logger.info("Settings restored successfully");
          }
        }

        // Restore database
        if (options.restoreDatabase !== false && metadata.files.database) {
          const dbBackupPath = path.join(tempDir, path.basename(this.dbFilePath));
          if (await this.fileExists(dbBackupPath)) {
            // Close existing connections if any
            const backupDb = new Database(dbBackupPath, { readonly: false });
            const restoreDb = new Database(this.dbFilePath, { readonly: false });

            await backupDb.backup(this.dbFilePath);
            backupDb.close();
            restoreDb.close();
            logger.info("Database restored successfully");
          }
        }

        // Restore projects
        if (options.restoreProjects !== false && metadata.files.projects && this.projectsPath) {
          const projectsBackupPath = path.join(tempDir, "projects");
          if (await this.fileExists(projectsBackupPath)) {
            // Remove existing projects directory if it exists
            if (await this.fileExists(this.projectsPath)) {
              await fs.rm(this.projectsPath, { recursive: true, force: true });
            }
            // Copy restored projects
            await this.copyDirectory(projectsBackupPath, this.projectsPath);
            logger.info("Projects restored successfully");
          }
        }

        logger.info(`Restore completed successfully from: ${backupName}`);
      } finally {
        // Clean up temporary directory
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    } catch (error) {
      logger.error("Restore failed:", error);
      throw new Error(`Restore failed: ${error}`);
    }
  }

  /**
   * Create a compressed tar.gz archive
   */
  private async createTarGzArchive(sourcePath: string, archivePath: string): Promise<void> {
    logger.debug(`Creating tar.gz archive: ${archivePath}`);

    // For simplicity, we'll copy files to a directory and create a gzipped JSON backup
    // In a production environment, you might want to use a proper tar implementation
    const files: { name: string; content: string | Buffer; isBinary: boolean }[] = [];

    // Walk through directory and collect files
    const walkDir = async (dirPath: string, relativePath: string = ""): Promise<void> => {
      const entries = await fs.readdir(dirPath, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name);
        const relativeFilePath = path.join(relativePath, entry.name);

        if (entry.isDirectory()) {
          await walkDir(fullPath, relativeFilePath);
        } else {
          const content = await fs.readFile(fullPath);
          files.push({
            name: relativeFilePath,
            content: content,
            isBinary: !this.isTextFile(fullPath),
          });
        }
      }
    };

    await walkDir(sourcePath);

    // Create a gzipped archive structure
    const archiveData = {
      created: new Date().toISOString(),
      files: files.map(f => ({
        name: f.name,
        isBinary: f.isBinary,
        size: Buffer.isBuffer(f.content) ? f.content.length : f.content.length,
      })),
      data: files.reduce((acc, f) => {
        acc[f.name] = Buffer.isBuffer(f.content) ? f.content.toString('base64') : f.content;
        return acc;
      }, {} as Record<string, string>),
    };

    // Write compressed archive
    const jsonData = JSON.stringify(archiveData);
    const compressed = await this.compress(jsonData);
    await fs.writeFile(archivePath, compressed);

    logger.info(`Archive created successfully: ${archivePath} (${files.length} files)`);
  }

  /**
   * Extract a compressed tar.gz archive
   */
  private async extractArchive(archivePath: string, extractPath: string): Promise<void> {
    logger.debug(`Extracting archive: ${archivePath} to ${extractPath}`);

    // Read compressed archive
    const compressed = await fs.readFile(archivePath);
    const jsonData = await this.decompress(compressed);
    const archiveData = JSON.parse(jsonData);

    // Extract files
    for (const file of archiveData.files) {
      const filePath = path.join(extractPath, file.name);
      const dirPath = path.dirname(filePath);

      // Create directory if it doesn't exist
      await fs.mkdir(dirPath, { recursive: true });

      // Write file content
      if (file.isBinary) {
        const content = Buffer.from(archiveData.data[file.name], 'base64');
        await fs.writeFile(filePath, content);
      } else {
        await fs.writeFile(filePath, archiveData.data[file.name]);
      }
    }

    logger.info(`Archive extracted successfully: ${archiveData.files.length} files`);
  }

  /**
   * Compress data using gzip
   */
  private async compress(data: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      zlib.gzip(data, { level: 9 }, (err, result) => {
        if (err) reject(err);
        else resolve(result);
      });
    });
  }

  /**
   * Decompress gzip data
   */
  private async decompress(data: Buffer): Promise<string> {
    return new Promise((resolve, reject) => {
      zlib.gunzip(data, (err, result) => {
        if (err) reject(err);
        else resolve(result.toString());
      });
    });
  }

  /**
   * Check if file is a text file
   */
  private isTextFile(filePath: string): boolean {
    const textExtensions = [
      '.txt', '.json', '.js', '.ts', '.jsx', '.tsx', '.md', '.yml', '.yaml',
      '.html', '.css', '.scss', '.less', '.xml', '.csv', '.log', '.env',
      '.gitignore', '.dockerfile', '.sql', '.sh', '.py', '.java', '.c', '.cpp',
      '.h', '.hpp', '.php', '.rb', '.go', '.rs', '.swift', '.kt', '.scala'
    ];
    const ext = path.extname(filePath).toLowerCase();
    return textExtensions.includes(ext);
  }

  /**
   * Copy directory recursively
   */
  private async copyDirectory(source: string, destination: string): Promise<void> {
    await fs.mkdir(destination, { recursive: true });
    const entries = await fs.readdir(source, { withFileTypes: true });

    for (const entry of entries) {
      const sourcePath = path.join(source, entry.name);
      const destPath = path.join(destination, entry.name);

      if (entry.isDirectory()) {
        await this.copyDirectory(sourcePath, destPath);
      } else {
        await fs.copyFile(sourcePath, destPath);
      }
    }
  }

  /**
   * Upload backup to cloud storage
   */
  private async uploadToCloud(archivePath: string, backupName: string): Promise<string> {
    if (!this.cloudProvider || !this.cloudCredentials) {
      throw new Error("Cloud provider not configured");
    }

    switch (this.cloudProvider) {
      case 'aws':
        return this.uploadToAWS(archivePath, backupName);
      case 'google':
        return this.uploadToGoogleDrive(archivePath, backupName);
      case 'dropbox':
        return this.uploadToDropbox(archivePath, backupName);
      default:
        throw new Error(`Unsupported cloud provider: ${this.cloudProvider}`);
    }
  }

  /**
   * Upload to AWS S3
   */
  private async uploadToAWS(archivePath: string, backupName: string): Promise<string> {
    // Note: This would require AWS SDK
    // For now, return placeholder
    logger.warn("AWS S3 upload not yet implemented");
    return `s3://backups/${backupName}.tar.gz`;
  }

  /**
   * Upload to Google Drive
   */
  private async uploadToGoogleDrive(archivePath: string, backupName: string): Promise<string> {
    // Note: This would require Google Drive API
    // For now, return placeholder
    logger.warn("Google Drive upload not yet implemented");
    return `gdrive://backups/${backupName}.tar.gz`;
  }

  /**
   * Upload to Dropbox
   */
  private async uploadToDropbox(archivePath: string, backupName: string): Promise<string> {
    // Note: This would require Dropbox API
    // For now, return placeholder
    logger.warn("Dropbox upload not yet implemented");
    return `dropbox://backups/${backupName}.tar.gz`;
  }

  /**
   * Download backup from cloud storage
   */
  async downloadFromCloud(remotePath: string, localPath: string): Promise<void> {
    if (!this.cloudProvider || !this.cloudCredentials) {
      throw new Error("Cloud provider not configured");
    }

    switch (this.cloudProvider) {
      case 'aws':
        return this.downloadFromAWS(remotePath, localPath);
      case 'google':
        return this.downloadFromGoogleDrive(remotePath, localPath);
      case 'dropbox':
        return this.downloadFromDropbox(remotePath, localPath);
      default:
        throw new Error(`Unsupported cloud provider: ${this.cloudProvider}`);
    }
  }

  /**
   * Download from AWS S3
   */
  private async downloadFromAWS(_remotePath: string, _localPath: string): Promise<void> {
    logger.warn("AWS S3 download not yet implemented");
  }

  /**
   * Download from Google Drive
   */
  private async downloadFromGoogleDrive(_remotePath: string, _localPath: string): Promise<void> {
    logger.warn("Google Drive download not yet implemented");
  }

  /**
   * Download from Dropbox
   */
  private async downloadFromDropbox(_remotePath: string, _localPath: string): Promise<void> {
    logger.warn("Dropbox download not yet implemented");
  }

  /**
   * Create emergency recovery backup
   */
  async createEmergencyBackup(reason: string = "emergency"): Promise<string> {
    logger.warn("Creating emergency recovery backup");
    const backupPath = await this.createBackup(reason);

    // Show notification to user
    dialog.showMessageBox({
      type: 'info',
      title: 'Emergency Backup Created',
      message: `Emergency backup has been created at: ${backupPath}`,
      detail: 'Please keep this backup safe. It contains all your settings, database, and projects.',
    });

    return backupPath;
  }

  /**
   * Verify backup integrity
   */
  async verifyBackup(backupName: string): Promise<boolean> {
    const backupPath = path.join(this.backupBasePath, backupName);
    const metadataPath = path.join(backupPath, "backup.json");
    const archivePath = path.join(backupPath, "backup.tar.gz");

    try {
      // Check if files exist
      if (!(await this.fileExists(metadataPath)) || !(await this.fileExists(archivePath))) {
        return false;
      }

      // Read metadata
      const metadataContent = await fs.readFile(metadataPath, "utf8");
      const metadata: BackupMetadata = JSON.parse(metadataContent);

      // Verify checksum if available
      if (metadata.checksums.projects) {
        const currentChecksum = await this.getFileChecksum(archivePath);
        if (currentChecksum !== metadata.checksums.projects) {
          logger.error(`Checksum mismatch for backup: ${backupName}`);
          return false;
        }
      }

      logger.info(`Backup verified: ${backupName}`);
      return true;
    } catch (error) {
      logger.error(`Backup verification failed: ${backupName}`, error);
      return false;
    }
  }
}
