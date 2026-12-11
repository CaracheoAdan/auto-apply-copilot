import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Locator, Page } from 'playwright';
import type { JobEvaluationResult } from '../services/ai.service.js';
import {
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

interface ComputrabajoCard {
  jobId: string;
  url: string;
}

/**
 * Scraper modular para Computrabajo México (mx.computrabajo.com) con modo Vista Previa,
 * carga automática de ./cv.pdf si aparece input file, y freno Human-in-the-loop antes de postularse.
 */
export class ComputrabajoScraper extends BaseJobScraper {
  readonly platform: JobPlatform = 'computrabajo';
  readonly loginUrl = 'https://candidato.mx.computrabajo.com/Acceso/';

  async runLoginMode(): Promise<void> {
    this.interaction.log('\n[Computrabajo] Iniciando Modo Login Manual...');
    const { context, page } = await this.launchPersistentBrowser(false);

    try {
      await page.goto(this.loginUrl, { waitUntil: 'domcontentloaded' });
      await page.bringToFront();

      this.interaction.log('==============================================================');
      this.interaction.log(' INSTRUCCIONES DE LOGIN MANUAL (COMPUTRABAJO MÉXICO)');
      this.interaction.log(' 1. Inicia sesión en la ventana de Chromium abierta.');
      this.interaction.log(' 2. Verifica que estés dentro de tu perfil de candidato.');
      this.interaction.log(' 3. Confirma aquí cuando la sesión esté activa.');
      this.interaction.log('==============================================================');

      await this.interaction.waitForUser(
        'Cuando tu sesión en Computrabajo México esté iniciada, confirma para guardar cookies y cerrar.',
        [{ label: 'Ya inicié sesión — Guardar y cerrar', value: 'ok', style: 'success' }],
      );

      this.db.recordPlatformLogin(this.platform, this.getPlatformUserDataDir());
      this.interaction.log(
        `[Computrabajo] Sesión persistida correctamente en: user-data/${this.platform}`,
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
            ? '\n[Computrabajo Preview] Pasada 1: Priorizando vacantes de los últimos 3 días...'
            : '\n[Computrabajo Preview] Cupo pendiente; ampliando búsqueda a vacantes más recientes...',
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
              `\n[Computrabajo Preview | ${tag}] Buscando "${query}" en "${searchLocation}"...`,
            );

            for (let pageNumber = 1; pageNumber <= 3; pageNumber++) {
              if (stats.planned >= maxJobsToEvaluate || this.interaction.isCancelled()) {
                break;
              }

              const searchUrl = this.buildSearchUrl(
                query,
                searchLocation,
                pageNumber,
                onlyLast3Days,
              );
              let cards: ComputrabajoCard[] = [];
              try {
                await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
                await humanDelay(1800, 3000);
                await humanScroll(page, undefined, 750);

                cards = await this.collectCards(page);
                if (cards.length === 0 && pageNumber === 1) {
                  // Fallback por query parameter genérico manteniendo orden por fecha y filtro de 3 días
                  const fallbackParams = new URLSearchParams({
                    q: query,
                    by: 'publicationtime',
                  });
                  if (onlyLast3Days) {
                    fallbackParams.set('pubdate', '3');
                  }
                  const fallbackUrl = `https://mx.computrabajo.com/empleos?${fallbackParams.toString()}`;
                  await page.goto(fallbackUrl, { waitUntil: 'domcontentloaded' });
                  await humanDelay(1600, 2800);
                  cards = await this.collectCards(page);
                }
            } catch (navError) {
              if (this.interaction.isCancelled()) {
                break;
              }
              stats.errors += 1;
              const msg = navError instanceof Error ? navError.message : String(navError);
              this.interaction.warn(
                `[Computrabajo Preview] Error cargando búsqueda "${query}" (${searchLocation}): ${msg}`,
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

                const job = await this.extractJobDetails(page, card, searchLocation);
                this.interaction.log(
                  `[Computrabajo Preview] Evaluando: ${job.title} | ${job.company} (${job.location})`,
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
                this.interaction.warn(`[Computrabajo Preview] Error en ${card.url}: ${msg}`);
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
      this.interaction.error(`[Computrabajo] URL rechazada: ${msg}`);
      return 'error';
    }

    const jobId =
      existingRecord?.jobId ??
      crypto.createHash('sha1').update(safeJobUrl).digest('hex').slice(0, 12);

    const { context, page } = await this.launchPersistentBrowser(false);
    try {
      await page.goto(safeJobUrl, { waitUntil: 'domcontentloaded' });
      await humanDelay(1800, 3000);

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

      return await this.handleComputrabajoApplyPage(page, job, evaluation);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.interaction.error(`[Computrabajo] Error al postular en ${jobUrl}: ${msg}`);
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
            ? '\n[Computrabajo] Pasada 1: Priorizando vacantes de los últimos 3 días...'
            : '\n[Computrabajo] Cupo pendiente; ampliando búsqueda a vacantes más recientes...',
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
              `\n[Computrabajo | ${tag}] Buscando "${query}" en "${searchLocation}"...`,
            );

            for (let pageNumber = 1; pageNumber <= 3; pageNumber++) {
              if (
                processedApplications >= this.config.maxApplicationsPerRun ||
                this.interaction.isCancelled()
              ) {
                break;
              }

              const searchUrl = this.buildSearchUrl(
                query,
                searchLocation,
                pageNumber,
                onlyLast3Days,
              );
            let cards: ComputrabajoCard[] = [];
            try {
              await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
              await humanDelay(1800, 3000);
              await humanScroll(page, undefined, 750);
              cards = await this.collectCards(page);
            } catch (navError) {
              if (this.interaction.isCancelled()) {
                break;
              }
              stats.skippedOrErrors += 1;
              const msg = navError instanceof Error ? navError.message : String(navError);
              this.interaction.warn(
                `[Computrabajo] Error cargando búsqueda "${query}" (${searchLocation}): ${msg}`,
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
                await humanDelay(1500, 2600);

                const job = await this.extractJobDetails(page, card, searchLocation);
                this.interaction.log('\n--------------------------------------------------------------');
                this.interaction.log(`[Computrabajo] Evaluando: ${job.title} | ${job.company}`);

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

                const outcome = await this.handleComputrabajoApplyPage(page, job, evaluation);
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
                this.interaction.error(`[Computrabajo] Error en vacante ${card.url}: ${msg}`);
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

  buildSearchUrl(
    query: string,
    location: string,
    pageNumber: number,
    onlyLast3Days = true,
  ): string {
    const slugify = (val: string): string =>
      val
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');

    const querySlug = slugify(query);
    const primaryLocation = location.split(',')[0]?.trim() || 'guanajuato';
    const locSlug = slugify(primaryLocation);
    const params = new URLSearchParams({
      by: 'publicationtime',
      p: String(pageNumber),
    });
    if (onlyLast3Days) {
      params.set('pubdate', '3');
    }
    return `https://mx.computrabajo.com/trabajo-de-${querySlug}-en-${locSlug}?${params.toString()}`;
  }

  private async collectCards(page: Page): Promise<ComputrabajoCard[]> {
    const urls = await page.evaluate(() => {
      const unique = new Set<string>();
      const anchors = document.querySelectorAll(
        'article.box_offer a.js-o-link, a.js-o-link[href*="/ofertas-de-trabajo/"]',
      );
      for (const anchor of anchors) {
        const href = anchor.getAttribute('href');
        if (!href) {
          continue;
        }
        try {
          const parsed = new URL(href, 'https://mx.computrabajo.com');
          parsed.hash = '';
          parsed.search = '';
          if (parsed.pathname.includes('/ofertas-de-trabajo/')) {
            unique.add(parsed.toString());
          }
        } catch {
          // Ignorar URLs malformadas
        }
      }
      return Array.from(unique);
    });

    return urls.map((url) => ({
      jobId: crypto.createHash('sha1').update(url).digest('hex').slice(0, 12),
      url,
    }));
  }

  private async extractJobDetails(
    page: Page,
    card: ComputrabajoCard,
    fallbackLocation?: string,
  ): Promise<ScrapedJob> {
    const title = await this.firstText(page, [
      'h1.fwB',
      'h1[class*="title"]',
      'h1',
    ]);

    const company = await this.firstText(page, [
      'a.dIB.fs16',
      '.info_company a',
      '.box_detail .fs16 a',
      'a[href*="/empresas/"]',
    ]);

    const location = await this.firstText(page, [
      '.box_detail p.fs16',
      '.container p.fc_aux',
    ]);

    const description = await this.firstText(page, [
      'div[div-link="oferta"]',
      '.box_detail .mbB',
      '.bWord',
    ]);

    return {
      platform: this.platform,
      jobId: card.jobId,
      url: card.url,
      title: title || `Vacante Computrabajo ${card.jobId}`,
      company: company || 'Empresa confidencial / no especificada',
      location:
        location || fallbackLocation || this.config.searchLocations[0] || 'Celaya, Guanajuato',
      description: description || 'Sin descripción extraída.',
    };
  }

  private async handleComputrabajoApplyPage(
    page: Page,
    job: ScrapedJob,
    evaluation: JobEvaluationResult,
  ): Promise<'lista_para_validar' | 'enviada' | 'descartada'> {
    // Verificar si ya está postulada
    const alreadyApplied = await page
      .locator(':text("Ya te postulaste"), :text("Postulado")')
      .first()
      .isVisible()
      .catch(() => false);

    if (alreadyApplied) {
      this.db.upsertApplication({
        platform: this.platform,
        jobId: job.jobId,
        url: job.url,
        title: job.title,
        company: job.company,
        location: job.location,
        status: 'enviada',
        reason: 'Ya aparecía como postulada en Computrabajo.',
        score: evaluation.puntajeAjuste,
        roleDetected: evaluation.rolDetectado,
      });
      return 'enviada';
    }

    // Subir CV si hay un input[type="file"] visible o presente en la página de postulación
    const fileInput = page.locator('input[type="file"]').first();
    if ((await fileInput.count().catch(() => 0)) > 0 && fs.existsSync(this.profile.cvPath)) {
      await fileInput.setInputFiles(this.profile.cvPath).catch(() => {});
      await shortHumanDelay(700, 1200);
    }

    // Llenar preguntas filtro si ya están visibles antes del botón Postularme
    await this.fillVisibleQuestionsIfAny(page, job);

    // FRENO CRÍTICO: En Computrabajo el botón "Postularme" puede enviar la candidatura de inmediato.
    // Por seguridad, NUNCA hacemos clic automático en "Postularme" / "Enviar".
    const submitCandidate = await this.findApplyTriggerButton(page);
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
    if (submitCandidate) {
      await this.highlightSafetyBrakeButton(submitCandidate);
    }

    this.interaction.log('\n==============================================================');
    this.interaction.log(' FRENO DE SEGURIDAD ACTIVADO (HUMAN-IN-THE-LOOP - COMPUTRABAJO)');
    this.interaction.log(' El bot NO hará clic automático en "Postularme".');
    this.interaction.log(` Puesto   : ${job.title}`);
    this.interaction.log(` Empresa  : ${job.company}`);
    this.interaction.log(` Ubicación: ${job.location}`);
    this.interaction.log(` Ajuste IA: ${evaluation.puntajeAjuste}/100 (${evaluation.rolDetectado})`);
    this.interaction.log(` URL      : ${job.url}`);
    this.interaction.log('==============================================================');

    const answer = await this.interaction.waitForUser(
      `[FRENO COMPUTRABAJO] Revisa "${job.title}" en Chromium y haz clic manual en "Postularme" (responde las preguntas si aparecen).`,
      [
        { label: 'Ya me postulé (Marcar Enviada)', value: 'e', style: 'success' },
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

  private async findApplyTriggerButton(page: Page): Promise<Locator | null> {
    const selectors = [
      'a:has-text("Postularme")',
      'button:has-text("Postularme")',
      'input[type="submit"][value*="Postular"]',
      'button:has-text("Enviar postulación")',
      'a[data-apply-btn]',
    ];
    for (const sel of selectors) {
      const btn = page.locator(sel).first();
      if (await btn.isVisible().catch(() => false)) {
        return btn;
      }
    }
    return null;
  }

  private async fillVisibleQuestionsIfAny(page: Page, job: ScrapedJob): Promise<void> {
    const inputs = page.locator(
      'form input[type="text"], form input[type="number"], form textarea',
    );
    const count = await inputs.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      if (this.interaction.isCancelled()) {
        return;
      }
      const input = inputs.nth(i);
      if (
        !(await input.isVisible().catch(() => false)) ||
        !(await input.isEditable().catch(() => false))
      ) {
        continue;
      }
      const existing = (await input.inputValue().catch(() => '')).trim();
      if (existing.length > 0) {
        continue;
      }
      const placeholder = ((await input.getAttribute('placeholder').catch(() => '')) ?? '').trim();
      const aria = ((await input.getAttribute('aria-label').catch(() => '')) ?? '').trim();
      const label = aria || placeholder;
      if (!label || label.toLowerCase().includes('buscar')) {
        continue;
      }

      const inputType = ((await input.getAttribute('type').catch(() => 'text')) ?? 'text').toLowerCase();
      const tagName = await input.evaluate((el) => el.tagName.toLowerCase()).catch(() => 'input');
      const fieldType =
        tagName === 'textarea' ? 'textarea' : inputType === 'number' ? 'number' : 'text';

      const result = await this.ai.resolveFieldAnswer({
        label,
        fieldType,
        jobTitle: job.title,
        company: job.company,
      });
      await humanType(page, input, result.answer, true);
      this.interaction.log(`  [Computrabajo Input] "${label}" -> "${result.answer}"`);
    }
  }
}
