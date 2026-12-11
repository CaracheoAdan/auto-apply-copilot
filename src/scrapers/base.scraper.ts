import fs from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import type { BotRuntimeConfig, CandidateProfile } from '../config/profile.js';
import type { AiService } from '../services/ai.service.js';
import type { DbService } from '../services/db.service.js';
import type { InteractionBridge } from '../utils/interaction.js';

export type JobPlatform = 'linkedin' | 'indeed' | 'computrabajo';

export interface ScrapedJob {
  platform: JobPlatform;
  jobId: string;
  url: string;
  title: string;
  company: string;
  location: string;
  description: string;
}

export interface ScraperDependencies {
  profile: CandidateProfile;
  config: BotRuntimeConfig;
  ai: AiService;
  db: DbService;
  interaction: InteractionBridge;
}

export interface PreviewRunStats {
  platform: JobPlatform;
  inspected: number;
  planned: number;
  discarded: number;
  errors: number;
}

export interface ScraperRunStats {
  platform: JobPlatform;
  inspected: number;
  discarded: number;
  readyForValidation: number;
  submittedByUser: number;
  skippedOrErrors: number;
}

export interface ExistingJobMeta {
  jobId?: string;
  title?: string;
  company?: string;
  location?: string;
  reason?: string;
}

/**
 * Clase base abstracta para scrapers de portales de empleo (LinkedIn, Indeed, Computrabajo).
 * Mantiene una carpeta persistente aislada por plataforma para conservar cookies sin colisiones.
 */
export abstract class BaseJobScraper {
  abstract readonly platform: JobPlatform;
  abstract readonly loginUrl: string;

  protected readonly profile: CandidateProfile;
  protected readonly config: BotRuntimeConfig;
  protected readonly ai: AiService;
  protected readonly db: DbService;
  protected readonly interaction: InteractionBridge;

  constructor(deps: ScraperDependencies) {
    this.profile = deps.profile;
    this.config = deps.config;
    this.ai = deps.ai;
    this.db = deps.db;
    this.interaction = deps.interaction;
  }

  abstract runLoginMode(): Promise<void>;
  abstract previewJobs(
    maxJobsToEvaluate?: number,
    locationsOverride?: string[],
  ): Promise<PreviewRunStats>;
  abstract applyToJob(
    jobUrl: string,
    existingRecord?: ExistingJobMeta,
  ): Promise<'lista_para_validar' | 'enviada' | 'descartada' | 'error'>;
  abstract runApplyMode(): Promise<ScraperRunStats>;

  /**
   * Directorio persistente dedicado por plataforma (ej. ./user-data/linkedin, ./user-data/indeed).
   */
  getPlatformUserDataDir(): string {
    return path.join(this.config.userDataDir, this.platform);
  }

  /**
   * Inicia Chromium con `launchPersistentContext` usando el perfil persistente de la plataforma.
   * Si el binario de Playwright no estuviera descargado, intenta usar Chrome o Edge instalados.
   */
  protected async launchPersistentBrowser(headless: boolean): Promise<{
    context: BrowserContext;
    page: Page;
  }> {
    const platformDir = this.getPlatformUserDataDir();
    fs.mkdirSync(platformDir, { recursive: true });

    const baseOptions = {
      headless,
      viewport: { width: 1366, height: 860 },
      locale: 'es-MX',
      timezoneId: 'America/Mexico_City',
      args: ['--disable-blink-features=AutomationControlled'],
    };

    let context: BrowserContext;
    try {
      context = await chromium.launchPersistentContext(platformDir, baseOptions);
    } catch (firstError) {
      const msg = firstError instanceof Error ? firstError.message : String(firstError);
      if (!/executable doesn't exist/i.test(msg)) {
        throw firstError;
      }

      this.interaction.warn(
        '[Browser] No se encontró Chromium de Playwright; intentando abrir Google Chrome / Microsoft Edge del sistema...',
      );

      let launched: BrowserContext | null = null;
      for (const channel of ['chrome', 'msedge'] as const) {
        try {
          launched = await chromium.launchPersistentContext(platformDir, {
            ...baseOptions,
            channel,
          });
          this.interaction.log(`[Browser] Usando navegador del sistema: ${channel}`);
          break;
        } catch {
          // Probar siguiente canal disponible
        }
      }

      if (!launched) {
        throw new Error(
          'No se encontró el binario de Chromium ni Chrome/Edge instalados. Ejecuta en PowerShell: npx playwright install chromium',
        );
      }
      context = launched;
    }

    const existingPages = context.pages();
    const page = existingPages[0] ?? (await context.newPage());
    page.setDefaultTimeout(15000);

    this.interaction.setAbortHandler(async () => {
      await context.close().catch(() => {});
    });

    return { context, page };
  }

  /**
   * Cierra el contexto del navegador limpiando el handler de aborto previo.
   */
  protected async closeBrowserSafely(context: BrowserContext): Promise<void> {
    this.interaction.setAbortHandler(null);
    await context.close().catch(() => {});
  }
}
