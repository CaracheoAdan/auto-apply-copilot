import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from 'playwright';
import type { JobEvaluationResult } from '../services/ai.service.js';
import {
  humanClick,
  humanDelay,
  humanScroll,
  humanType,
  shortHumanDelay,
} from '../utils/humanize.js';
import {
  BaseJobScraper,
  type ExistingJobMeta,
  type JobPlatform,
  type PreviewRunStats,
  type ScrapedJob,
  type ScraperRunStats,
} from './base.scraper.js';

interface ListedJobCard {
  jobId: string;
  url: string;
  fallbackTitle?: string;
  fallbackCompany?: string;
  fallbackLocation?: string;
}

const MODAL_SELECTORS = [
  '.jobs-easy-apply-modal',
  'div[role="dialog"].artdeco-modal',
  'div[data-test-modal-id="easy-apply-modal"]',
];

/**
 * Scraper modular para LinkedIn Jobs con filtro "Solicitud sencilla" (Easy Apply),
 * modo vista previa (Dry-Run) y freno obligatorio Human-in-the-loop antes de enviar.
 */
export class LinkedInScraper extends BaseJobScraper {
  readonly platform: JobPlatform = 'linkedin';
  readonly loginUrl = 'https://www.linkedin.com/login';

  /**
   * Modo Login Manual: abre Chromium visible en LinkedIn Login para iniciar sesión
   * manualmente y guardar las cookies persistentes en `./user-data/linkedin`.
   */
  async runLoginMode(): Promise<void> {
    this.interaction.log('\n[LinkedIn] Iniciando Modo Login Manual...');
    const { context, page } = await this.launchPersistentBrowser(false);

    try {
      await page.goto(this.loginUrl, { waitUntil: 'domcontentloaded' });
      await page.bringToFront();

      this.interaction.log('==============================================================');
      this.interaction.log(' INSTRUCCIONES DE LOGIN MANUAL (LINKEDIN)');
      this.interaction.log(' 1. Inicia sesión en la ventana de Chromium abierta.');
      this.interaction.log(' 2. Completa cualquier verificación/captcha o 2FA si aparece.');
      this.interaction.log(' 3. Cuando veas tu inicio de LinkedIn, confirma para guardar.');
      this.interaction.log('==============================================================');

      await this.interaction.waitForUser(
        'Cuando tu sesión en LinkedIn esté iniciada, confirma para guardar cookies y cerrar.',
        [{ label: 'Ya inicié sesión — Guardar y cerrar', value: 'ok', style: 'success' }],
      );

      this.db.recordPlatformLogin(this.platform, this.getPlatformUserDataDir());
      this.interaction.log(
        `[LinkedIn] Sesión persistida correctamente en: user-data/${this.platform}`,
      );
    } finally {
      await this.closeBrowserSafely(context);
    }
  }

  /**
   * Modo Vista Previa (Dry-Run): busca vacantes Easy Apply, las evalúa con Gemini AI
   * y las guarda como 'planeada' o 'descartada' sin abrir ni enviar postulaciones.
   */
  async previewJobs(
    maxJobsToEvaluate = this.config.maxApplicationsPerRun,
    locationsOverride?: string[],
  ): Promise<PreviewRunStats> {
    const stats: PreviewRunStats = {
      platform: this.platform,
      inspected: 0,
      planned: 0,
      discarded: 0,
      errors: 0,
    };

    const locations =
      locationsOverride && locationsOverride.length > 0
        ? locationsOverride
        : this.config.searchLocations;

    const { context, page } = await this.launchPersistentBrowser(this.config.headless);

    try {
      const sessionOk = await this.ensureAuthenticated(page);
      if (!sessionOk) {
        return stats;
      }

      for (const onlyLast3Days of [true, false]) {
        if (stats.planned >= maxJobsToEvaluate || this.interaction.isCancelled()) {
          break;
        }
        this.interaction.log(
          onlyLast3Days
            ? '\n[LinkedIn Preview] Pasada 1: Priorizando vacantes publicadas en los últimos 3 días...'
            : '\n[LinkedIn Preview] Cupo pendiente; ampliando búsqueda a vacantes más recientes...',
        );

        for (const searchLocation of locations) {
          if (stats.planned >= maxJobsToEvaluate || this.interaction.isCancelled()) {
            break;
          }

          for (const keyword of this.config.searchQueries) {
            if (stats.planned >= maxJobsToEvaluate || this.interaction.isCancelled()) {
              break;
            }

            const tag = onlyLast3Days ? 'Últimos 3 días' : 'Más recientes';
            this.interaction.log(
              `\n[LinkedIn Preview | ${tag}] Buscando "${keyword}" en "${searchLocation}" (Solicitud sencilla)...`,
            );

            for (let pageIndex = 0; pageIndex < 4; pageIndex++) {
              if (stats.planned >= maxJobsToEvaluate || this.interaction.isCancelled()) {
                break;
              }

              const searchUrl = this.buildSearchUrl(
                keyword,
                searchLocation,
                pageIndex * 25,
                onlyLast3Days,
              );
            let cards: ListedJobCard[] = [];
            try {
              await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
              await humanDelay(1800, 3200);

              if (!(await this.isLoggedInUrl(page.url()))) {
                this.interaction.error(
                  '[LinkedIn] La sesión expiró. Inicia sesión nuevamente en LinkedIn.',
                );
                return stats;
              }

              cards = await this.collectVisibleJobCards(page);
            } catch (navError) {
              if (this.interaction.isCancelled()) {
                break;
              }
              stats.errors += 1;
              const msg = navError instanceof Error ? navError.message : String(navError);
              this.interaction.warn(
                `[LinkedIn Preview] Error cargando búsqueda "${keyword}" (${searchLocation}): ${msg}`,
              );
              break;
            }
            if (cards.length === 0) {
              break;
            }

            for (const card of cards) {
              if (stats.planned >= maxJobsToEvaluate || this.interaction.isCancelled()) {
                break;
              }
              if (this.db.hasBeenProcessed(card.url, this.platform, card.jobId)) {
                continue;
              }

              stats.inspected += 1;
              try {
                await this.openJobCard(page, card);
                await humanDelay(1400, 2600);

                const job = await this.extractJobDetails(page, card, searchLocation);
                this.interaction.log(
                  `[LinkedIn Preview] Evaluando: ${job.title} | ${job.company} (${job.location})`,
                );

                const easyApplyButton = await this.findEasyApplyButton(page);
                if (!easyApplyButton) {
                  this.db.upsertApplication({
                    platform: this.platform,
                    jobId: job.jobId,
                    url: job.url,
                    title: job.title,
                    company: job.company,
                    location: job.location,
                    status: 'descartada',
                    reason: 'Sin botón de Solicitud sencilla (Easy Apply).',
                    score: 0,
                    descriptionSnippet: job.description.slice(0, 320),
                  });
                  stats.discarded += 1;
                  continue;
                }

                const evaluation = await this.ai.evaluateJob(job);
                this.db.upsertApplication({
                  platform: this.platform,
                  jobId: job.jobId,
                  url: job.url,
                  title: job.title,
                  company: job.company,
                  location: job.location,
                  status: evaluation.aplica ? 'planeada' : 'descartada',
                  reason: evaluation.razon,
                  score: evaluation.puntajeAjuste,
                  roleDetected: evaluation.rolDetectado,
                  descriptionSnippet: job.description.slice(0, 320),
                });

                if (evaluation.aplica) {
                  stats.planned += 1;
                  this.interaction.log(
                    `  -> [PLANEADA] ${evaluation.puntajeAjuste}/100 (${evaluation.rolDetectado}): ${evaluation.razon}`,
                  );
                } else {
                  stats.discarded += 1;
                  this.interaction.log(`  -> [DESCARTADA] ${evaluation.razon}`);
                }
              } catch (error) {
                if (this.interaction.isCancelled()) {
                  break;
                }
                stats.errors += 1;
                const msg = error instanceof Error ? error.message : String(error);
                this.interaction.warn(`[LinkedIn Preview] Error en vacante ${card.jobId}: ${msg}`);
              }

              await humanDelay(1500, 2800);
            }
          }
        }
        }
      }

      return stats;
    } finally {
      await this.closeBrowserSafely(context);
    }
  }

