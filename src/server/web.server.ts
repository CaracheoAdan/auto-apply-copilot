import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCandidateProfile, getRuntimeConfig } from '../config/profile.js';
import type { JobPlatform } from '../scrapers/base.scraper.js';
import { createScraper, SUPPORTED_PLATFORMS } from '../scrapers/factory.js';
import { AiService } from '../services/ai.service.js';
import { CvService } from '../services/cv.service.js';
import type { ApplicationStatus, DbService } from '../services/db.service.js';
import { WebInteractionBridge } from '../utils/interaction.js';

interface ActiveTaskState {
  id: string;
  kind: 'login' | 'preview' | 'apply';
  label: string;
  status: 'running' | 'completed' | 'error';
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

const VALID_STATUSES: readonly ApplicationStatus[] = [
  'planeada',
  'descartada',
  'lista_para_validar',
  'enviada',
];

function isJobPlatform(value: unknown): value is JobPlatform {
  return typeof value === 'string' && (SUPPORTED_PLATFORMS as readonly string[]).includes(value);
}

function isApplicationStatus(value: unknown): value is ApplicationStatus {
  return typeof value === 'string' && (VALID_STATUSES as readonly string[]).includes(value);
}

function resolvePublicDir(): string {
  const fromCwd = path.resolve(process.cwd(), 'public');
  if (fs.existsSync(fromCwd)) {
    return fromCwd;
  }
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(__dirname, '..', '..', 'public');
}

const ASSET_MIME_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
};

function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readBodyBuffer(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(`El cuerpo de la petición excede el límite de ${maxBytes} bytes.`);
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks);
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const buf = await readBodyBuffer(req, 1024 * 1024);
  if (buf.length === 0) {
    return {} as T;
  }
  return JSON.parse(buf.toString('utf8')) as T;
}

export interface StartedWebServer {
  server: http.Server;
  url: string;
  close: () => Promise<void>;
}

/**
 * Inicia el Panel Web Local (http://127.0.0.1:PORT) para subir cv.pdf,
 * abrir sesiones en LinkedIn/Indeed/Computrabajo, previsualizar postulaciones
 * y ejecutar el bot Human-in-the-loop.
 */
