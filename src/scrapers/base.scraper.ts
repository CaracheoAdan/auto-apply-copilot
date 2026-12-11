import fs from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext, type Locator, type Page } from 'playwright';
import type { BotRuntimeConfig, CandidateProfile } from '../config/profile.js';
import type { AiService } from '../services/ai.service.js';
import type { DbService } from '../services/db.service.js';
import type { JobPlatform } from '../types/contracts.js';
import type { InteractionBridge } from '../utils/interaction.js';
import { assertSafePlatformUrl } from '../validation/schemas.js';

export type { JobPlatform };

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
   * Valida que la URL pertenezca al dominio oficial HTTPS de la plataforma antes de navegar.
   */
  protected assertSafeUrl(rawUrl: string): string {
    return assertSafePlatformUrl(this.platform, rawUrl);
  }

  /**
   * Extrae el primer texto visible no vacío probando selectores en orden de prioridad.
   */
  protected async firstText(page: Page, selectors: string[]): Promise<string> {
    for (const sel of selectors) {
      const loc = page.locator(sel).first();
      if (!(await loc.isVisible().catch(() => false))) {
        continue;
      }
      const text = (await loc.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      if (text.length > 0) {
        return text;
      }
    }
    return '';
  }

  /**
   * Resalta visualmente en rojo el botón final de envío para el freno Human-in-the-loop.
   */
  protected async highlightSafetyBrakeButton(submitButton: Locator): Promise<void> {
    await submitButton.scrollIntoViewIfNeeded().catch(() => {});
    await submitButton
      .evaluate((el) => {
        if (el instanceof HTMLElement) {
          el.style.outline = '4px solid #ff3b30';
          el.style.outlineOffset = '3px';
          el.style.boxShadow = '0 0 16px rgba(255, 59, 48, 0.85)';
        }
      })
      .catch(() => {});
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