  /**
   * Abre una vacante específica de LinkedIn (ej. aprobada desde la vista previa),
   * llena el modal de Solicitud sencilla y se detiene en el freno Human-in-the-loop.
   */
  async applyToJob(
    jobUrl: string,
    existingRecord?: ExistingJobMeta,
  ): Promise<'lista_para_validar' | 'enviada' | 'descartada' | 'error'> {
    let safeJobUrl: string;
    try {
      safeJobUrl = this.assertSafeUrl(jobUrl);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.interaction.error(`[LinkedIn] URL rechazada: ${msg}`);
      return 'error';
    }

    const jobIdMatch = safeJobUrl.match(/\/jobs\/view\/(\d+)/);
    const jobId = existingRecord?.jobId ?? jobIdMatch?.[1] ?? `ln-${Date.now()}`;
    const card: ListedJobCard = { jobId, url: safeJobUrl };

    const { context, page } = await this.launchPersistentBrowser(false);
    try {
      const sessionOk = await this.ensureAuthenticated(page);
      if (!sessionOk) {
        return 'error';
      }

      await page.goto(safeJobUrl, { waitUntil: 'domcontentloaded' });
      await humanDelay(1800, 3000);

      const job = await this.extractJobDetails(page, card);
      if (existingRecord?.title && job.title.startsWith('Vacante ')) {
        job.title = existingRecord.title;
      }
      if (existingRecord?.company && job.company === 'Empresa no especificada') {
        job.company = existingRecord.company;
      }

      const evaluation: JobEvaluationResult = existingRecord?.reason
        ? {
            aplica: true,
            razon: existingRecord.reason,
            puntajeAjuste: 85,
            rolDetectado: job.title,
          }
        : await this.ai.evaluateJob(job);

      if (!evaluation.aplica) {
        this.db.upsertApplication({
          platform: this.platform,
          jobId: job.jobId,
          url: job.url,
          title: job.title,
          company: job.company,
          location: job.location,
          status: 'descartada',
          reason: evaluation.razon,
          score: evaluation.puntajeAjuste,
          roleDetected: evaluation.rolDetectado,
        });
        return 'descartada';
      }

      const easyApplyButton = await this.findEasyApplyButton(page);
      if (!easyApplyButton) {
        this.db.upsertApplication({
          platform: this.platform,
          jobId: job.jobId,
          url: job.url,
          title: job.title,
          company: job.company,
          location: job.location,
          status: 'descartada',
          reason: 'Ya no tiene botón de Solicitud sencilla disponible.',
        });
        return 'descartada';
      }

      await humanClick(page, easyApplyButton);
      await humanDelay(1500, 2600);

      return await this.processEasyApplyModal(page, job, evaluation);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.interaction.error(`[LinkedIn] Error al postular en ${jobUrl}: ${msg}`);
      return 'error';
    } finally {
      await this.closeBrowserSafely(context);
    }
  }

