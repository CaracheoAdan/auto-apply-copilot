import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getEffectiveProfileAndConfig, getServerPort } from '../config/profile.js';
import { createScraper } from '../scrapers/factory.js';
import { AiService } from '../services/ai.service.js';
import { CvService } from '../services/cv.service.js';
import type { DbService } from '../services/db.service.js';
import {
  isApplicationStatus,
  isJobPlatform,
  type JobPlatform,
} from '../types/contracts.js';
import { WebInteractionBridge } from '../utils/interaction.js';
import {
  assertPlainObject,
  escapeCsvCell,
  HttpError,
  validateApplyPlannedPayload,
  validateClearApplicationsPayload,
  validateLoginPayload,
  validatePaginationParams,
  validatePatchApplicationPayload,
  validatePreviewPayload,
  validatePromptResponsePayload,
  validateSettingsPayload,
} from '../validation/schemas.js';

interface ActiveTaskState {
  id: string;
  kind: 'login' | 'preview' | 'apply';
  label: string;
  status: 'running' | 'completed' | 'cancelled' | 'error';
  startedAt: string;
  finishedAt?: string;
  error?: string;
  bridge: WebInteractionBridge;
}

interface CachedCvState {
  mtimeMs: number;
  size: number;
  filePath: string;
  text: string;
  charCount: number;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

const ASSET_MIME_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
};

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const HTML_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

function resolvePublicDir(): string {
  const fromCwd = path.resolve(process.cwd(), 'public');
  if (fs.existsSync(fromCwd)) {
    return fromCwd;
  }
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(__dirname, '..', '..', 'public');
}

function buildSecurityHeaders(isHtml = false): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Cache-Control': 'no-store',
  };
  if (isHtml) {
    headers['Content-Security-Policy'] = HTML_CSP;
  }
  return headers;
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...buildSecurityHeaders(false),
    'Content-Type': 'application/json; charset=utf-8',
    ...extraHeaders,
  });
  res.end(body);
}

function parsePositiveSafeId(raw: string): number {
  const id = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new HttpError(400, 'ID de vacante inválido.');
  }
  return id;
}

function timingSafeTokenMatch(expected: string, provided: string): boolean {
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

async function readBodyBuffer(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpError(413, `El cuerpo de la petición excede el límite de ${maxBytes} bytes.`);
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks);
}

async function readJsonObjectBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const buf = await readBodyBuffer(req, 1024 * 1024);
  if (buf.length === 0) {
    return {};
  }
  const contentType =
    String(req.headers['content-type'] ?? '')
      .split(';')[0]
      ?.trim()
      .toLowerCase() ?? '';
  if (contentType !== 'application/json') {
    throw new HttpError(415, 'Content-Type inválido. Se requiere application/json.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'El cuerpo de la petición no es un JSON válido.');
  }
  return assertPlainObject(parsed);
}

export interface StartedWebServer {
  server: http.Server;
  url: string;
  close: () => Promise<void>;
}

/**
 * Inicia el Panel Web Local (http://127.0.0.1:PORT) con aislamiento anti-CSRF,
 * validación estricta de fronteras, cabeceras de seguridad y control Human-in-the-loop.
 */
