import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  isJobPlatform,
  type ApplicationRecord,
  type ApplicationStats,
  type ApplicationStatus,
  type ClearApplicationsScope,
  type JobPlatform,
  type NewApplicationRecord,
  type PlatformSessionRecord,
  type UserBotSettings,
} from '../types/contracts.js';
import {
  sanitizeExternalUrl,
  validateStoredUserSettings,
} from '../validation/schemas.js';

export type {
  ApplicationRecord,
  ApplicationStats,
  ApplicationStatus,
  ClearApplicationsScope,
  JobPlatform,
  NewApplicationRecord,
  PlatformSessionRecord,
  UserBotSettings,
};

/**
 * Servicio de persistencia en SQLite para registrar vacantes planeadas, descartadas,
 * listas para validar y enviadas por plataforma, además del historial de sesiones.
 */
export class DbService {
  private readonly db: Database.Database;
  private mutationVersion = 0;

  constructor(dbPath: string) {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true });

    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('foreign_keys = ON');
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

      CREATE INDEX IF NOT EXISTS idx_applications_platform_status_updated
        ON applications(platform, status, updated_at DESC);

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
  hasBeenProcessed(url: string, platform: JobPlatform = 'linkedin', jobId?: string): boolean {
    if (jobId) {
      const byJobId = this.db
        .prepare<[JobPlatform, string], { id: number }>(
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
    const safeUrl = sanitizeExternalUrl(record.url);
    if (!safeUrl) {
      throw new Error('URL de vacante inválida o con protocolo no permitido.');
    }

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
      url: safeUrl,
      title: record.title,
      company: record.company,
      location: record.location ?? null,
      status: record.status,
      reason: record.reason ?? null,
      score: Math.max(0, Math.min(100, Math.round(record.score ?? 0))),
      roleDetected: record.roleDetected ?? null,
      descriptionSnippet: record.descriptionSnippet ?? null,
    });
    this.mutationVersion += 1;
  }

  /**
   * Actualiza estado y motivo opcional por URL.
   */
  updateStatus(url: string, status: ApplicationStatus, reason?: string): boolean {
    if (reason !== undefined) {
      const info = this.db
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
      if (info.changes > 0) {
        this.mutationVersion += 1;
      }
      return info.changes > 0;
    }

    const info = this.db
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
    if (info.changes > 0) {
      this.mutationVersion += 1;
    }
    return info.changes > 0;
  }

  /**
   * Actualiza atómicamente estado, motivo y/o notas por ID numérico.
   * Devuelve false si no existe ninguna fila con ese ID.
   */
  updateApplicationById(
    id: number,
    updates: { status?: ApplicationStatus; reason?: string; notes?: string },
  ): boolean {
    const sets: string[] = [];
    const params: Array<string | number> = [];

    if (updates.status !== undefined) {
      sets.push('status = ?');
      params.push(updates.status);
      sets.push(
        `applied_at = CASE
           WHEN ? = 'enviada' THEN COALESCE(applied_at, datetime('now', 'localtime'))
           ELSE applied_at
         END`,
      );
      params.push(updates.status);
    }

    if (updates.reason !== undefined) {
      sets.push('reason = ?');
      params.push(updates.reason);
    }

    if (updates.notes !== undefined) {
      sets.push('notes = ?');
      params.push(updates.notes);
    }

    if (sets.length === 0) {
      return false;
    }

    sets.push("updated_at = datetime('now', 'localtime')");
    params.push(id);

    const info = this.db
      .prepare<Array<string | number>>(
        `UPDATE applications SET ${sets.join(', ')} WHERE id = ?`,
      )
      .run(...params);

    if (info.changes > 0) {
      this.mutationVersion += 1;
    }
    return info.changes > 0;
  }

  deleteApplicationById(id: number): boolean {
    const info = this.db.prepare<[number]>('DELETE FROM applications WHERE id = ?').run(id);
    if (info.changes > 0) {
      this.mutationVersion += 1;
    }
    return info.changes > 0;
  }

  updateStatusById(id: number, status: ApplicationStatus, reason?: string): boolean {
    return this.updateApplicationById(id, { status, reason });
  }

  updateNotesById(id: number, notes: string): boolean {
    return this.updateApplicationById(id, { notes });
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
    platform?: JobPlatform | 'all';
    status?: ApplicationStatus;
    limit?: number;
    offset?: number;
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
    const limit = Math.max(1, Math.min(5000, filters?.limit ?? 100));
    const offset = Math.max(0, filters?.offset ?? 0);
    params.push(limit, offset);

    return this.db
      .prepare<Array<string | number>, ApplicationRecord>(
        `SELECT id, platform, job_id, url, title, company, location, status, reason,
                score, role_detected, description_snippet, applied_at, notes, created_at, updated_at
         FROM applications
         ${whereClause}
         ORDER BY COALESCE(applied_at, updated_at) DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params);
  }

  getApplicationsCount(filters?: {
    platform?: JobPlatform | 'all';
    status?: ApplicationStatus;
  }): number {
    const clauses: string[] = [];
    const params: string[] = [];

    if (filters?.platform && filters.platform !== 'all') {
      clauses.push('platform = ?');
      params.push(filters.platform);
    }
    if (filters?.status) {
      clauses.push('status = ?');
      params.push(filters.status);
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const row = this.db
      .prepare<string[], { total: number }>(`SELECT COUNT(*) AS total FROM applications ${whereClause}`)
      .get(...params);

    return row?.total ?? 0;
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

  getStatsByPlatform(): Record<JobPlatform, ApplicationStats> {
    const base: Record<JobPlatform, ApplicationStats> = {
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
      if (isJobPlatform(row.platform)) {
        base[row.platform] = {
          total: row.total,
          planeadas: row.planeadas ?? 0,
          descartadas: row.descartadas ?? 0,
          listasParaValidar: row.listasParaValidar ?? 0,
          enviadas: row.enviadas ?? 0,
        };
      }
    }

    return base;
  }

  recordPlatformLogin(platform: JobPlatform, userDataDir: string): void {
    this.db
      .prepare<[JobPlatform, string]>(
        `INSERT INTO platform_sessions (platform, last_login_at, user_data_dir)
         VALUES (?, datetime('now', 'localtime'), ?)
         ON CONFLICT(platform) DO UPDATE SET
           last_login_at = datetime('now', 'localtime'),
           user_data_dir = excluded.user_data_dir`,
      )
      .run(platform, userDataDir);
    this.mutationVersion += 1;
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
      const parsed: unknown = JSON.parse(row.value);
      return validateStoredUserSettings(parsed);
    } catch {
      return {};
    }
  }

  saveUserSettings(settings: UserBotSettings): UserBotSettings {
    const sanitized = validateStoredUserSettings(settings);
    const json = JSON.stringify(sanitized);
    this.db
      .prepare<[string, string]>(
        `INSERT INTO bot_settings (key, value, updated_at)
         VALUES (?, ?, datetime('now', 'localtime'))
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = datetime('now', 'localtime')`,
      )
      .run('profile_and_search', json);
    this.mutationVersion += 1;
    return sanitized;
  }

  clearUserSettings(): void {
    this.db.prepare<[string]>('DELETE FROM bot_settings WHERE key = ?').run('profile_and_search');
    this.mutationVersion += 1;
  }

  getDataVersion(): string {
    const appVer = this.db
      .prepare<[], { c: number; m: string | null; maxId: number | null }>(
        'SELECT COUNT(*) AS c, MAX(updated_at) AS m, MAX(id) AS maxId FROM applications',
      )
      .get();
    const sessVer = this.db
      .prepare<[], { c: number; m: string | null }>(
        'SELECT COUNT(*) AS c, MAX(last_login_at) AS m FROM platform_sessions',
      )
      .get();
    const setVer = this.db
      .prepare<[string], { u: string | null }>(
        'SELECT updated_at AS u FROM bot_settings WHERE key = ? LIMIT 1',
      )
      .get('profile_and_search');

    return `${this.mutationVersion}|${appVer?.c ?? 0}:${appVer?.m ?? ''}:${appVer?.maxId ?? 0}|${sessVer?.c ?? 0}:${sessVer?.m ?? ''}|${setVer?.u ?? ''}`;
  }

  getRecentApplications(limit = 15): ApplicationRecord[] {
    return this.getApplications({ limit });
  }

  /**
   * Elimina vacantes registradas según alcance:
   * - evaluated_only: borra planeada, lista_para_validar y descartada (conserva 'enviada').
   * - filtered: borra según filtros de platform y/o status.
   * - all: limpia por completo la tabla applications.
   */
  clearApplications(options: {
    scope: ClearApplicationsScope;
    platform?: JobPlatform;
    status?: ApplicationStatus;
  }): number {
    if (options.scope === 'all') {
      const info = this.db.prepare('DELETE FROM applications').run();
      if (info.changes > 0) {
        this.mutationVersion += 1;
      }
      return info.changes;
    }

    const clauses: string[] = [];
    const params: string[] = [];

    if (options.scope === 'evaluated_only') {
      clauses.push("status != 'enviada'");
      if (options.platform) {
        clauses.push('platform = ?');
        params.push(options.platform);
      }
    } else {
      if (options.platform) {
        clauses.push('platform = ?');
        params.push(options.platform);
      }
      if (options.status) {
        clauses.push('status = ?');
        params.push(options.status);
      }
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const info = this.db
      .prepare<string[]>(`DELETE FROM applications ${whereClause}`)
      .run(...params);
    if (info.changes > 0) {
      this.mutationVersion += 1;
    }
    return info.changes;
  }

  close(): void {
    this.db.close();
  }
}