  /**
   * Modo Postulación completo: busca vacantes con Easy Apply, evalúa con Gemini AI,
   * llena el modal y se detiene antes del botón "Enviar solicitud".
   */
  async runApplyMode(): Promise<ScraperRunStats> {
    const stats: ScraperRunStats = {
      platform: this.platform,
      inspected: 0,
      discarded: 0,
      readyForValidation: 0,
      submittedByUser: 0,
      skippedOrErrors: 0,
    };

    const { context, page } = await this.launchPersistentBrowser(this.config.headless);

    try {
      const sessionOk = await this.ensureAuthenticated(page);
      if (!sessionOk) {
        return stats;
      }

      let processedApplications = 0;

      for (const onlyLast3Days of [true, false]) {
        if (
          processedApplications >= this.config.maxApplicationsPerRun ||
          this.interaction.isCancelled()
        ) {
          break;
        }
        this.interaction.log(
          onlyLast3Days
            ? '\n[LinkedIn] Pasada 1: Priorizando vacantes publicadas en los últimos 3 días...'
            : '\n[LinkedIn] Cupo pendiente; ampliando búsqueda a vacantes más recientes...',
        );

        for (const searchLocation of this.config.searchLocations) {
          if (
            processedApplications >= this.config.maxApplicationsPerRun ||
            this.interaction.isCancelled()
          ) {
            break;
          }

          for (const keyword of this.config.searchQueries) {
            if (
              processedApplications >= this.config.maxApplicationsPerRun ||
              this.interaction.isCancelled()
            ) {
              break;
            }

            const tag = onlyLast3Days ? 'Últimos 3 días' : 'Más recientes';
            this.interaction.log(
              `\n[LinkedIn | ${tag}] Buscando "${keyword}" en "${searchLocation}" (Filtro: Solicitud sencilla)...`,
            );

            for (let pageIndex = 0; pageIndex < 5; pageIndex++) {
              if (
                processedApplications >= this.config.maxApplicationsPerRun ||
                this.interaction.isCancelled()
              ) {
                break;
              }

              const startOffset = pageIndex * 25;
              const searchUrl = this.buildSearchUrl(
                keyword,
                searchLocation,
                startOffset,
                onlyLast3Days,
              );

            let cards: ListedJobCard[] = [];
            try {
              await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
              await humanDelay(2000, 3800);

              const stillLoggedIn = await this.isLoggedInUrl(page.url());
              if (!stillLoggedIn) {
                this.interaction.error(
                  '\n[LinkedIn] La sesión expiró durante la búsqueda. Ejecuta login manual en LinkedIn.',
                );
                return stats;
              }

              cards = await this.collectVisibleJobCards(page);
            } catch (navError) {
              if (this.interaction.isCancelled()) {
                break;
              }
              stats.skippedOrErrors += 1;
              const msg = navError instanceof Error ? navError.message : String(navError);
              this.interaction.warn(
                `[LinkedIn] Error cargando página ${pageIndex + 1} de "${keyword}" (${searchLocation}): ${msg}`,
              );
              break;
            }
            if (cards.length === 0) {
              this.interaction.log(
                `[LinkedIn] No se encontraron más vacantes en la página ${pageIndex + 1}.`,
              );
              break;
            }

            this.interaction.log(
              `[LinkedIn] Página ${pageIndex + 1}: ${cards.length} vacantes detectadas.`,
            );

            for (const card of cards) {
              if (this.interaction.isCancelled()) {
                break;
              }
              if (processedApplications >= this.config.maxApplicationsPerRun) {
                this.interaction.log(
                  `\n[Límite] Se alcanzó MAX_APPLICATIONS_PER_RUN=${this.config.maxApplicationsPerRun}. Deteniendo ejecución.`,
                );
                break;
              }

              if (this.db.hasBeenProcessed(card.url, this.platform, card.jobId)) {
                continue;
              }

              stats.inspected += 1;
              const outcome = await this.processSingleVacancy(page, card, searchLocation);

              if (outcome === 'descartada') {
                stats.discarded += 1;
              } else if (outcome === 'lista_para_validar') {
                stats.readyForValidation += 1;
                processedApplications += 1;
              } else if (outcome === 'enviada') {
                stats.submittedByUser += 1;
                processedApplications += 1;
              } else {
                stats.skippedOrErrors += 1;
              }

              await humanDelay(1500, 3500);
            }
          }
        }
        }
      }

      return stats;
    } finally {
      await this.closeBrowserSafely(context);
    }
  }

  private async ensureAuthenticated(page: Page): Promise<boolean> {
    await page.goto('https://www.linkedin.com/jobs/', { waitUntil: 'domcontentloaded' });
    await humanDelay(1800, 3000);

    const url = page.url();
    if (!(await this.isLoggedInUrl(url))) {
      this.interaction.error('\n[LinkedIn] No hay sesión activa o LinkedIn pidió verificación.');
      this.interaction.error('Inicia sesión primero con "npm run login" o desde el Panel Web.');
      return false;
    }

    const signInButtonVisible = await page
      .locator('a[href*="/login"], button:has-text("Iniciar sesión"), button:has-text("Sign in")')
      .first()
      .isVisible()
      .catch(() => false);

    if (signInButtonVisible && !url.includes('/jobs/search')) {
      this.interaction.error(
        '\n[LinkedIn] Parece que no has iniciado sesión en este perfil persistente.',
      );
      this.interaction.error('Inicia sesión primero con "npm run login" o desde el Panel Web.');
      return false;
    }

    return true;
  }

  private async isLoggedInUrl(currentUrl: string): Promise<boolean> {
    const lower = currentUrl.toLowerCase();
    return (
      !lower.includes('/login') &&
      !lower.includes('/uas/login') &&
      !lower.includes('/checkpoint') &&
      !lower.includes('/authwall')
    );
  }

  buildSearchUrl(
    keyword: string,
    location: string,
    start: number,
    onlyLast3Days = true,
  ): string {
    const params = new URLSearchParams({
      keywords: keyword,
      location,
      f_AL: 'true',
      sortBy: 'DD',
      start: String(start),
    });
    if (onlyLast3Days) {
      params.set('f_TPR', 'r259200');
    }
    return `https://www.linkedin.com/jobs/search/?${params.toString()}`;
  }

