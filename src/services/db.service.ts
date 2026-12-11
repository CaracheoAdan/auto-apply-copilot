import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export type ApplicationStatus =
  | 'planeada'
  | 'descartada'
  | 'lista_para_validar'
  | 'enviada';

export interface ApplicationRecord {
  id: number;
  platform: string;
  job_id: string | null;
  url: string;
  title: string;
  company: string;
  location: string | null;
  status: ApplicationStatus;
  reason: string | null;
  score: number;
  role_detected: string | null;
  description_snippet: string | null;
  applied_at: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface UserBotSettings {
  candidateName?: string;
  searchQueries?: string[];
  searchLocations?: string[];
  allowRemote?: boolean;
  excludedRoles?: string[];
  expectedSalary?: number;
  minVisibleSalary?: number;
  yearsOfExperience?: number;
  customProfileNotes?: string;
}

export interface NewApplicationRecord {
  platform: string;
  jobId?: string;
  url: string;
  title: string;
  company: string;
  location?: string;
  status: ApplicationStatus;
  reason?: string;
  score?: number;
  roleDetected?: string;
  descriptionSnippet?: string;
}

export interface ApplicationStats {
  total: number;
  planeadas: number;
  descartadas: number;
  listasParaValidar: number;
  enviadas: number;
}

export interface PlatformSessionRecord {
  platform: string;
  last_login_at: string;
  user_data_dir: string;
}

/**
 * Servicio de persistencia en SQLite para registrar vacantes planeadas, descartadas,
 * listas para validar y enviadas por plataforma, además del historial de sesiones.
 */
export class DbService {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true });

    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.initSchema();
  }

  private initSchema(): void {
    const existingTable = this.db
      .prepare<[], { sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'applications'",
      )
      .get();

    if (!existingTable) {
      this.createApplicationsTable('applications');
    } else if (!existingTable.sql.includes("'planeada'")) {
      this.migrateLegacyApplicationsTable();
    } else {
      this.ensureExtraColumns();
    }

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_applications_platform_job_id
        ON applications(platform, job_id);

      CREATE INDEX IF NOT EXISTS idx_applications_status
        ON applications(status);

      CREATE TABLE IF NOT EXISTS platform_sessions (
        platform TEXT PRIMARY KEY,
        last_login_at TEXT NOT NULL,
        user_data_dir TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bot_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );
    `);
  }

  private createApplicationsTable(tableName: string): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ${tableName} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform TEXT NOT NULL DEFAULT 'linkedin',
        job_id TEXT,
        url TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        company TEXT NOT NULL,
        location TEXT,
        status TEXT NOT NULL CHECK (status IN ('planeada', 'descartada', 'lista_para_validar', 'enviada')),
        reason TEXT,
        score INTEGER NOT NULL DEFAULT 0,
        role_detected TEXT,
        description_snippet TEXT,
        applied_at TEXT,
        notes TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );
    `);
  }

  private ensureExtraColumns(): void {
    const columns = this.db
      .prepare<[], { name: string }>('PRAGMA table_info(applications)')
      .all()
      .map((col) => col.name);

    if (!columns.includes('score')) {
      this.db.exec('ALTER TABLE applications ADD COLUMN score INTEGER NOT NULL DEFAULT 0');
    }
    if (!columns.includes('role_detected')) {
      this.db.exec('ALTER TABLE applications ADD COLUMN role_detected TEXT');
    }
    if (!columns.includes('description_snippet')) {
      this.db.exec('ALTER TABLE applications ADD COLUMN description_snippet TEXT');
    }
    if (!columns.includes('applied_at')) {
      this.db.exec('ALTER TABLE applications ADD COLUMN applied_at TEXT');
    }
    if (!columns.includes('notes')) {
      this.db.exec('ALTER TABLE applications ADD COLUMN notes TEXT');
    }
  }

  private migrateLegacyApplicationsTable(): void {
    const existingCols = this.db
      .prepare<[], { name: string }>('PRAGMA table_info(applications)')
      .all()
      .map((col) => col.name);

    const hasScore = existingCols.includes('score');
    const hasRole = existingCols.includes('role_detected');
    const hasSnippet = existingCols.includes('description_snippet');

    const migrate = this.db.transaction(() => {
      this.createApplicationsTable('applications_v2');
      this.db.exec(`
        INSERT INTO applications_v2 (
          id, platform, job_id, url, title, company, location, status, reason,
          score, role_detected, description_snippet, created_at, updated_at
        )
        SELECT
          id,
          platform,
          job_id,
          url,
          title,
          company,
          location,
          status,
          reason,
          ${hasScore ? 'COALESCE(score, 0)' : '0'},
          ${hasRole ? 'role_detected' : 'NULL'},
          ${hasSnippet ? 'description_snippet' : 'NULL'},
          created_at,
          updated_at
        FROM applications;
      `);
      this.db.exec('DROP TABLE applications;');
      this.db.exec('ALTER TABLE applications_v2 RENAME TO applications;');
    });

    migrate();
  }

  /**
   * Verifica si la vacante ya fue evaluada/procesada previamente.
   */
  hasBeenProcessed(url: string, platform = 'linkedin', jobId?: string): boolean {
    if (jobId) {
      const byJobId = this.db
        .prepare<[string, string], { id: number }>(
          'SELECT id FROM applications WHERE platform = ? AND job_id = ? LIMIT 1',
        )
        .get(platform, jobId);
      if (byJobId) {
        return true;
      }
    }

    const byUrl = this.db
      .prepare<[string], { id: number }>('SELECT id FROM applications WHERE url = ? LIMIT 1')
      .get(url);

    return byUrl !== undefined;
  }

  /**
   * Inserta o actualiza el registro completo de una vacante.
   */
  upsertApplication(record: NewApplicationRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO applications (
        platform, job_id, url, title, company, location, status, reason,
        score, role_detected, description_snippet, applied_at
      )
      VALUES (
        @platform, @jobId, @url, @title, @company, @location, @status, @reason,
        @score, @roleDetected, @descriptionSnippet,
        CASE WHEN @status = 'enviada' THEN datetime('now', 'localtime') ELSE NULL END
      )
      ON CONFLICT(url) DO UPDATE SET
        platform = excluded.platform,
        job_id = COALESCE(excluded.job_id, applications.job_id),
        title = excluded.title,
        company = excluded.company,
        location = COALESCE(excluded.location, applications.location),
        status = excluded.status,
        reason = COALESCE(excluded.reason, applications.reason),
        score = CASE WHEN excluded.score > 0 THEN excluded.score ELSE applications.score END,
        role_detected = COALESCE(excluded.role_detected, applications.role_detected),
        description_snippet = COALESCE(excluded.description_snippet, applications.description_snippet),
        applied_at = CASE
          WHEN excluded.status = 'enviada' THEN COALESCE(applications.applied_at, datetime('now', 'localtime'))
          ELSE applications.applied_at
        END,
        updated_at = datetime('now', 'localtime')
    `);

    stmt.run({
      platform: record.platform,
      jobId: record.jobId ?? null,
      url: record.url,
      title: record.title,
      company: record.company,
      location: record.location ?? null,
      status: record.status,
      reason: record.reason ?? null,
      score: record.score ?? 0,
      roleDetected: record.roleDetected ?? null,
      descriptionSnippet: record.descriptionSnippet ?? null,
    });
  }

  /**
   * Actualiza estado y motivo opcional por URL.
   */
  updateStatus(url: string, status: ApplicationStatus, reason?: string): void {
    if (reason !== undefined) {
      this.db
        .prepare<[ApplicationStatus, string, ApplicationStatus, string]>(
          `UPDATE applications
           SET status = ?,
               reason = ?,
               applied_at = CASE
                 WHEN ? = 'enviada' THEN COALESCE(applied_at, datetime('now', 'localtime'))
                 ELSE applied_at
               END,
               updated_at = datetime('now', 'localtime')
           WHERE url = ?`,
        )
        .run(status, reason, status, url);
      return;
    }

    this.db
      .prepare<[ApplicationStatus, ApplicationStatus, string]>(
        `UPDATE applications
         SET status = ?,
             applied_at = CASE
               WHEN ? = 'enviada' THEN COALESCE(applied_at, datetime('now', 'localtime'))
               ELSE applied_at
             END,
             updated_at = datetime('now', 'localtime')
         WHERE url = ?`,
      )
      .run(status, status, url);
  }

  /**
   * Actualiza estado y motivo opcional por ID numérico.
   */
  updateStatusById(id: number, status: ApplicationStatus, reason?: string): void {
    if (reason !== undefined) {
      this.db
        .prepare<[ApplicationStatus, string, ApplicationStatus, number]>(
          `UPDATE applications
           SET status = ?,
               reason = ?,
               applied_at = CASE
                 WHEN ? = 'enviada' THEN COALESCE(applied_at, datetime('now', 'localtime'))
                 ELSE applied_at
               END,
               updated_at = datetime('now', 'localtime')
           WHERE id = ?`,
        )
        .run(status, reason, status, id);
      return;
    }

    this.db
      .prepare<[ApplicationStatus, ApplicationStatus, number]>(
        `UPDATE applications
         SET status = ?,
             applied_at = CASE
               WHEN ? = 'enviada' THEN COALESCE(applied_at, datetime('now', 'localtime'))
               ELSE applied_at
             END,
             updated_at = datetime('now', 'localtime')
         WHERE id = ?`,
      )
      .run(status, status, id);
  }

  updateNotesById(id: number, notes: string): void {
    this.db
      .prepare<[string, number]>(
        `UPDATE applications
         SET notes = ?, updated_at = datetime('now', 'localtime')
         WHERE id = ?`,
      )
      .run(notes, id);
  }

  getApplicationById(id: number): ApplicationRecord | undefined {
    return this.db
      .prepare<[number], ApplicationRecord>(
        `SELECT id, platform, job_id, url, title, company, location, status, reason,
                score, role_detected, description_snippet, applied_at, notes, created_at, updated_at
         FROM applications
         WHERE id = ?
         LIMIT 1`,
      )
      .get(id);
  }

  getApplications(filters?: {
    platform?: string;
    status?: ApplicationStatus;
    limit?: number;
  }): ApplicationRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filters?.platform && filters.platform !== 'all') {
      clauses.push('platform = ?');
      params.push(filters.platform);
    }
    if (filters?.status) {
      clauses.push('status = ?');
      params.push(filters.status);
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = filters?.limit ?? 100;
    params.push(limit);

    return this.db
      .prepare<Array<string | number>, ApplicationRecord>(
        `SELECT id, platform, job_id, url, title, company, location, status, reason,
                score, role_detected, description_snippet, applied_at, notes, created_at, updated_at
         FROM applications
         ${whereClause}
         ORDER BY COALESCE(applied_at, updated_at) DESC, id DESC
         LIMIT ?`,
      )
      .all(...params);
  }

  getStats(): ApplicationStats {
    const row = this.db
      .prepare<[], {
        total: number;
        planeadas: number | null;
        descartadas: number | null;
        listasParaValidar: number | null;
        enviadas: number | null;
      }>(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN status = 'planeada' THEN 1 ELSE 0 END) AS planeadas,
          SUM(CASE WHEN status = 'descartada' THEN 1 ELSE 0 END) AS descartadas,
          SUM(CASE WHEN status = 'lista_para_validar' THEN 1 ELSE 0 END) AS listasParaValidar,
          SUM(CASE WHEN status = 'enviada' THEN 1 ELSE 0 END) AS enviadas
        FROM applications
      `)
      .get();

    return {
      total: row?.total ?? 0,
      planeadas: row?.planeadas ?? 0,
      descartadas: row?.descartadas ?? 0,
      listasParaValidar: row?.listasParaValidar ?? 0,
      enviadas: row?.enviadas ?? 0,
    };
  }

  getStatsByPlatform(): Record<string, ApplicationStats> {
    const base: Record<string, ApplicationStats> = {
      linkedin: { total: 0, planeadas: 0, descartadas: 0, listasParaValidar: 0, enviadas: 0 },
      indeed: { total: 0, planeadas: 0, descartadas: 0, listasParaValidar: 0, enviadas: 0 },
      computrabajo: { total: 0, planeadas: 0, descartadas: 0, listasParaValidar: 0, enviadas: 0 },
    };

    const rows = this.db
      .prepare<[], {
        platform: string;
        total: number;
        planeadas: number | null;
        descartadas: number | null;
        listasParaValidar: number | null;
        enviadas: number | null;
      }>(`
        SELECT
          platform,
          COUNT(*) AS total,
          SUM(CASE WHEN status = 'planeada' THEN 1 ELSE 0 END) AS planeadas,
          SUM(CASE WHEN status = 'descartada' THEN 1 ELSE 0 END) AS descartadas,
          SUM(CASE WHEN status = 'lista_para_validar' THEN 1 ELSE 0 END) AS listasParaValidar,
          SUM(CASE WHEN status = 'enviada' THEN 1 ELSE 0 END) AS enviadas
        FROM applications
        GROUP BY platform
      `)
      .all();

    for (const row of rows) {
      base[row.platform] = {
        total: row.total,
        planeadas: row.planeadas ?? 0,
        descartadas: row.descartadas ?? 0,
        listasParaValidar: row.listasParaValidar ?? 0,
        enviadas: row.enviadas ?? 0,
      };
    }

    return base;
  }

  recordPlatformLogin(platform: string, userDataDir: string): void {
    this.db
      .prepare<[string, string]>(
        `INSERT INTO platform_sessions (platform, last_login_at, user_data_dir)
         VALUES (?, datetime('now', 'localtime'), ?)
         ON CONFLICT(platform) DO UPDATE SET
           last_login_at = datetime('now', 'localtime'),
           user_data_dir = excluded.user_data_dir`,
      )
      .run(platform, userDataDir);
  }

  getPlatformSessions(): PlatformSessionRecord[] {
    return this.db
      .prepare<[], PlatformSessionRecord>(
        'SELECT platform, last_login_at, user_data_dir FROM platform_sessions ORDER BY platform ASC',
      )
      .all();
  }

  getUserSettings(): UserBotSettings {
    const row = this.db
      .prepare<[string], { value: string }>(
        'SELECT value FROM bot_settings WHERE key = ? LIMIT 1',
      )
      .get('profile_and_search');

    if (!row?.value) {
      return {};
    }

    try {
      const parsed = JSON.parse(row.value) as UserBotSettings;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  saveUserSettings(settings: UserBotSettings): UserBotSettings {
    const json = JSON.stringify(settings);
    this.db
      .prepare<[string, string]>(
        `INSERT INTO bot_settings (key, value, updated_at)
         VALUES (?, ?, datetime('now', 'localtime'))
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = datetime('now', 'localtime')`,
      )
      .run('profile_and_search', json);
    return settings;
  }

  clearUserSettings(): void {
    this.db.prepare<[string]>('DELETE FROM bot_settings WHERE key = ?').run('profile_and_search');
  }

  getRecentApplications(limit = 15): ApplicationRecord[] {
    return this.getApplications({ limit });
  }

  close(): void {
    this.db.close();
  }
}
