import crypto from 'node:crypto';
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

interface IndeedCard {
  jobId: string;
  url: string;
}

/**
 * Scraper modular para Indeed México (mx.indeed.com) con modo Vista Previa,
 * carga automática de ./cv.pdf, pausa manual ante verificaciones anti-bot y freno de seguridad.
 */
export class IndeedScraper extends BaseJobScraper {
  readonly platform: JobPlatform = 'indeed';
  readonly loginUrl = 'https://secure.indeed.com/auth';

  async runLoginMode(): Promise<void> {
    this.interaction.log('\n[Indeed] Iniciando Modo Login Manual...');
    const { context, page } = await this.launchPersistentBrowser(false);

    try {
      await page.goto(this.loginUrl, { waitUntil: 'domcontentloaded' });
      await page.bringToFront();

      this.interaction.log('==============================================================');
      this.interaction.log(' INSTRUCCIONES DE LOGIN MANUAL (INDEED MÉXICO)');
      this.interaction.log(' 1. Inicia sesión en la ventana de Chromium abierta.');
      this.interaction.log(' 2. Resuelve cualquier verificación humana si aparece.');
      this.interaction.log(' 3. Cuando veas tu cuenta activa en Indeed, confirma para guardar.');
      this.interaction.log('==============================================================');

      await this.interaction.waitForUser(
        'Cuando tu sesión en Indeed México esté iniciada, confirma para guardar cookies y cerrar.',
        [{ label: 'Ya inicié sesión — Guardar y cerrar', value: 'ok', style: 'success' }],
      );

      this.db.recordPlatformLogin(this.platform, this.getPlatformUserDataDir());
      this.interaction.log(
        `[Indeed] Sesión persistida correctamente en: user-data/${this.platform}`,
      );
    } finally {
      await this.closeBrowserSafely(context);
    }
  }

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
      for (const onlyLast3Days of [true, false]) {
        if (stats.planned >= maxJobsToEvaluate || this.interaction.isCancelled()) {
          break;
        }
        this.interaction.log(
          onlyLast3Days
            ? '\n[Indeed Preview] Pasada 1: Priorizando vacantes de los últimos 3 días...'
            : '\n[Indeed Preview] Cupo pendiente; ampliando búsqueda a vacantes más recientes...',
        );

        for (const searchLocation of locations) {
          if (stats.planned >= maxJobsToEvaluate || this.interaction.isCancelled()) {
            break;
          }

          for (const query of this.config.searchQueries) {
            if (stats.planned >= maxJobsToEvaluate || this.interaction.isCancelled()) {
              break;
            }

            const tag = onlyLast3Days ? 'Últimos 3 días' : 'Más recientes';
            this.interaction.log(
              `\n[Indeed Preview | ${tag}] Buscando "${query}" en "${searchLocation}"...`,
            );

            for (let pageIdx = 0; pageIdx < 3; pageIdx++) {
              if (stats.planned >= maxJobsToEvaluate || this.interaction.isCancelled()) {
                break;
              }

              const searchUrl = this.buildSearchUrl(
                query,
                searchLocation,
                pageIdx * 10,
                onlyLast3Days,
              );
            let cards: IndeedCard[] = [];
            try {
              await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
              await humanDelay(1800, 3200);

              const canProceed = await this.waitIfHumanVerificationRequired(page);
              if (!canProceed) {
                return stats;
              }

              await humanScroll(page, undefined, 700);
              cards = await this.collectCards(page);
            } catch (navError) {
              if (this.interaction.isCancelled()) {
                break;
              }
              stats.errors += 1;
              const msg = navError instanceof Error ? navError.message : String(navError);
              this.interaction.warn(
                `[Indeed Preview] Error cargando búsqueda "${query}" (${searchLocation}): ${msg}`,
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
                await page.goto(card.url, { waitUntil: 'domcontentloaded' });
                await humanDelay(1500, 2600);

                const ok = await this.waitIfHumanVerificationRequired(page);
                if (!ok) {
                  return stats;
                }

                const job = await this.extractJobDetails(page, card, searchLocation);
                this.interaction.log(
                  `[Indeed Preview] Evaluando: ${job.title} | ${job.company} (${job.location})`,
                );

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
                this.interaction.warn(`[Indeed Preview] Error en ${card.url}: ${msg}`);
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

  async applyToJob(
    jobUrl: string,
    existingRecord?: ExistingJobMeta,
  ): Promise<'lista_para_validar' | 'enviada' | 'descartada' | 'error'> {
    let safeJobUrl: string;
    try {
      safeJobUrl = this.assertSafeUrl(jobUrl);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.interaction.error(`[Indeed] URL rechazada: ${msg}`);
      return 'error';
    }

    const jkMatch = safeJobUrl.match(/[?&]jk=([a-zA-Z0-9_-]+)/);
    const jobId =
      existingRecord?.jobId ??
      jkMatch?.[1] ??
      crypto.createHash('sha1').update(safeJobUrl).digest('hex').slice(0, 12);

    const { context, page } = await this.launchPersistentBrowser(false);
    try {
      await page.goto(safeJobUrl, { waitUntil: 'domcontentloaded' });
      await humanDelay(1800, 3000);

      const canProceed = await this.waitIfHumanVerificationRequired(page);
      if (!canProceed) {
        return 'error';
      }

      const job = await this.extractJobDetails(page, { jobId, url: safeJobUrl });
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

      return await this.runIndeedApplyOnCurrentPage(page, job, evaluation);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.interaction.error(`[Indeed] Error al postular en ${jobUrl}: ${msg}`);
      return 'error';
    } finally {
      await this.closeBrowserSafely(context);
    }
  }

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
            ? '\n[Indeed] Pasada 1: Priorizando vacantes de los últimos 3 días...'
            : '\n[Indeed] Cupo pendiente; ampliando búsqueda a vacantes más recientes...',
        );

        for (const searchLocation of this.config.searchLocations) {
          if (
            processedApplications >= this.config.maxApplicationsPerRun ||
            this.interaction.isCancelled()
          ) {
            break;
          }

          for (const query of this.config.searchQueries) {
            if (
              processedApplications >= this.config.maxApplicationsPerRun ||
              this.interaction.isCancelled()
            ) {
              break;
            }

            const tag = onlyLast3Days ? 'Últimos 3 días' : 'Más recientes';
            this.interaction.log(
              `\n[Indeed | ${tag}] Buscando "${query}" en "${searchLocation}"...`,
            );

            for (let pageIdx = 0; pageIdx < 3; pageIdx++) {
              if (
                processedApplications >= this.config.maxApplicationsPerRun ||
                this.interaction.isCancelled()
              ) {
                break;
              }

              const searchUrl = this.buildSearchUrl(
                query,
                searchLocation,
                pageIdx * 10,
                onlyLast3Days,
              );
            let cards: IndeedCard[] = [];
            try {
              await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
              await humanDelay(1800, 3200);

              const canProceed = await this.waitIfHumanVerificationRequired(page);
              if (!canProceed) {
                return stats;
              }

              await humanScroll(page, undefined, 700);
              cards = await this.collectCards(page);
            } catch (navError) {
              if (this.interaction.isCancelled()) {
                break;
              }
              stats.skippedOrErrors += 1;
              const msg = navError instanceof Error ? navError.message : String(navError);
              this.interaction.warn(
                `[Indeed] Error cargando búsqueda "${query}" (${searchLocation}): ${msg}`,
              );
              break;
            }
            if (cards.length === 0) {
              break;
            }

            for (const card of cards) {
              if (processedApplications >= this.config.maxApplicationsPerRun || this.interaction.isCancelled()) {
                break;
              }
              if (this.db.hasBeenProcessed(card.url, this.platform, card.jobId)) {
                continue;
              }

              stats.inspected += 1;
              try {
                await page.goto(card.url, { waitUntil: 'domcontentloaded' });
                await humanDelay(1600, 2800);

                if (!(await this.waitIfHumanVerificationRequired(page))) {
                  return stats;
                }

                const job = await this.extractJobDetails(page, card, searchLocation);
                this.interaction.log('\n--------------------------------------------------------------');
                this.interaction.log(`[Indeed] Evaluando: ${job.title} | ${job.company}`);

                const evaluation = await this.ai.evaluateJob(job);
                this.interaction.log(
                  `[Gemini] aplica=${evaluation.aplica} | ajuste=${evaluation.puntajeAjuste}/100 | ${evaluation.razon}`,
                );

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
                  stats.discarded += 1;
                  continue;
                }

                const outcome = await this.runIndeedApplyOnCurrentPage(page, job, evaluation);
                if (outcome === 'enviada') {
                  stats.submittedByUser += 1;
                  processedApplications += 1;
                } else if (outcome === 'lista_para_validar') {
                  stats.readyForValidation += 1;
                  processedApplications += 1;
                } else if (outcome === 'descartada') {
                  stats.discarded += 1;
                } else {
                  stats.skippedOrErrors += 1;
                }
              } catch (error) {
                if (this.interaction.isCancelled()) {
                  break;
                }
                stats.skippedOrErrors += 1;
                const msg = error instanceof Error ? error.message : String(error);
                this.interaction.error(`[Indeed] Error en vacante ${card.url}: ${msg}`);
              }

              await humanDelay(1500, 3000);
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

  buildSearchUrl(
    query: string,
    location: string,
    start: number,
    onlyLast3Days = true,
  ): string {
    const params = new URLSearchParams({
      q: query,
      l: location,
      iafilter: '1',
      sort: 'date',
      start: String(start),
    });
    if (onlyLast3Days) {
      params.set('fromage', '3');
    }
    return `https://mx.indeed.com/jobs?${params.toString()}`;
  }

  private async waitIfHumanVerificationRequired(page: Page): Promise<boolean> {
    const title = (await page.title().catch(() => '')).toLowerCase();
    const challengeSelectors = [
      '#challenge-running',
      'iframe[src*="turnstile"]',
      'iframe[src*="hcaptcha"]',
      'iframe[src*="recaptcha"]',
    ];

    let challengeDetected =
      title.includes('just a moment') ||
      title.includes('un momento') ||
      title.includes('security check') ||
      title.includes('verificación');

    if (!challengeDetected) {
      for (const sel of challengeSelectors) {
        if (await page.locator(sel).first().isVisible().catch(() => false)) {
          challengeDetected = true;
          break;
        }
      }
    }

    if (!challengeDetected) {
      return true;
    }

    await page.bringToFront().catch(() => {});
    const answer = await this.interaction.waitForUser(
      '[Indeed] Se detectó una verificación humana / CAPTCHA en Chromium. Resuélvela manualmente en la ventana abierta y confirma para continuar.',
      [
        { label: 'Ya la resolví — Continuar', value: 'ok', style: 'success' },
        { label: 'Cancelar búsqueda en Indeed', value: 'cancelar', style: 'danger' },
      ],
    );

    return answer.toLowerCase() !== 'cancelar';
  }

  private async collectCards(page: Page): Promise<IndeedCard[]> {
    const rawIds = await page.evaluate(() => {
      const ids = new Set<string>();
      const nodes = document.querySelectorAll('[data-jk], a.jcs-JobTitle[href*="jk="]');
      for (const node of nodes) {
        const jk = node.getAttribute('data-jk');
        if (jk && jk.trim().length > 0) {
          ids.add(jk.trim());
          continue;
        }
        const href = node.getAttribute('href') || '';
        const match = href.match(/[?&]jk=([a-zA-Z0-9_-]+)/);
        if (match && match[1]) {
          ids.add(match[1]);
        }
      }
      return Array.from(ids);
    });

    return rawIds.map((jobId) => ({
      jobId,
      url: `https://mx.indeed.com/viewjob?jk=${jobId}`,
    }));
  }

  private async extractJobDetails(
    page: Page,
    card: IndeedCard,
    fallbackLocation?: string,
  ): Promise<ScrapedJob> {
    const title = await this.firstText(page, [
      'h1.jobsearch-JobInfoHeader-title',
      'h1[data-testid="jobsearch-JobInfoHeader-title"]',
      'h1',
    ]);

    const company = await this.firstText(page, [
      '[data-testid="inlineHeader-companyName"] a',
      '[data-testid="inlineHeader-companyName"]',
      '.jobsearch-InlineCompanyRating div',
    ]);

    const location = await this.firstText(page, [
      '[data-testid="inlineHeader-companyLocation"]',
      '[data-testid="job-location"]',
      '.jobsearch-JobInfoHeader-subtitle div:last-child',
    ]);

    const description = await this.firstText(page, [
      '#jobDescriptionText',
      '.jobsearch-JobComponent-description',
    ]);

    return {
      platform: this.platform,
      jobId: card.jobId,
      url: card.url,
      title: title || `Vacante Indeed ${card.jobId}`,
      company: company || 'Empresa no especificada',
      location:
        location || fallbackLocation || this.config.searchLocations[0] || 'Celaya, Guanajuato',
      description: description || 'Sin descripción extraída.',
    };
  }

  private async runIndeedApplyOnCurrentPage(
    page: Page,
    job: ScrapedJob,
    evaluation: JobEvaluationResult,
  ): Promise<'lista_para_validar' | 'enviada' | 'descartada' | 'error'> {
    const applyBtnSelectors = [
      '#indeedApplyButton',
      'button[id*="indeedApply"]',
      'button:has-text("Postularse ahora")',
      'button:has-text("Apply now")',
      'a:has-text("Postularse ahora")',
    ];

    let applyButton: Locator | null = null;
    for (const sel of applyBtnSelectors) {
      const btn = page.locator(sel).first();
      if ((await btn.isVisible().catch(() => false)) && (await btn.isEnabled().catch(() => false))) {
        applyButton = btn;
        break;
      }
    }

    if (!applyButton) {
      // Puede ser redirección externa ("Postularse en el sitio de la empresa")
      await page.bringToFront().catch(() => {});
      this.db.upsertApplication({
        platform: this.platform,
        jobId: job.jobId,
        url: job.url,
        title: job.title,
        company: job.company,
        location: job.location,
        status: 'lista_para_validar',
        reason: `${evaluation.razon} (Requiere postulación externa en sitio de la empresa)`,
        score: evaluation.puntajeAjuste,
        roleDetected: evaluation.rolDetectado,
      });

      const choice = await this.interaction.waitForUser(
        `[Indeed] "${job.title}" usa postulación externa o ya fue aplicada. Revísala en Chromium.`,
        [
          { label: 'Ya me postulé (Marcar Enviada)', value: 'e', style: 'success' },
          { label: 'Dejar Lista para Validar', value: '', style: 'primary' },
          { label: 'Descartar', value: 'd', style: 'danger' },
        ],
      );
      const normalized = choice.toLowerCase();
      if (normalized === 'e') {
        this.db.updateStatus(job.url, 'enviada');
        return 'enviada';
      }
      if (normalized === 'd') {
        this.db.updateStatus(job.url, 'descartada');
        return 'descartada';
      }
      return 'lista_para_validar';
    }

    await humanClick(page, applyButton);
    await humanDelay(2000, 3500);

    // Recorrer pasos del formulario de Indeed Apply con freno obligatorio antes de enviar
    let cvUploaded = false;
    for (let step = 1; step <= 12; step++) {
      if (!(await this.waitIfHumanVerificationRequired(page))) {
        return 'error';
      }

      const submitBtn = await this.findIndeedSubmitButton(page);
      if (submitBtn) {
        return this.triggerSafetyBrake(page, submitBtn, job, evaluation);
      }

      if (!cvUploaded) {
        cvUploaded = await this.uploadCvIfPresent(page);
      }

      await this.fillVisibleFields(page, job);
      await shortHumanDelay(700, 1300);

      const submitAfterFill = await this.findIndeedSubmitButton(page);
      if (submitAfterFill) {
        return this.triggerSafetyBrake(page, submitAfterFill, job, evaluation);
      }

      const continueBtn = await this.findSafeContinueButton(page);
      if (!continueBtn) {
        return this.pauseForManualCompletion(page, job, evaluation);
      }

      await humanClick(page, continueBtn);
      await humanDelay(1600, 2800);
    }

    return this.pauseForManualCompletion(page, job, evaluation);
  }

  private async findIndeedSubmitButton(page: Page): Promise<Locator | null> {
    const selectors = [
      'button:has-text("Enviar postulación")',
      'button:has-text("Submit your application")',
      'button:has-text("Enviar solicitud")',
      'button:has-text("Submit application")',
    ];
    for (const sel of selectors) {
      const btn = page.locator(sel).first();
      if (await btn.isVisible().catch(() => false)) {
        return btn;
      }
    }
    return null;
  }

  private async findSafeContinueButton(page: Page): Promise<Locator | null> {
    const selectors = [
      'button:has-text("Continuar")',
      'button:has-text("Continue")',
      'button:has-text("Siguiente")',
      'button:has-text("Next")',
      'button:has-text("Revisar tu postulación")',
      'button:has-text("Review your application")',
    ];
    for (const sel of selectors) {
      const btn = page.locator(sel).first();
      if (!(await btn.isVisible().catch(() => false)) || !(await btn.isEnabled().catch(() => false))) {
        continue;
      }
      const text = (await btn.innerText().catch(() => '')).toLowerCase();
      if (text.includes('enviar') || text.includes('submit')) {
        continue;
      }
      return btn;
    }
    return null;
  }

  private async uploadCvIfPresent(page: Page): Promise<boolean> {
    const fileInput = page.locator('input[type="file"]').first();
    if ((await fileInput.count().catch(() => 0)) === 0) {
      return false;
    }
    if (!fs.existsSync(this.profile.cvPath)) {
      return false;
    }
    try {
      await fileInput.setInputFiles(this.profile.cvPath);
      await shortHumanDelay(900, 1500);
      this.interaction.log(`  [Indeed CV] CV adjuntado desde: ${path.basename(this.profile.cvPath)}`);
      return true;
    } catch {
      return false;
    }
  }

  private async fillVisibleFields(page: Page, job: ScrapedJob): Promise<void> {
    const textInputs = page.locator(
      'input[type="text"], input[type="number"], input[type="tel"], input[type="email"], textarea',
    );
    const count = await textInputs.count();
    for (let i = 0; i < count; i++) {
      if (this.interaction.isCancelled()) {
        return;
      }
      const input = textInputs.nth(i);
      if (
        !(await input.isVisible().catch(() => false)) ||
        !(await input.isEditable().catch(() => false))
      ) {
        continue;
      }
      const currentVal = (await input.inputValue().catch(() => '')).trim();
      if (currentVal.length > 0) {
        continue;
      }

      const label = await this.resolveInputLabel(input);
      if (!label) {
        continue;
      }

      const inputType = ((await input.getAttribute('type').catch(() => 'text')) ?? 'text').toLowerCase();
      const tagName = await input.evaluate((el) => el.tagName.toLowerCase()).catch(() => 'input');
      const result = await this.ai.resolveFieldAnswer({
        label,
        fieldType: tagName === 'textarea' ? 'textarea' : inputType === 'number' ? 'number' : 'text',
        jobTitle: job.title,
        company: job.company,
      });

      await humanType(page, input, result.answer, true);
      this.interaction.log(`  [Indeed Input] "${label}" -> "${result.answer}" (${result.source})`);
    }

    const selects = page.locator('select');
    const selectCount = await selects.count();
    for (let i = 0; i < selectCount; i++) {
      if (this.interaction.isCancelled()) {
        return;
      }
      const sel = selects.nth(i);
      if (!(await sel.isVisible().catch(() => false))) {
        continue;
      }
      const optionEls = sel.locator('option');
      const optCount = await optionEls.count();
      const options: Array<{ value: string; label: string }> = [];
      for (let j = 0; j < optCount; j++) {
        const value = (await optionEls.nth(j).getAttribute('value').catch(() => '')) ?? '';
        const text = (await optionEls.nth(j).innerText().catch(() => '')).trim();
        if (text && !text.toLowerCase().includes('seleccion')) {
          options.push({ value, label: text });
        }
      }
      if (options.length === 0) {
        continue;
      }
      const currentVal = await sel.inputValue().catch(() => '');
      if (currentVal && options.some((o) => o.value === currentVal)) {
        continue;
      }

      const label = await this.resolveInputLabel(sel);
      if (!label) {
        continue;
      }

      const result = await this.ai.resolveFieldAnswer({
        label,
        fieldType: 'select',
        options: options.map((o) => o.label),
        jobTitle: job.title,
        company: job.company,
      });
      const match = options.find((o) =>
        o.label.toLowerCase().includes(result.answer.toLowerCase()),
      );
      const chosen = match ?? options[0];
      if (chosen) {
        await sel.selectOption({ value: chosen.value }).catch(() => {});
        this.interaction.log(`  [Indeed Select] "${label}" -> "${chosen.label}"`);
      }
    }
  }

  private async resolveInputLabel(field: Locator): Promise<string> {
    const aria = ((await field.getAttribute('aria-label').catch(() => '')) ?? '').trim();
    if (aria) {
      return aria;
    }
    const text = await field
      .evaluate((el) => {
        const id = el.getAttribute('id');
        if (id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(id)}"]`);
          if (lbl?.textContent) {
            return lbl.textContent.replace(/\s+/g, ' ').trim();
          }
        }
        const parent = el.closest('div, fieldset');
        const lbl = parent?.querySelector('label, legend');
        return lbl?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
      })
      .catch(() => '');
    if (text) {
      return text;
    }
    return ((await field.getAttribute('placeholder').catch(() => '')) ?? '').trim();
  }

  private async triggerSafetyBrake(
    page: Page,
    submitButton: Locator,
    job: ScrapedJob,
    evaluation: JobEvaluationResult,
  ): Promise<'lista_para_validar' | 'enviada' | 'descartada'> {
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
    this.interaction.log(' FRENO DE SEGURIDAD ACTIVADO (HUMAN-IN-THE-LOOP - INDEED)');
    this.interaction.log(` Puesto   : ${job.title}`);
    this.interaction.log(` Empresa  : ${job.company}`);
    this.interaction.log(` Ubicación: ${job.location}`);
    this.interaction.log(` Ajuste IA: ${evaluation.puntajeAjuste}/100 (${evaluation.rolDetectado})`);
    this.interaction.log(` URL      : ${job.url}`);
    this.interaction.log('==============================================================');

    const answer = await this.interaction.waitForUser(
      `[FRENO INDEED] Revisa "${job.title}" en Chromium y haz clic manual en enviar si deseas postularte.`,
      [
        { label: 'Ya la envié (Marcar Enviada)', value: 'e', style: 'success' },
        { label: 'Dejar Lista para Validar', value: '', style: 'primary' },
        { label: 'Descartar', value: 'd', style: 'danger' },
      ],
    );

    const normalized = answer.toLowerCase();
    const status =
      normalized === 'e'
        ? 'enviada'
        : normalized === 'd'
          ? 'descartada'
          : 'lista_para_validar';
    this.db.updateStatus(job.url, status);
    return status;
  }

  private async pauseForManualCompletion(
    page: Page,
    job: ScrapedJob,
    evaluation: JobEvaluationResult,
  ): Promise<'lista_para_validar' | 'enviada' | 'descartada'> {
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
    });

    await page.bringToFront().catch(() => {});
    const choice = await this.interaction.waitForUser(
      `[Indeed] Completa manualmente los últimos pasos de "${job.title}" en Chromium.`,
      [
        { label: 'Ya la envié (Marcar Enviada)', value: 'e', style: 'success' },
        { label: 'Dejar Lista para Validar', value: '', style: 'primary' },
        { label: 'Descartar', value: 'd', style: 'danger' },
      ],
    );
    const normalized = choice.toLowerCase();
    const status =
      normalized === 'e'
        ? 'enviada'
        : normalized === 'd'
          ? 'descartada'
          : 'lista_para_validar';
    this.db.updateStatus(job.url, status);
    return status;
  }
}