  private async collectVisibleJobCards(page: Page): Promise<ListedJobCard[]> {
    const listSelectors = [
      '.jobs-search-results-list',
      '.scaffold-layout__list-container',
      'div.scaffold-layout__list > div',
    ];

    let activeContainer: string | undefined;
    for (const sel of listSelectors) {
      const exists = (await page.locator(sel).count()) > 0;
      if (exists) {
        activeContainer = sel;
        break;
      }
    }

    await humanScroll(page, activeContainer, 750);
    await humanDelay(1200, 2200);
    await humanScroll(page, activeContainer, 750);
    await shortHumanDelay(600, 1100);

    const rawCards = await page.evaluate(() => {
      const byId = new Map<
        string,
        { jobId: string; fallbackTitle?: string; fallbackCompany?: string; fallbackLocation?: string }
      >();

      const nodes = document.querySelectorAll(
        'li[data-occludable-job-id], div[data-job-id], a[href*="/jobs/view/"]',
      );

      for (const node of nodes) {
        let jobId =
          node.getAttribute('data-occludable-job-id') || node.getAttribute('data-job-id') || '';
        if (!/^\d+$/.test(jobId.trim())) {
          const href = node.getAttribute('href') || '';
          const match = href.match(/\/jobs\/view\/(\d+)/);
          jobId = match && match[1] ? match[1] : '';
        }
        jobId = jobId.trim();
        if (!jobId) {
          continue;
        }

        const container =
          node.closest('li[data-occludable-job-id], div[data-job-id], .job-card-container') || node;

        const titleEl = container.querySelector(
          '.artdeco-entity-lockup__title a, .artdeco-entity-lockup__title, .job-card-list__title--link, a[href*="/jobs/view/"] strong, a[href*="/jobs/view/"]',
        );
        const companyEl = container.querySelector(
          '.artdeco-entity-lockup__subtitle, .job-card-container__primary-description, [class*="company-name"]',
        );
        const locEl = container.querySelector(
          '.artdeco-entity-lockup__caption, .job-card-container__metadata-wrapper li',
        );

        const existing = byId.get(jobId);
        const title = (titleEl?.getAttribute('aria-label') || titleEl?.textContent || '')
          .replace(/\s+/g, ' ')
          .trim();
        const company = (companyEl?.textContent || '').replace(/\s+/g, ' ').trim();
        const loc = (locEl?.textContent || '').replace(/\s+/g, ' ').trim();

        byId.set(jobId, {
          jobId,
          fallbackTitle: existing?.fallbackTitle || title || undefined,
          fallbackCompany: existing?.fallbackCompany || company || undefined,
          fallbackLocation: existing?.fallbackLocation || loc || undefined,
        });
      }

      return Array.from(byId.values());
    });

    return rawCards.map((item) => ({
      jobId: item.jobId,
      url: `https://www.linkedin.com/jobs/view/${item.jobId}/`,
      fallbackTitle: item.fallbackTitle,
      fallbackCompany: item.fallbackCompany,
      fallbackLocation: item.fallbackLocation,
    }));
  }

  private async processSingleVacancy(
    page: Page,
    card: ListedJobCard,
    fallbackLoc?: string,
  ): Promise<'descartada' | 'lista_para_validar' | 'enviada' | 'error'> {
    let fallbackTitle = `Vacante ${card.jobId}`;
    let fallbackCompany = 'Empresa desconocida';
    let fallbackLocation = fallbackLoc ?? this.config.searchLocations[0] ?? 'Celaya, Guanajuato';

    try {
      await this.openJobCard(page, card);
      await humanDelay(1600, 3200);

      const job = await this.extractJobDetails(page, card, fallbackLocation);
      fallbackTitle = job.title;
      fallbackCompany = job.company;
      fallbackLocation = job.location;

      this.interaction.log('\n--------------------------------------------------------------');
      this.interaction.log(`[LinkedIn] Evaluando: ${job.title} | ${job.company} (${job.location})`);
      this.interaction.log(`[URL] ${job.url}`);

      const evaluation = await this.ai.evaluateJob(job);
      this.interaction.log(
        `[Gemini] aplica=${evaluation.aplica} | ajuste=${evaluation.puntajeAjuste}/100 | rol=${evaluation.rolDetectado}`,
      );
      this.interaction.log(`[Razón] ${evaluation.razon}`);

      if (!evaluation.aplica) {
        this.db.upsertApplication({
          platform: this.platform,
          jobId: job.jobId,
          url: job.url,
          title: job.title,
          company: job.company,
          location: job.location,
          status: 'descartada',
          reason: evaluation.razon,
          score: evaluation.puntajeAjuste,
          roleDetected: evaluation.rolDetectado,
          descriptionSnippet: job.description.slice(0, 320),
        });
        this.interaction.log('[DB] Guardada como DESCARTADA.');
        return 'descartada';
      }

      const alreadyAppliedVisible = await page
        .locator(
          '.jobs-s-apply--fadein, .artdeco-inline-feedback:has-text("Solicitado"), .artdeco-inline-feedback:has-text("Applied")',
        )
        .first()
        .isVisible()
        .catch(() => false);

      if (alreadyAppliedVisible) {
        this.db.upsertApplication({
          platform: this.platform,
          jobId: job.jobId,
          url: job.url,
          title: job.title,
          company: job.company,
          location: job.location,
          status: 'enviada',
          reason: 'Ya aparecía como postulada en LinkedIn.',
          score: evaluation.puntajeAjuste,
          roleDetected: evaluation.rolDetectado,
        });
        this.interaction.log('[DB] Ya estaba postulada en LinkedIn. Marcada como ENVIADA.');
        return 'enviada';
      }

      const easyApplyButton = await this.findEasyApplyButton(page);
      if (!easyApplyButton) {
        this.db.upsertApplication({
          platform: this.platform,
          jobId: job.jobId,
          url: job.url,
          title: job.title,
          company: job.company,
          location: job.location,
          status: 'descartada',
          reason: 'Sin botón de Solicitud sencilla (Easy Apply) disponible.',
          score: evaluation.puntajeAjuste,
          roleDetected: evaluation.rolDetectado,
        });
        this.interaction.log('[Skip] No tiene botón de Solicitud sencilla. Guardada como DESCARTADA.');
        return 'descartada';
      }

      await humanClick(page, easyApplyButton);
      await humanDelay(1500, 2800);

      return await this.processEasyApplyModal(page, job, evaluation);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.interaction.error(`\n[Error en vacante] ${fallbackTitle} (${card.url})`);
      this.interaction.error(`Detalle: ${errorMessage}`);

      const modalOpen = (await this.getActiveModal(page)) !== null;
      if (modalOpen) {
        await page.bringToFront().catch(() => {});
        const manualChoice = await this.interaction.waitForUser(
          `[Atención Manual] Campo inesperado o error en "${fallbackTitle}". Complétalo manualmente en Chromium o cierra el modal.`,
          [
            { label: 'Ya la envié (Marcar Enviada)', value: 'e', style: 'success' },
            { label: 'Omitir / Dejar pendiente', value: '', style: 'secondary' },
          ],
        );

        const status = manualChoice.toLowerCase() === 'e' ? 'enviada' : 'lista_para_validar';
        this.db.upsertApplication({
          platform: this.platform,
          jobId: card.jobId,
          url: card.url,
          title: fallbackTitle,
          company: fallbackCompany,
          location: fallbackLocation,
          status,
          reason: `Intervención manual requerida por error: ${errorMessage.slice(0, 180)}`,
        });

        await this.dismissModalIfOpen(page);
        return status === 'enviada' ? 'enviada' : 'error';
      }

      return 'error';
    }
  }