export async function startWebServer(deps: {
  db: DbService;
  port?: number;
}): Promise<StartedWebServer> {
  const { db } = deps;
  const requestedPort = deps.port ?? getServerPort();
  const cvService = new CvService();
  const publicDir = resolvePublicDir();
  const publicHtmlPath = path.join(publicDir, 'index.html');
  const publicAssetsDir = path.join(publicDir, 'assets');
  const publicAssetsRealDir = fs.existsSync(publicAssetsDir)
    ? fs.realpathSync(publicAssetsDir)
    : publicAssetsDir;
  const csrfToken = crypto.randomBytes(24).toString('hex');

  let actualPort = requestedPort;
  let activeTask: ActiveTaskState | null = null;
  let cachedCv: CachedCvState | null = null;
  const rateBuckets = new Map<string, RateBucket>();

  function isAllowedHost(hostHeader: string | undefined): boolean {
    if (!hostHeader) {
      return false;
    }
    const lower = hostHeader.trim().toLowerCase();
    const expected = [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`];
    if (actualPort === 80) {
      expected.push('127.0.0.1', 'localhost');
    }
    return expected.includes(lower);
  }

  function isAllowedOrigin(originHeader: string): boolean {
    const lower = originHeader.trim().toLowerCase();
    const expected = [`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`];
    if (actualPort === 80) {
      expected.push('http://127.0.0.1', 'http://localhost');
    }
    return expected.includes(lower);
  }

  function assertRequestSecurity(req: http.IncomingMessage, pathname: string, method: string): void {
    if (!isAllowedHost(req.headers.host)) {
      throw new HttpError(403, 'Cabecera Host no autorizada.');
    }

    if (!pathname.startsWith('/api/')) {
      return;
    }

    const fetchSiteHeader = req.headers['sec-fetch-site'];
    if (typeof fetchSiteHeader === 'string') {
      const normalized = fetchSiteHeader.trim().toLowerCase();
      if (normalized !== 'same-origin' && normalized !== 'none') {
        throw new HttpError(403, 'Solicitud bloqueada por política Sec-Fetch-Site.');
      }
    }

    const originHeader = req.headers.origin;
    if (typeof originHeader === 'string' && !isAllowedOrigin(originHeader)) {
      throw new HttpError(403, 'Origen no autorizado.');
    }

    if (MUTATING_METHODS.has(method)) {
      const rawToken = req.headers['x-copilot-token'];
      const provided = typeof rawToken === 'string' ? rawToken.trim() : '';
      if (!provided || !timingSafeTokenMatch(csrfToken, provided)) {
        throw new HttpError(403, 'Token anti-CSRF inválido o ausente.');
      }
    }
  }

  function enforceRateLimit(bucketKey: string, res: http.ServerResponse, maxPerMin = 25): boolean {
    const now = Date.now();
    if (rateBuckets.size > 20) {
      for (const [key, entry] of rateBuckets) {
        if (entry.resetAt <= now) {
          rateBuckets.delete(key);
        }
      }
    }
    const existing = rateBuckets.get(bucketKey);
    if (!existing || existing.resetAt <= now) {
      rateBuckets.set(bucketKey, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    if (existing.count >= maxPerMin) {
      const retrySec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      sendJson(
        res,
        429,
        { error: `Demasiadas solicitudes en ${bucketKey}. Espera ${retrySec}s.` },
        { 'Retry-After': String(retrySec), Connection: 'close' },
      );
      return false;
    }
    existing.count += 1;
    return true;
  }

  async function getCvSnapshot(): Promise<{
    exists: boolean;
    filePath: string;
    fileName: string;
    mtimeMs: number;
    charCount: number;
    previewText: string;
    fullText: string;
    error?: string;
  }> {
    const { profile } = getEffectiveProfileAndConfig(db);
    const fileName = path.basename(profile.cvPath);

    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(profile.cvPath);
      if (!stat.isFile()) {
        throw new Error('Not a file');
      }
    } catch {
      cachedCv = null;
      return {
        exists: false,
        filePath: profile.cvPath,
        fileName,
        mtimeMs: 0,
        charCount: 0,
        previewText: '',
        fullText: '',
      };
    }

    try {
      if (
        cachedCv &&
        cachedCv.filePath === profile.cvPath &&
        cachedCv.mtimeMs === stat.mtimeMs &&
        cachedCv.size === stat.size
      ) {
        return {
          exists: true,
          filePath: cachedCv.filePath,
          fileName,
          mtimeMs: stat.mtimeMs,
          charCount: cachedCv.charCount,
          previewText: cachedCv.text.slice(0, 1800),
          fullText: cachedCv.text,
        };
      }

      const loaded = await cvService.loadCv(profile.cvPath);
      cachedCv = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        filePath: loaded.filePath,
        text: loaded.text,
        charCount: loaded.charCount,
      };
      return {
        exists: true,
        filePath: loaded.filePath,
        fileName,
        mtimeMs: stat.mtimeMs,
        charCount: loaded.charCount,
        previewText: loaded.text.slice(0, 1800),
        fullText: loaded.text,
      };
    } catch (error) {
      const rawMsg = error instanceof Error ? error.message : String(error);
      const safeMsg = rawMsg.split(profile.cvPath).join(fileName);
      return {
        exists: true,
        filePath: profile.cvPath,
        fileName,
        mtimeMs: stat.mtimeMs,
        charCount: 0,
        previewText: '',
        fullText: '',
        error: safeMsg,
      };
    }
  }

  function ensureNoRunningTask(res: http.ServerResponse): boolean {
    if (activeTask && activeTask.status === 'running') {
      sendJson(res, 409, {
        error: `Ya hay una tarea en curso (${activeTask.label}). Complétala o deténla primero.`,
      });
      return false;
    }
    return true;
  }

  async function requireAiAndCvReady(res: http.ServerResponse): Promise<{
    profile: ReturnType<typeof getEffectiveProfileAndConfig>['profile'];
    config: ReturnType<typeof getEffectiveProfileAndConfig>['config'];
    cvFullText: string;
  } | null> {
    const { profile, config } = getEffectiveProfileAndConfig(db);
    if (!config.geminiApiKey || config.geminiApiKey === 'tu_api_key_de_google_ai_studio') {
      sendJson(res, 400, { error: 'GEMINI_API_KEY no está configurada en .env.' });
      return null;
    }

    const cv = await getCvSnapshot();
    if (!cv.exists || !cv.fullText) {
      sendJson(res, 400, {
        error: cv.error ?? 'Primero sube tu archivo cv.pdf antes de continuar.',
      });
      return null;
    }

    return { profile, config, cvFullText: cv.fullText };
  }

  function launchBackgroundTask(
    kind: ActiveTaskState['kind'],
    label: string,
    runner: (bridge: WebInteractionBridge) => Promise<void>,
  ): ActiveTaskState {
    const bridge = new WebInteractionBridge();
    const task: ActiveTaskState = {
      id: crypto.randomUUID(),
      kind,
      label,
      status: 'running',
      startedAt: new Date().toISOString(),
      bridge,
    };
    activeTask = task;

    void runner(bridge)
      .then(() => {
        if (bridge.isCancelled()) {
          task.status = 'cancelled';
          task.finishedAt = new Date().toISOString();
          bridge.log(`\n[Tarea detenida] ${label}`);
          return;
        }
        task.status = 'completed';
        task.finishedAt = new Date().toISOString();
        bridge.log(`\n[Tarea finalizada] ${label}`);
      })
      .catch((error: unknown) => {
        if (bridge.isCancelled()) {
          task.status = 'cancelled';
          task.finishedAt = new Date().toISOString();
          bridge.log(`\n[Tarea detenida] ${label}`);
          return;
        }
        const msg = error instanceof Error ? error.message : String(error);
        task.status = 'error';
        task.error = msg;
        task.finishedAt = new Date().toISOString();
        bridge.error(`\n[Error en tarea] ${msg}`);
      });

    return task;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method ?? 'GET';
      const parsedUrl = new URL(req.url ?? '/', `http://127.0.0.1:${actualPort}`);
      const pathname = parsedUrl.pathname;

      assertRequestSecurity(req, pathname, method);

      // 1. Servir UI HTML con inyección de token anti-CSRF y CSP estricta
      if (method === 'GET' && pathname === '/') {
        let rawHtml: string;
        try {
          rawHtml = await fs.promises.readFile(publicHtmlPath, 'utf8');
        } catch {
          sendJson(res, 404, { error: 'No se encontró public/index.html' });
          return;
        }
        const html = rawHtml.replace(
          '<meta name="copilot-csrf" content="" />',
          `<meta name="copilot-csrf" content="${csrfToken}" />`,
        );
        res.writeHead(200, {
          ...buildSecurityHeaders(true),
          'Content-Type': 'text/html; charset=utf-8',
        });
        res.end(html);
        return;
      }

      // 1b. Servir assets estáticos seguros bajo /assets/ (asíncrono + realpath anti-symlink)
      if (method === 'GET' && pathname.startsWith('/assets/')) {
        const rawUrl = req.url ?? '';
        if (rawUrl.includes('..') || pathname.includes('..') || pathname.includes('\\')) {
          sendJson(res, 403, { error: 'Acceso denegado.' });
          return;
        }

        const relativeAsset = pathname.slice('/assets/'.length);
        const resolvedAsset = path.resolve(publicAssetsDir, relativeAsset);
        const assetsRootPrefix = `${publicAssetsDir}${path.sep}`;
        if (!relativeAsset || !resolvedAsset.startsWith(assetsRootPrefix)) {
          sendJson(res, 404, { error: 'Recurso no encontrado.' });
          return;
        }

        let realAsset: string;
        try {
          realAsset = await fs.promises.realpath(resolvedAsset);
          const stat = await fs.promises.stat(realAsset);
          if (!stat.isFile()) {
            sendJson(res, 404, { error: 'Recurso no encontrado.' });
            return;
          }
        } catch {
          sendJson(res, 404, { error: 'Recurso no encontrado.' });
          return;
        }

        const realRootPrefix = `${publicAssetsRealDir}${path.sep}`;
        if (!realAsset.startsWith(realRootPrefix)) {
          sendJson(res, 403, { error: 'Acceso denegado.' });
          return;
        }

        const ext = path.extname(realAsset).toLowerCase();
        const mimeType = ASSET_MIME_TYPES[ext];
        if (!mimeType) {
          sendJson(res, 403, { error: 'Tipo de archivo no permitido.' });
          return;
        }

        const assetContent = await fs.promises.readFile(realAsset);
        res.writeHead(200, {
          ...buildSecurityHeaders(false),
          'Content-Type': mimeType,
        });
        res.end(assetContent);
        return;
      }

      // 2. Estado completo del Dashboard con soporte ETag / 304
      if (method === 'GET' && pathname === '/api/state') {
        const cv = await getCvSnapshot();
        const dataVersion = db.getDataVersion();
        const taskFingerprint = activeTask
          ? `${activeTask.id}:${activeTask.status}:${activeTask.bridge.getLogSequence()}:${activeTask.bridge.getPendingPrompt()?.id ?? ''}:${activeTask.error ?? ''}`
          : 'none';
        const rawFingerprint = `${dataVersion}|${cv.exists}:${cv.mtimeMs}:${cv.charCount}:${cv.error ?? ''}|${taskFingerprint}`;
        const etag = `W/"${crypto.createHash('sha1').update(rawFingerprint).digest('hex')}"`;

        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304, {
            ...buildSecurityHeaders(false),
            ETag: etag,
          });
          res.end();
          return;
        }

        const { profile, config, hasCustomSettings } = getEffectiveProfileAndConfig(db);
        const sessions = db.getPlatformSessions().map((s) => ({
          platform: s.platform,
          last_login_at: s.last_login_at,
        }));
        const statsByPlatform = db.getStatsByPlatform();
        const totals = db.getStats();
        const applications = db.getApplications({ limit: 250 });

        const geminiConfigured = Boolean(
          config.geminiApiKey && config.geminiApiKey !== 'tu_api_key_de_google_ai_studio',
        );

        sendJson(
          res,
          200,
          {
            cv: {
              exists: cv.exists,
              fileName: cv.fileName,
              charCount: cv.charCount,
              previewText: cv.previewText,
              error: cv.error,
            },
            sessions,
            config: {
              geminiConfigured,
              geminiModel: config.geminiModel,
              searchQueries: config.searchQueries,
              searchLocations: config.searchLocations,
              allowRemote: profile.allowRemote,
              excludedRoles: profile.excludedRoles,
              maxApplicationsPerRun: config.maxApplicationsPerRun,
              expectedSalary: profile.expectedSalary,
              minVisibleSalary: profile.minVisibleSalary,
              yearsOfExperience: profile.yearsOfExperience,
              candidateName: profile.fullName,
              customProfileNotes: profile.customProfileNotes,
              hasCustomSettings,
            },
            statsByPlatform,
            totals,
            applications,
            activeTask: activeTask
              ? {
                  id: activeTask.id,
                  kind: activeTask.kind,
                  label: activeTask.label,
                  status: activeTask.status,
                  startedAt: activeTask.startedAt,
                  finishedAt: activeTask.finishedAt,
                  error: activeTask.error,
                  logs: activeTask.bridge.getLogs(),
                  pendingPrompt: activeTask.bridge.getPendingPrompt(),
                }
              : null,
          },
          { ETag: etag },
        );
        return;
      }

      // 2b. Listado paginado de vacantes
      if (method === 'GET' && pathname === '/api/applications') {
        const filters = validatePaginationParams(parsedUrl.searchParams);
        const items = db.getApplications(filters);
        const total = db.getApplicationsCount({
          platform: filters.platform,
          status: filters.status,
        });
        sendJson(res, 200, {
          items,
          total,
          limit: filters.limit,
          offset: filters.offset,
        });
        return;
      }

      // 2b-bis. Limpiar historial de vacantes (conservando enviadas, por filtro o todo)
      if (method === 'DELETE' && pathname === '/api/applications') {
        if (!enforceRateLimit('clear-apps', res, 20)) {
          return;
        }
        if (!ensureNoRunningTask(res)) {
          return;
        }

        const rawBody = await readJsonObjectBody(req);
        const payload = validateClearApplicationsPayload(rawBody);
        const deletedCount = db.clearApplications(payload);
        sendJson(res, 200, { ok: true, deletedCount });
        return;
      }

      // 2c. Leer, guardar o restablecer configuración personalizada
      if (method === 'GET' && pathname === '/api/settings') {
        const { profile, config, hasCustomSettings } = getEffectiveProfileAndConfig(db);
        sendJson(res, 200, {
          hasCustomSettings,
          settings: {
            candidateName: profile.fullName,
            searchQueries: config.searchQueries,
            searchLocations: config.searchLocations,
            allowRemote: profile.allowRemote,
            excludedRoles: profile.excludedRoles,
            expectedSalary: profile.expectedSalary,
            minVisibleSalary: profile.minVisibleSalary,
            yearsOfExperience: profile.yearsOfExperience,
            customProfileNotes: profile.customProfileNotes,
          },
        });
        return;
      }

      if (method === 'PUT' && pathname === '/api/settings') {
        const rawBody = await readJsonObjectBody(req);
        const currentEffective = getEffectiveProfileAndConfig(db).profile;
        const validated = validateSettingsPayload(rawBody, {
          expectedSalary: currentEffective.expectedSalary,
          minVisibleSalary: currentEffective.minVisibleSalary,
        });

        const existing = db.getUserSettings();
        const updated = { ...existing, ...validated };
        db.saveUserSettings(updated);

        const effective = getEffectiveProfileAndConfig(db);
        sendJson(res, 200, {
          ok: true,
          hasCustomSettings: effective.hasCustomSettings,
          settings: {
            candidateName: effective.profile.fullName,
            searchQueries: effective.config.searchQueries,
            searchLocations: effective.config.searchLocations,
            allowRemote: effective.profile.allowRemote,
            excludedRoles: effective.profile.excludedRoles,
            expectedSalary: effective.profile.expectedSalary,
            minVisibleSalary: effective.profile.minVisibleSalary,
            yearsOfExperience: effective.profile.yearsOfExperience,
            customProfileNotes: effective.profile.customProfileNotes,
          },
        });
        return;
      }

      if (method === 'DELETE' && pathname === '/api/settings') {
        db.clearUserSettings();
        sendJson(res, 200, { ok: true });
        return;
      }

      // 3. Subir cv.pdf de forma atómica (validando PDF en memoria antes de tocar disco)
      if (method === 'POST' && pathname === '/api/cv') {
        if (!enforceRateLimit('cv-upload', res, 20)) {
          return;
        }
        if (!ensureNoRunningTask(res)) {
          return;
        }

        const cvContentType =
          String(req.headers['content-type'] ?? '')
            .split(';')[0]
            ?.trim()
            .toLowerCase() ?? '';
        if (cvContentType !== 'application/pdf') {
          throw new HttpError(415, 'Content-Type inválido. Se requiere application/pdf.');
        }

        const { profile } = getEffectiveProfileAndConfig(db);
        const buf = await readBodyBuffer(req, 15 * 1024 * 1024);

        let parsed: { text: string; charCount: number };
        try {
          parsed = await cvService.parseBuffer(buf, path.basename(profile.cvPath));
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'PDF inválido.';
          throw new HttpError(400, msg);
        }

        const cvDir = path.dirname(profile.cvPath);
        await fs.promises.mkdir(cvDir, { recursive: true });
        const tmpPath = path.join(cvDir, `.cv-${crypto.randomUUID()}.tmp`);

        try {
          await fs.promises.writeFile(tmpPath, buf);
          await fs.promises.rename(tmpPath, profile.cvPath);
        } catch (writeErr) {
          await fs.promises.unlink(tmpPath).catch(() => {});
          throw writeErr;
        }

        cachedCv = null;
        const stat = await fs.promises.stat(profile.cvPath);
        cachedCv = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          filePath: profile.cvPath,
          text: parsed.text,
          charCount: parsed.charCount,
        };

        sendJson(res, 200, {
          ok: true,
          fileName: path.basename(profile.cvPath),
          charCount: parsed.charCount,
          previewText: parsed.text.slice(0, 1800),
        });
        return;
      }

      // 4. Iniciar sesión manual en una plataforma
      if (method === 'POST' && pathname === '/api/login') {
        if (!enforceRateLimit('bot-launch', res, 25)) {
          return;
        }
        if (!ensureNoRunningTask(res)) {
          return;
        }
        const rawBody = await readJsonObjectBody(req);
        const { platform } = validateLoginPayload(rawBody);
        const { profile, config } = getEffectiveProfileAndConfig(db);

        const task = launchBackgroundTask('login', `Login manual en ${platform}`, async (bridge) => {
          const ai = new AiService(config.geminiApiKey, config.geminiModel, profile, '', {
            isCancelled: () => bridge.isCancelled(),
          });
          const scraper = createScraper(platform, {
            profile,
            config,
            ai,
            db,
            interaction: bridge,
          });
          await scraper.runLoginMode();
        });

        sendJson(res, 202, { ok: true, taskId: task.id });
        return;
      }

      // 5. Vista Previa (Dry-Run) por plataformas seleccionadas
      if (method === 'POST' && pathname === '/api/preview') {
        if (!enforceRateLimit('bot-launch', res, 25)) {
          return;
        }
        if (!ensureNoRunningTask(res)) {
          return;
        }

        const ready = await requireAiAndCvReady(res);
        if (!ready) {
          return;
        }

        const rawBody = await readJsonObjectBody(req);
        const { platforms, locations, maxPerPlatform } = validatePreviewPayload(rawBody, {
          searchLocations: ready.config.searchLocations,
          maxApplicationsPerRun: ready.config.maxApplicationsPerRun,
        });

        const task = launchBackgroundTask(
          'preview',
          `Vista previa en ${platforms.join(', ')} (${locations.join(' | ')})`,
          async (bridge) => {
            const ai = new AiService(
              ready.config.geminiApiKey,
              ready.config.geminiModel,
              ready.profile,
              ready.cvFullText,
              { isCancelled: () => bridge.isCancelled() },
            );
            for (const platform of platforms) {
              if (bridge.isCancelled()) {
                break;
              }
              bridge.log(`\n=== Iniciando Vista Previa en ${platform.toUpperCase()} ===`);
              const scraper = createScraper(platform, {
                profile: ready.profile,
                config: ready.config,
                ai,
                db,
                interaction: bridge,
              });
              const result = await scraper.previewJobs(maxPerPlatform, locations);
              bridge.log(
                `[${platform.toUpperCase()}] Inspeccionadas: ${result.inspected} | Planeadas: ${result.planned} | Descartadas: ${result.discarded} | Errores: ${result.errors}`,
              );
            }
          },
        );

        sendJson(res, 202, { ok: true, taskId: task.id });
        return;
      }

      // 6. Postular a una vacante específica desde la Vista Previa
      const applyMatch = pathname.match(/^\/api\/apply\/(\d+)$/);
      if (method === 'POST' && applyMatch && applyMatch[1]) {
        if (!enforceRateLimit('bot-launch', res, 25)) {
          return;
        }
        if (!ensureNoRunningTask(res)) {
          return;
        }

        const appId = parsePositiveSafeId(applyMatch[1]);
        const record = db.getApplicationById(appId);
        if (!record) {
          sendJson(res, 404, { error: 'Vacante no encontrada en SQLite.' });
          return;
        }
        if (!isJobPlatform(record.platform)) {
          sendJson(res, 400, { error: `Plataforma no soportada: ${record.platform}` });
          return;
        }

        const ready = await requireAiAndCvReady(res);
        if (!ready) {
          return;
        }

        const platform = record.platform;
        const task = launchBackgroundTask(
          'apply',
          `Postulación asistida: ${record.title} (${platform})`,
          async (bridge) => {
            const ai = new AiService(
              ready.config.geminiApiKey,
              ready.config.geminiModel,
              ready.profile,
              ready.cvFullText,
              { isCancelled: () => bridge.isCancelled() },
            );
            const scraper = createScraper(platform, {
              profile: ready.profile,
              config: ready.config,
              ai,
              db,
              interaction: bridge,
            });
            await scraper.applyToJob(record.url, {
              jobId: record.job_id ?? undefined,
              title: record.title,
              company: record.company,
              location: record.location ?? undefined,
              reason: record.reason ?? undefined,
            });
          },
        );

        sendJson(res, 202, { ok: true, taskId: task.id });
        return;
      }

      // 7. Postular en lote a las vacantes planeadas (Human-in-the-loop)
      if (method === 'POST' && pathname === '/api/apply-planned') {
        if (!enforceRateLimit('bot-launch', res, 25)) {
          return;
        }
        if (!ensureNoRunningTask(res)) {
          return;
        }

        const rawBody = await readJsonObjectBody(req);
        const { platform: filterPlatform } = validateApplyPlannedPayload(rawBody);

        const ready = await requireAiAndCvReady(res);
        if (!ready) {
          return;
        }

        const planned = db.getApplications({
          platform: filterPlatform,
          status: 'planeada',
          limit: ready.config.maxApplicationsPerRun,
        });

        if (planned.length === 0) {
          sendJson(res, 400, {
            error: 'No hay vacantes en estado "planeada". Ejecuta primero una Vista Previa.',
          });
          return;
        }

        const task = launchBackgroundTask(
          'apply',
          `Postulación a ${planned.length} vacantes planeadas`,
          async (bridge) => {
            const ai = new AiService(
              ready.config.geminiApiKey,
              ready.config.geminiModel,
              ready.profile,
              ready.cvFullText,
              { isCancelled: () => bridge.isCancelled() },
            );
            for (const record of planned) {
              if (bridge.isCancelled()) {
                break;
              }
              if (!isJobPlatform(record.platform)) {
                continue;
              }
              bridge.log(`\n>>> Iniciando asistencia para: ${record.title} (${record.platform})`);
              const scraper = createScraper(record.platform, {
                profile: ready.profile,
                config: ready.config,
                ai,
                db,
                interaction: bridge,
              });
              await scraper.applyToJob(record.url, {
                jobId: record.job_id ?? undefined,
                title: record.title,
                company: record.company,
                location: record.location ?? undefined,
                reason: record.reason ?? undefined,
              });
            }
          },
        );

        sendJson(res, 202, { ok: true, taskId: task.id });
        return;
      }

      // 8. Exportar historial / Mis Postulaciones en CSV (UTF-8 con BOM + anti-formula injection)
      if (method === 'GET' && pathname === '/api/applications/export.csv') {
        const statusParam = parsedUrl.searchParams.get('status');
        if (statusParam !== null && statusParam !== '' && !isApplicationStatus(statusParam)) {
          throw new HttpError(400, 'Parámetro status inválido para exportación CSV.');
        }
        const statusFilter =
          statusParam && isApplicationStatus(statusParam) ? statusParam : undefined;
        const rows = db.getApplications({ status: statusFilter, limit: 5000 });

        const headers = [
          'Fecha Postulación',
          'Fecha Registro',
          'Plataforma',
          'Estado',
          'Puesto',
          'Empresa',
          'Ubicación',
          'Ajuste IA',
          'Rol Detectado',
          'Notas',
          'Análisis IA',
          'URL',
        ];

        const lines = [headers.map(escapeCsvCell).join(',')];
        for (const r of rows) {
          lines.push(
            [
              r.applied_at ?? '',
              r.created_at,
              r.platform,
              r.status,
              r.title,
              r.company,
              r.location ?? '',
              r.score,
              r.role_detected ?? '',
              r.notes ?? '',
              r.reason ?? '',
              r.url,
            ]
              .map(escapeCsvCell)
              .join(','),
          );
        }

        const csvBody = `\uFEFF${lines.join('\r\n')}`;
        res.writeHead(200, {
          ...buildSecurityHeaders(false),
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="mis-postulaciones.csv"',
        });
        res.end(csvBody);
        return;
      }

      // 8b. Actualizar atómicamente estado y/o notas en SQLite
      const patchMatch = pathname.match(/^\/api\/applications\/(\d+)$/);
      if (method === 'PATCH' && patchMatch && patchMatch[1]) {
        const appId = parsePositiveSafeId(patchMatch[1]);
        const rawBody = await readJsonObjectBody(req);
        const updates = validatePatchApplicationPayload(rawBody);

        const updated = db.updateApplicationById(appId, updates);
        if (!updated) {
          sendJson(res, 404, { error: 'Vacante no encontrada en SQLite.' });
          return;
        }

        sendJson(res, 200, { ok: true });
        return;
      }

      // 8c. Eliminar definitivamente una vacante por ID
      if (method === 'DELETE' && patchMatch && patchMatch[1]) {
        if (!ensureNoRunningTask(res)) {
          return;
        }
        const appId = parsePositiveSafeId(patchMatch[1]);
        const deleted = db.deleteApplicationById(appId);
        if (!deleted) {
          sendJson(res, 404, { error: 'Vacante no encontrada en SQLite.' });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      // 9. Responder al prompt / Freno de Seguridad desde el navegador
      if (method === 'POST' && pathname === '/api/prompt/respond') {
        if (!activeTask) {
          sendJson(res, 400, { error: 'No hay ninguna tarea activa.' });
          return;
        }
        const rawBody = await readJsonObjectBody(req);
        const { response } = validatePromptResponsePayload(rawBody);
        const resolved = activeTask.bridge.resolvePendingPrompt(response);
        if (!resolved) {
          sendJson(res, 400, { error: 'No hay ningún aviso pendiente por responder.' });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      // 10. Detener tarea en ejecución inmediatamente
      if (method === 'POST' && pathname === '/api/task/stop') {
        if (!activeTask || activeTask.status !== 'running') {
          sendJson(res, 400, { error: 'No hay ninguna tarea en ejecución para detener.' });
          return;
        }
        await activeTask.bridge.requestCancel();
        activeTask.status = 'cancelled';
        activeTask.finishedAt = new Date().toISOString();
        sendJson(res, 200, { ok: true });
        return;
      }

      sendJson(res, 404, { error: `Ruta no encontrada: ${method} ${pathname}` });
    } catch (error) {
      const closeHeaders = !req.complete ? { Connection: 'close' } : undefined;
      if (!req.complete) {
        req.resume();
      }
      if (error instanceof HttpError) {
        sendJson(res, error.statusCode, { error: error.publicMessage }, closeHeaders);
        return;
      }
      console.error('[WebServer Error]', error);
      sendJson(res, 500, { error: 'Error interno del servidor.' }, closeHeaders);
    }
  });

  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  actualPort = typeof address === 'object' && address ? address.port : requestedPort;
  const url = `http://127.0.0.1:${actualPort}`;

  return {
    server,
    url,
    close: async () => {
      if (activeTask && activeTask.status === 'running') {
        await activeTask.bridge.requestCancel();
        activeTask.status = 'cancelled';
        activeTask.finishedAt = new Date().toISOString();
      } else {
        activeTask?.bridge.cancelPending('Servidor detenido.');
      }
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeIdleConnections();
      });
    },
  };
}