export async function startWebServer(deps: {
  db: DbService;
  port?: number;
}): Promise<StartedWebServer> {
  const { db } = deps;
  const port = deps.port ?? (Number.parseInt(process.env.PORT ?? '3000', 10) || 3000);
  const cvService = new CvService();
  const publicDir = resolvePublicDir();
  const publicHtmlPath = path.join(publicDir, 'index.html');
  const publicAssetsDir = path.join(publicDir, 'assets');

  let activeTask: ActiveTaskState | null = null;
  let cachedCv: CachedCvState | null = null;

  async function getCvSnapshot(): Promise<{
    exists: boolean;
    filePath: string;
    charCount: number;
    previewText: string;
    fullText: string;
    error?: string;
  }> {
    const profile = getCandidateProfile();
    if (!fs.existsSync(profile.cvPath)) {
      cachedCv = null;
      return {
        exists: false,
        filePath: profile.cvPath,
        charCount: 0,
        previewText: '',
        fullText: '',
      };
    }

    try {
      const stat = fs.statSync(profile.cvPath);
      if (
        cachedCv &&
        cachedCv.filePath === profile.cvPath &&
        cachedCv.mtimeMs === stat.mtimeMs &&
        cachedCv.size === stat.size
      ) {
        return {
          exists: true,
          filePath: cachedCv.filePath,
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
        charCount: loaded.charCount,
        previewText: loaded.text.slice(0, 1800),
        fullText: loaded.text,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        exists: true,
        filePath: profile.cvPath,
        charCount: 0,
        previewText: '',
        fullText: '',
        error: msg,
      };
    }
  }

  function ensureNoRunningTask(res: http.ServerResponse): boolean {
    if (activeTask && activeTask.status === 'running') {
      sendJson(res, 409, {
        error: `Ya hay una tarea en curso (${activeTask.label}). Complétala o responde al aviso pendiente primero.`,
      });
      return false;
    }
    return true;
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
        task.status = 'completed';
        task.finishedAt = new Date().toISOString();
        bridge.log(`\n[Tarea finalizada] ${label}`);
      })
      .catch((error: unknown) => {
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
      const parsedUrl = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      const pathname = parsedUrl.pathname;

      // 1. Servir UI HTML
      if (method === 'GET' && pathname === '/') {
        if (!fs.existsSync(publicHtmlPath)) {
          sendJson(res, 404, { error: 'No se encontró public/index.html' });
          return;
        }
        const html = await fs.promises.readFile(publicHtmlPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      // 1b. Servir assets estáticos seguros bajo /assets/
      if (method === 'GET' && pathname.startsWith('/assets/')) {
        const rawUrl = req.url ?? '';
        if (rawUrl.includes('..') || pathname.includes('..') || pathname.includes('\\')) {
          sendJson(res, 403, { error: 'Acceso denegado.' });
          return;
        }

        const relativeAsset = pathname.slice('/assets/'.length);
        const resolvedAsset = path.resolve(publicAssetsDir, relativeAsset);
        const assetsRootPrefix = `${publicAssetsDir}${path.sep}`;
        if (
          !relativeAsset ||
          !resolvedAsset.startsWith(assetsRootPrefix) ||
          !fs.existsSync(resolvedAsset) ||
          !fs.statSync(resolvedAsset).isFile()
        ) {
          sendJson(res, 404, { error: 'Recurso no encontrado.' });
          return;
        }

        const ext = path.extname(resolvedAsset).toLowerCase();
        const mimeType = ASSET_MIME_TYPES[ext];
        if (!mimeType) {
          sendJson(res, 403, { error: 'Tipo de archivo no permitido.' });
          return;
        }

        const assetContent = await fs.promises.readFile(resolvedAsset);
        res.writeHead(200, {
          'Content-Type': mimeType,
          'Cache-Control': 'no-store',
        });
        res.end(assetContent);
        return;
      }

      // 2. Estado completo del Dashboard
      if (method === 'GET' && pathname === '/api/state') {
        const config = getRuntimeConfig();
        const profile = getCandidateProfile();
        const cv = await getCvSnapshot();
        const sessions = db.getPlatformSessions();
        const statsByPlatform = db.getStatsByPlatform();
        const totals = db.getStats();
        const applications = db.getApplications({ limit: 150 });

        const geminiConfigured = Boolean(
          config.geminiApiKey && config.geminiApiKey !== 'tu_api_key_de_google_ai_studio',
        );

        sendJson(res, 200, {
          cv: {
            exists: cv.exists,
            filePath: cv.filePath,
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
            maxApplicationsPerRun: config.maxApplicationsPerRun,
            expectedSalary: profile.expectedSalary,
            minVisibleSalary: profile.minVisibleSalary,
            candidateName: profile.fullName,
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
        });
        return;
      }

      // 3. Subir cv.pdf directo desde el navegador
      if (method === 'POST' && pathname === '/api/cv') {
        const profile = getCandidateProfile();
        const buf = await readBodyBuffer(req, 15 * 1024 * 1024);

        if (buf.length < 5 || !buf.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
          sendJson(res, 400, {
            error: 'El archivo enviado no parece ser un PDF válido (encabezado %PDF- ausente).',
          });
          return;
        }

        fs.mkdirSync(path.dirname(profile.cvPath), { recursive: true });
        await fs.promises.writeFile(profile.cvPath, buf);
        cachedCv = null;

        const loaded = await cvService.loadCv(profile.cvPath);
        const stat = fs.statSync(profile.cvPath);
        cachedCv = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          filePath: loaded.filePath,
          text: loaded.text,
          charCount: loaded.charCount,
        };

        sendJson(res, 200, {
          ok: true,
          filePath: loaded.filePath,
          charCount: loaded.charCount,
          previewText: loaded.text.slice(0, 1800),
        });
        return;
      }

      // 4. Iniciar sesión manual en una plataforma
      if (method === 'POST' && pathname === '/api/login') {
        if (!ensureNoRunningTask(res)) {
          return;
        }
        const body = await readJsonBody<{ platform?: unknown }>(req);
        if (!isJobPlatform(body.platform)) {
          sendJson(res, 400, {
            error: 'Plataforma inválida. Usa linkedin, indeed o computrabajo.',
          });
          return;
        }

        const platform = body.platform;
        const config = getRuntimeConfig();
        const profile = getCandidateProfile();

        const task = launchBackgroundTask('login', `Login manual en ${platform}`, async (bridge) => {
          const ai = new AiService(config.geminiApiKey, config.geminiModel, profile);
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
        if (!ensureNoRunningTask(res)) {
          return;
        }

        const config = getRuntimeConfig();
        const profile = getCandidateProfile();
        if (!config.geminiApiKey || config.geminiApiKey === 'tu_api_key_de_google_ai_studio') {
          sendJson(res, 400, {
            error: 'GEMINI_API_KEY no está configurada en .env.',
          });
          return;
        }

        const cv = await getCvSnapshot();
        if (!cv.exists || !cv.fullText) {
          sendJson(res, 400, {
            error: cv.error ?? 'Primero sube tu archivo cv.pdf antes de ejecutar la vista previa.',
          });
          return;
        }

        const body = await readJsonBody<{
          platforms?: unknown;
          locations?: unknown;
          maxPerPlatform?: unknown;
        }>(req);
        const requested = Array.isArray(body.platforms)
          ? body.platforms.filter((p): p is JobPlatform => isJobPlatform(p))
          : [];
        const platforms: JobPlatform[] =
          requested.length > 0 ? requested : ['linkedin', 'indeed', 'computrabajo'];
        const requestedLocations = Array.isArray(body.locations)
          ? body.locations
              .filter((loc): loc is string => typeof loc === 'string' && loc.trim().length > 0)
              .map((loc) => loc.trim())
          : [];
        const locations =
          requestedLocations.length > 0 ? requestedLocations : config.searchLocations;
        const maxPerPlatform =
          typeof body.maxPerPlatform === 'number' && body.maxPerPlatform > 0
            ? Math.min(25, Math.floor(body.maxPerPlatform))
            : Math.min(5, config.maxApplicationsPerRun);

        const task = launchBackgroundTask(
          'preview',
          `Vista previa en ${platforms.join(', ')} (${locations.join(' | ')})`,
          async (bridge) => {
            const ai = new AiService(config.geminiApiKey, config.geminiModel, profile, cv.fullText);
            for (const platform of platforms) {
              bridge.log(`\n=== Iniciando Vista Previa en ${platform.toUpperCase()} ===`);
              const scraper = createScraper(platform, {
                profile,
                config,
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
        if (!ensureNoRunningTask(res)) {
          return;
        }

        const appId = Number.parseInt(applyMatch[1], 10);
        const record = db.getApplicationById(appId);
        if (!record) {
          sendJson(res, 404, { error: 'Vacante no encontrada en SQLite.' });
          return;
        }
        if (!isJobPlatform(record.platform)) {
          sendJson(res, 400, { error: `Plataforma no soportada: ${record.platform}` });
          return;
        }

        const config = getRuntimeConfig();
        const profile = getCandidateProfile();
        if (!config.geminiApiKey || config.geminiApiKey === 'tu_api_key_de_google_ai_studio') {
          sendJson(res, 400, { error: 'GEMINI_API_KEY no está configurada en .env.' });
          return;
        }

        const cv = await getCvSnapshot();
        if (!cv.exists || !cv.fullText) {
          sendJson(res, 400, { error: cv.error ?? 'Primero sube tu archivo cv.pdf.' });
          return;
        }

        const platform = record.platform;
        const task = launchBackgroundTask(
          'apply',
          `Postulación asistida: ${record.title} (${platform})`,
          async (bridge) => {
            const ai = new AiService(config.geminiApiKey, config.geminiModel, profile, cv.fullText);
            const scraper = createScraper(platform, {
              profile,
              config,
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
        if (!ensureNoRunningTask(res)) {
          return;
        }

        const config = getRuntimeConfig();
        const profile = getCandidateProfile();
        if (!config.geminiApiKey || config.geminiApiKey === 'tu_api_key_de_google_ai_studio') {
          sendJson(res, 400, { error: 'GEMINI_API_KEY no está configurada en .env.' });
          return;
        }

        const cv = await getCvSnapshot();
        if (!cv.exists || !cv.fullText) {
          sendJson(res, 400, { error: cv.error ?? 'Primero sube tu archivo cv.pdf.' });
          return;
        }

        const body = await readJsonBody<{ platform?: unknown }>(req);
        const filterPlatform = isJobPlatform(body.platform) ? body.platform : undefined;
        const planned = db.getApplications({
          platform: filterPlatform,
          status: 'planeada',
          limit: config.maxApplicationsPerRun,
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
            const ai = new AiService(config.geminiApiKey, config.geminiModel, profile, cv.fullText);
            for (const record of planned) {
              if (!isJobPlatform(record.platform)) {
                continue;
              }
              bridge.log(`\n>>> Iniciando asistencia para: ${record.title} (${record.platform})`);
              const scraper = createScraper(record.platform, {
                profile,
                config,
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

      // 8. Actualizar estado manualmente en SQLite
      const patchMatch = pathname.match(/^\/api\/applications\/(\d+)$/);
      if (method === 'PATCH' && patchMatch && patchMatch[1]) {
        const appId = Number.parseInt(patchMatch[1], 10);
        const body = await readJsonBody<{ status?: unknown; reason?: unknown }>(req);
        if (!isApplicationStatus(body.status)) {
          sendJson(res, 400, { error: 'Estado inválido.' });
          return;
        }
        const reason = typeof body.reason === 'string' ? body.reason : undefined;
        db.updateStatusById(appId, body.status, reason);
        sendJson(res, 200, { ok: true });
        return;
      }

      // 9. Responder al prompt / Freno de Seguridad desde el navegador
      if (method === 'POST' && pathname === '/api/prompt/respond') {
        if (!activeTask) {
          sendJson(res, 400, { error: 'No hay ninguna tarea activa.' });
          return;
        }
        const body = await readJsonBody<{ response?: unknown }>(req);
        const responseText = typeof body.response === 'string' ? body.response : '';
        const resolved = activeTask.bridge.resolvePendingPrompt(responseText);
        if (!resolved) {
          sendJson(res, 400, { error: 'No hay ningún aviso pendiente por responder.' });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      sendJson(res, 404, { error: `Ruta no encontrada: ${method} ${pathname}` });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      sendJson(res, 500, { error: msg });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const url = `http://127.0.0.1:${actualPort}`;

  return {
    server,
    url,
    close: async () => {
      activeTask?.bridge.cancelPending('Servidor detenido.');
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