  private async openJobCard(page: Page, card: ListedJobCard): Promise<void> {
    const cardLocator = page
      .locator(
        `li[data-occludable-job-id="${card.jobId}"], div[data-job-id="${card.jobId}"], a[href*="/jobs/view/${card.jobId}"]`,
      )
      .first();

    const visible = await cardLocator.isVisible().catch(() => false);
    if (visible) {
      await humanClick(page, cardLocator);
      return;
    }

    await page.goto(card.url, { waitUntil: 'domcontentloaded' });
  }

  private async extractJobDetails(
    page: Page,
    card: ListedJobCard,
    fallbackLocation?: string,
  ): Promise<ScrapedJob> {
    await page
      .waitForSelector(
        '#job-details, .jobs-description__content, [class*="job-details"]',
        { timeout: 4500 },
      )
      .catch(() => {});

    const seeMoreBtn = page
      .locator(
        'button.jobs-description__footer-button, button[aria-label*="Ver más"], button[aria-label*="See more"]',
      )
      .first();
    if (await seeMoreBtn.isVisible().catch(() => false)) {
      await humanClick(page, seeMoreBtn).catch(() => {});
      await shortHumanDelay(400, 800);
    }

    const title = await this.firstText(page, [
      '.job-details-jobs-unified-top-card__job-title h1',
      '.job-details-jobs-unified-top-card__job-title',
      '[class*="job-title"] h1',
      '[class*="job-title"]',
      'h1.t-24',
      'h2.t-24',
      'h1',
    ]);

    const company = await this.firstText(page, [
      '.job-details-jobs-unified-top-card__company-name a',
      '.job-details-jobs-unified-top-card__company-name',
      '.jobs-unified-top-card__company-name a',
      '.jobs-unified-top-card__company-name',
      '[class*="company-name"] a',
      '[class*="company-name"]',
      '.jobs-details__main-content a[href*="/company/"]',
      'a[href*="/company/"]',
    ]);

    const location = await this.firstText(page, [
      '.job-details-jobs-unified-top-card__primary-description-container .tvm__text',
      '.job-details-jobs-unified-top-card__bullet',
      '.jobs-unified-top-card__bullet',
      '[class*="primary-description"]',
      '[class*="top-card__bullet"]',
      '[class*="workplace-type"]',
    ]);

    const description = await this.firstText(page, [
      '#job-details',
      '.jobs-description__content',
      '.jobs-description-content__text',
      '.jobs-box__html-content',
      '[class*="jobs-description__content"]',
      '[class*="jobs-description-content"]',
      '[class*="description__text"]',
      'article',
    ]);

    return {
      platform: this.platform,
      jobId: card.jobId,
      url: card.url,
      title: title || card.fallbackTitle || `Vacante ${card.jobId}`,
      company: company || card.fallbackCompany || 'Empresa no especificada',
      location:
        location ||
        card.fallbackLocation ||
        fallbackLocation ||
        this.config.searchLocations[0] ||
        'Celaya, Guanajuato',
      description: description || 'Sin descripción extraída.',
    };
  }

  private async findEasyApplyButton(page: Page): Promise<Locator | null> {
    const candidates = [
      'button.jobs-apply-button:has-text("Solicitud sencilla")',
      'button.jobs-apply-button:has-text("Easy Apply")',
      'button[aria-label*="Solicitud sencilla"]',
      'button[aria-label*="Easy Apply"]',
    ];

    for (const selector of candidates) {
      const btn = page.locator(selector).first();
      const visible = await btn.isVisible().catch(() => false);
      const enabled = visible ? await btn.isEnabled().catch(() => false) : false;
      if (visible && enabled) {
        return btn;
      }
    }

    return null;
  }

  private async getActiveModal(page: Page): Promise<Locator | null> {
    for (const selector of MODAL_SELECTORS) {
      const modal = page.locator(selector).first();
      if (await modal.isVisible().catch(() => false)) {
        return modal;
      }
    }
    return null;
  }

  private async processEasyApplyModal(
    page: Page,
    job: ScrapedJob,
    evaluation: JobEvaluationResult,
  ): Promise<'lista_para_validar' | 'enviada' | 'error'> {
    let cvUploadedForJob = false;

    for (let step = 1; step <= 15; step++) {
      const modal = await this.getActiveModal(page);
      if (!modal) {
        throw new Error('El modal de Solicitud sencilla se cerró inesperadamente.');
      }

      const submitButton = await this.findSubmitButton(modal);
      if (submitButton) {
        return this.triggerHumanValidationPause(page, modal, submitButton, job, evaluation);
      }

      this.interaction.log(`[Modal Paso ${step}] Rellenando campos visibles...`);
      if (!cvUploadedForJob) {
        cvUploadedForJob = await this.handleCvUploadIfPresent(modal);
      }
      await this.fillVisibleModalFields(page, modal, job);
      await shortHumanDelay(700, 1400);

      const submitAfterFill = await this.findSubmitButton(modal);
      if (submitAfterFill) {
        return this.triggerHumanValidationPause(page, modal, submitAfterFill, job, evaluation);
      }

      const nextButton = await this.findSafeAdvanceButton(modal);
      if (!nextButton) {
        await page.bringToFront().catch(() => {});
        const response = await this.interaction.waitForUser(
          `[Atención] No se encontró botón de Siguiente/Revisar en "${job.title}". Completa este paso o envía/cierra el modal en Chromium.`,
          [
            { label: 'Ya la envié (Marcar Enviada)', value: 'e', style: 'success' },
            { label: 'Dejar Lista para Validar', value: '', style: 'primary' },
          ],
        );
        const status = response.toLowerCase() === 'e' ? 'enviada' : 'lista_para_validar';
        this.db.upsertApplication({
          platform: this.platform,
          jobId: job.jobId,
          url: job.url,
          title: job.title,
          company: job.company,
          location: job.location,
          status,
          reason: evaluation.razon,
          score: evaluation.puntajeAjuste,
          roleDetected: evaluation.rolDetectado,
        });
        await this.dismissModalIfOpen(page);
        return status === 'enviada' ? 'enviada' : 'lista_para_validar';
      }

      const btnText = (await nextButton.innerText().catch(() => '')).toLowerCase();
      const btnAria = (
        (await nextButton.getAttribute('aria-label').catch(() => '')) ?? ''
      ).toLowerCase();
      if (
        btnText.includes('enviar solicitud') ||
        btnText.includes('submit application') ||
        btnAria.includes('enviar solicitud') ||
        btnAria.includes('submit application')
      ) {
        return this.triggerHumanValidationPause(page, modal, nextButton, job, evaluation);
      }

      await humanClick(page, nextButton);
      await humanDelay(1500, 2600);

      const inlineErrors = await this.collectModalErrors(modal);
      if (inlineErrors.length > 0) {
        await page.bringToFront().catch(() => {});
        this.interaction.warn('\n[Campo requerido o formato extraño detectado]');
        for (const err of inlineErrors) {
          this.interaction.warn(` - ${err}`);
        }
        const manualAction = await this.interaction.waitForUser(
          `Corrige el campo señalado en Chromium (${inlineErrors.join('; ')}) y continúa o salta esta vacante.`,
          [
            { label: 'Ya lo corregí — Reintentar', value: '', style: 'primary' },
            { label: 'Saltar esta vacante', value: 'saltar', style: 'danger' },
          ],
        );
        if (manualAction.toLowerCase() === 'saltar') {
          this.db.upsertApplication({
            platform: this.platform,
            jobId: job.jobId,
            url: job.url,
            title: job.title,
            company: job.company,
            location: job.location,
            status: 'lista_para_validar',
            reason: `Omitida manualmente tras error de formulario: ${inlineErrors.join('; ')}`,
            score: evaluation.puntajeAjuste,
            roleDetected: evaluation.rolDetectado,
          });
          await this.dismissModalIfOpen(page);
          return 'lista_para_validar';
        }
      }
    }

    throw new Error('Se superó el máximo de 15 pasos en el modal sin llegar a Revisar/Enviar.');
  }

  private async findSubmitButton(modal: Locator): Promise<Locator | null> {
    const selectors = [
      'button[aria-label*="Enviar solicitud"]',
      'button[aria-label*="Submit application"]',
      'button:has-text("Enviar solicitud")',
      'button:has-text("Submit application")',
    ];

    for (const selector of selectors) {
      const btn = modal.locator(selector).first();
      if (await btn.isVisible().catch(() => false)) {
        return btn;
      }
    }
    return null;
  }

  private async findSafeAdvanceButton(modal: Locator): Promise<Locator | null> {
    const selectors = [
      'button[aria-label*="Ir al siguiente paso"]',
      'button[aria-label*="Continue to next step"]',
      'button[aria-label*="Revisar tu solicitud"]',
      'button[aria-label*="Review your application"]',
      'button:has-text("Siguiente")',
      'button:has-text("Next")',
      'button:has-text("Revisar")',
      'button:has-text("Review")',
      'button:has-text("Continuar")',
      'button:has-text("Continue")',
    ];

    for (const selector of selectors) {
      const btn = modal.locator(selector).first();
      const visible = await btn.isVisible().catch(() => false);
      const enabled = visible ? await btn.isEnabled().catch(() => false) : false;
      if (!visible || !enabled) {
        continue;
      }

      const text = (await btn.innerText().catch(() => '')).toLowerCase();
      const aria = ((await btn.getAttribute('aria-label').catch(() => '')) ?? '').toLowerCase();
      if (
        text.includes('enviar') ||
        text.includes('submit') ||
        aria.includes('enviar') ||
        aria.includes('submit')
      ) {
        continue;
      }

      return btn;
    }

    return null;
  }

  private async triggerHumanValidationPause(
    page: Page,
    _modal: Locator,
    submitButton: Locator,
    job: ScrapedJob,
    evaluation: JobEvaluationResult,
  ): Promise<'lista_para_validar' | 'enviada'> {
    this.db.upsertApplication({
      platform: this.platform,
      jobId: job.jobId,
      url: job.url,
      title: job.title,
      company: job.company,
      location: job.location,
      status: 'lista_para_validar',
      reason: evaluation.razon,
      score: evaluation.puntajeAjuste,
      roleDetected: evaluation.rolDetectado,
      descriptionSnippet: job.description.slice(0, 320),
    });

    await page.bringToFront().catch(() => {});
    await this.highlightSafetyBrakeButton(submitButton);

    this.interaction.log('\n==============================================================');
    this.interaction.log(' FRENO DE SEGURIDAD ACTIVADO (HUMAN-IN-THE-LOOP - LINKEDIN)');
    this.interaction.log(' El formulario llegó al botón final "Enviar solicitud".');
    this.interaction.log(' El bot NO hará clic automáticamente.');
    this.interaction.log('--------------------------------------------------------------');
    this.interaction.log(` Puesto   : ${job.title}`);
    this.interaction.log(` Empresa  : ${job.company}`);
    this.interaction.log(` Ubicación: ${job.location}`);
    this.interaction.log(` Ajuste IA: ${evaluation.puntajeAjuste}/100 (${evaluation.rolDetectado})`);
    this.interaction.log(` Razón IA : ${evaluation.razon}`);
    this.interaction.log(` URL      : ${job.url}`);
    this.interaction.log('==============================================================');

    const userInput = await this.interaction.waitForUser(
      `[FRENO LINKEDIN] Revisa "${job.title}" en Chromium y haz clic manual en "Enviar solicitud" (o cierra el modal).`,
      [
        { label: 'Ya la envié (Marcar Enviada)', value: 'e', style: 'success' },
        { label: 'Detectar / Dejar Lista para Validar', value: '', style: 'primary' },
        { label: 'Descartar', value: 'd', style: 'danger' },
      ],
    );

    const normalized = userInput.toLowerCase();
    let finalStatus: 'lista_para_validar' | 'enviada' | 'descartada' = 'lista_para_validar';

    if (normalized === 'e') {
      finalStatus = 'enviada';
    } else if (normalized === 'd') {
      finalStatus = 'descartada';
    } else {
      const sentConfirmed = await page
        .locator(
          'h2:has-text("Se envió tu solicitud"), h3:has-text("Se envió tu solicitud"), h2:has-text("Application sent"), h3:has-text("Application sent"), .jp-post-apply-modal',
        )
        .first()
        .isVisible()
        .catch(() => false);

      if (sentConfirmed) {
        finalStatus = 'enviada';
      }
    }

    this.db.updateStatus(job.url, finalStatus);
    this.interaction.log(`[DB] Vacante actualizada con estado: ${finalStatus.toUpperCase()}`);

    await this.dismissModalIfOpen(page);
    return finalStatus === 'enviada' ? 'enviada' : 'lista_para_validar';
  }

  private async handleCvUploadIfPresent(modal: Locator): Promise<boolean> {
    const fileInput = modal.locator('input[type="file"]').first();
    const count = await fileInput.count().catch(() => 0);
    if (count === 0) {
      return false;
    }

    const cvFileName = path.basename(this.profile.cvPath);
    if (!fs.existsSync(this.profile.cvPath)) {
      this.interaction.warn(`[CV] No se encontró ${cvFileName} para adjuntar.`);
      return false;
    }

    try {
      await fileInput.setInputFiles(this.profile.cvPath);
      await shortHumanDelay(800, 1500);
      this.interaction.log(`  [CV] Currículum cargado automáticamente desde: ${cvFileName}`);
      return true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.interaction.warn(`  [CV] No se pudo cargar automáticamente el archivo (${msg}).`);
      return false;
    }
  }

  private async fillVisibleModalFields(
    page: Page,
    modal: Locator,
    job: ScrapedJob,
  ): Promise<void> {
    const fieldsets = modal.locator('fieldset');
    const fieldsetCount = await fieldsets.count();
    for (let i = 0; i < fieldsetCount; i++) {
      const fieldset = fieldsets.nth(i);
      if (!(await fieldset.isVisible().catch(() => false))) {
        continue;
      }
      await this.handleRadioFieldset(page, fieldset, job);
    }

    const selects = modal.locator('select');
    const selectCount = await selects.count();
    for (let i = 0; i < selectCount; i++) {
      const select = selects.nth(i);
      if (!(await select.isVisible().catch(() => false))) {
        continue;
      }
      await this.handleSelectField(modal, select, job);
    }

    const textInputs = modal.locator(
      'input[type="text"], input[type="number"], input[type="tel"], input[type="email"], input:not([type]), textarea',
    );
    const inputCount = await textInputs.count();
    for (let i = 0; i < inputCount; i++) {
      const input = textInputs.nth(i);
      if (!(await input.isVisible().catch(() => false))) {
        continue;
      }
      if (!(await input.isEditable().catch(() => false))) {
        continue;
      }
      await this.handleTextInputField(page, modal, input, job);
    }
  }

  private async handleRadioFieldset(
    page: Page,
    fieldset: Locator,
    job: ScrapedJob,
  ): Promise<void> {
    const checkedCount = await fieldset.locator('input[type="radio"]:checked').count();
    if (checkedCount > 0) {
      return;
    }

    const legend = (
      await fieldset.locator('legend, span.fb-dash-form-element__label').first().innerText().catch(() => '')
    )
      .replace(/\s+/g, ' ')
      .trim();

    if (!legend) {
      return;
    }

    const labels = fieldset.locator('label');
    const labelCount = await labels.count();
    const options: string[] = [];
    for (let j = 0; j < labelCount; j++) {
      const text = (await labels.nth(j).innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      if (text) {
        options.push(text);
      }
    }

    if (options.length === 0) {
      return;
    }

    const result = await this.ai.resolveFieldAnswer({
      label: legend,
      fieldType: 'radio',
      options,
      jobTitle: job.title,
      company: job.company,
    });

    const targetIndex = this.findMatchingOptionIndex(options, result.answer);
    const chosenLabel = labels.nth(targetIndex >= 0 ? targetIndex : 0);
    await humanClick(page, chosenLabel);
    this.interaction.log(
      `  [Radio] "${legend}" -> "${options[targetIndex >= 0 ? targetIndex : 0]}" (${result.source})`,
    );
    await shortHumanDelay(300, 700);
  }

  private async handleSelectField(
    modal: Locator,
    select: Locator,
    job: ScrapedJob,
  ): Promise<void> {
    const currentValue = await select.inputValue().catch(() => '');
    const optionElements = select.locator('option');
    const optionCount = await optionElements.count();

    const options: Array<{ value: string; label: string }> = [];
    for (let j = 0; j < optionCount; j++) {
      const opt = optionElements.nth(j);
      const value = (await opt.getAttribute('value').catch(() => '')) ?? '';
      const label = (await opt.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      if (
        label &&
        !label.toLowerCase().includes('select an option') &&
        !label.toLowerCase().includes('selecciona una opción')
      ) {
        options.push({ value, label });
      }
    }

    if (options.length === 0) {
      return;
    }

    if (
      currentValue &&
      currentValue !== 'Select an option' &&
      options.some((o) => o.value === currentValue)
    ) {
      return;
    }

    const label = await this.findFieldLabel(modal, select);
    if (!label) {
      return;
    }

    const optionLabels = options.map((o) => o.label);
    const result = await this.ai.resolveFieldAnswer({
      label,
      fieldType: 'select',
      options: optionLabels,
      jobTitle: job.title,
      company: job.company,
    });

    const matchedIndex = this.findMatchingOptionIndex(optionLabels, result.answer);
    const chosen = options[matchedIndex >= 0 ? matchedIndex : 0];
    if (!chosen) {
      return;
    }

    await select.scrollIntoViewIfNeeded();
    await shortHumanDelay(250, 600);
    await select.selectOption({ value: chosen.value }).catch(async () => {
      await select.selectOption({ label: chosen.label });
    });
    this.interaction.log(`  [Select] "${label}" -> "${chosen.label}" (${result.source})`);
    await shortHumanDelay(300, 700);
  }

  private async handleTextInputField(
    page: Page,
    modal: Locator,
    input: Locator,
    job: ScrapedJob,
  ): Promise<void> {
    const existingValue = (await input.inputValue().catch(() => '')).trim();
    if (existingValue.length > 0) {
      return;
    }

    const inputType = ((await input.getAttribute('type').catch(() => 'text')) ?? 'text').toLowerCase();
    const tagName = await input.evaluate((el) => el.tagName.toLowerCase()).catch(() => 'input');
    const isTextarea = tagName === 'textarea';
    const isNumeric =
      inputType === 'number' ||
      ((await input.getAttribute('inputmode').catch(() => '')) ?? '').toLowerCase() === 'numeric';

    const label = await this.findFieldLabel(modal, input);
    if (!label) {
      return;
    }

    if (inputType === 'file' || inputType === 'hidden' || inputType === 'search') {
      return;
    }

    const result = await this.ai.resolveFieldAnswer({
      label,
      fieldType: isTextarea ? 'textarea' : isNumeric ? 'number' : 'text',
      jobTitle: job.title,
      company: job.company,
    });

    await humanType(page, input, result.answer, true);

    const role = (await input.getAttribute('role').catch(() => '')) ?? '';
    const ariaAuto = (await input.getAttribute('aria-autocomplete').catch(() => '')) ?? '';
    if (role === 'combobox' || ariaAuto === 'list') {
      await shortHumanDelay(700, 1200);
      await page.keyboard.press('ArrowDown').catch(() => {});
      await shortHumanDelay(200, 400);
      await page.keyboard.press('Enter').catch(() => {});
    }

    this.interaction.log(`  [Input] "${label}" -> "${result.answer}" (${result.source})`);
    await shortHumanDelay(300, 700);
  }

  private async findFieldLabel(modal: Locator, field: Locator): Promise<string> {
    const domLabel = await field
      .evaluate((el) => {
        const id = el.getAttribute('id');
        if (id) {
          const modalRoot =
            el.closest('.jobs-easy-apply-modal, div[role="dialog"]') ?? document;
          const byFor = modalRoot.querySelector(`label[for="${CSS.escape(id)}"]`);
          const text = byFor?.textContent?.replace(/\s+/g, ' ').trim();
          if (text) {
            return text;
          }
        }
        const container = el.closest('.fb-dash-form-element, .artdeco-text-input--container, div');
        if (!container) {
          return '';
        }
        const lbl = container.querySelector('label, span.fb-dash-form-element__label');
        return lbl?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
      })
      .catch(() => '');

    if (domLabel) {
      return domLabel;
    }

    const ariaLabel = ((await field.getAttribute('aria-label').catch(() => '')) ?? '').trim();
    if (ariaLabel) {
      return ariaLabel;
    }

    return ((await field.getAttribute('placeholder').catch(() => '')) ?? '').trim();
  }

  private findMatchingOptionIndex(options: string[], answer: string): number {
    const normalizedAnswer = answer.trim().toLowerCase();
    const exactIndex = options.findIndex((o) => o.trim().toLowerCase() === normalizedAnswer);
    if (exactIndex >= 0) {
      return exactIndex;
    }

    return options.findIndex(
      (o) =>
        o.toLowerCase().includes(normalizedAnswer) || normalizedAnswer.includes(o.toLowerCase()),
    );
  }

  private async collectModalErrors(modal: Locator): Promise<string[]> {
    const errorLocators = modal.locator(
      '.artdeco-inline-feedback--error, [data-test-form-element-error-messages]',
    );
    const count = await errorLocators.count();
    const errors: string[] = [];

    for (let i = 0; i < count; i++) {
      const el = errorLocators.nth(i);
      if (await el.isVisible().catch(() => false)) {
        const text = (await el.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
        if (text) {
          errors.push(text);
        }
      }
    }
    return errors;
  }

  private async dismissModalIfOpen(page: Page): Promise<void> {
    const dismissBtn = page
      .locator(
        'button[aria-label="Descartar"], button[aria-label="Dismiss"], button[data-test-modal-close-btn]',
      )
      .first();

    if (await dismissBtn.isVisible().catch(() => false)) {
      await dismissBtn.click().catch(() => {});
      await shortHumanDelay(500, 900);

      const confirmDiscard = page
        .locator(
          'button[data-control-name="discard_application_confirm_btn"], button:has-text("Descartar"), button:has-text("Discard")',
        )
        .last();
      if (await confirmDiscard.isVisible().catch(() => false)) {
        await confirmDiscard.click().catch(() => {});
        await shortHumanDelay(400, 800);
      }
    }
  }
}
