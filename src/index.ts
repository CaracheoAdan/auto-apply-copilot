import 'dotenv/config';
import fs from 'node:fs';
import { getEffectiveProfileAndConfig, getRuntimeConfig } from './config/profile.js';
import { isJobPlatform, type JobPlatform } from './types/contracts.js';
import { createScraper, SUPPORTED_PLATFORMS } from './scrapers/factory.js';
import { startWebServer } from './server/web.server.js';
import { AiService } from './services/ai.service.js';
import { CvNotFoundError, CvService } from './services/cv.service.js';
import { DbService } from './services/db.service.js';
import { TerminalInteractionBridge } from './utils/interaction.js';
import { TerminalPrompt } from './utils/prompt.js';

function printBanner(): void {
  console.log('\n==============================================================');
  console.log(' AUTO-APPLY COPILOT | LinkedIn + Indeed + Computrabajo');
  console.log(' Playwright + Gemini + PDF + SQLite + Panel Web');
  console.log('==============================================================');
}

function parsePlatformSelection(rawArg: string | undefined): JobPlatform[] {
  if (!rawArg || rawArg === 'all') {
    return [...SUPPORTED_PLATFORMS];
  }
  const normalized = rawArg.trim().toLowerCase();
  if (isJobPlatform(normalized)) {
    return [normalized];
  }
  return ['linkedin'];
}

function parseFlagValue(args: string[], prefix: string): string | undefined {
  for (const arg of args) {
    if (arg === prefix) {
      return '';
    }
    if (arg.startsWith(`${prefix}=`)) {
      return arg.slice(prefix.length + 1);
    }
  }
  return undefined;
}

function printStatsAndHistory(db: DbService): void {
  const stats = db.getStats();
  const byPlat = db.getStatsByPlatform();
  console.log('\n--- Resumen Global en SQLite ---');
  console.log(`Total registradas   : ${stats.total}`);
  console.log(`Planeadas (preview) : ${stats.planeadas}`);
  console.log(`Listas para validar : ${stats.listasParaValidar}`);
  console.log(`Enviadas            : ${stats.enviadas}`);
  console.log(`Descartadas         : ${stats.descartadas}`);

  console.log('\n--- Por Plataforma ---');
  for (const plat of SUPPORTED_PLATFORMS) {
    const s = byPlat[plat];
    if (s) {
      console.log(
        `  ${plat.padEnd(13)} | Planeadas: ${s.planeadas} | Validar: ${s.listasParaValidar} | Enviadas: ${s.enviadas} | Descartadas: ${s.descartadas}`,
      );
    }
  }

  const recent = db.getRecentApplications(12);
  if (recent.length === 0) {
    console.log('\nAún no hay vacantes registradas.');
    return;
  }

  console.log('\n--- Últimas 12 vacantes procesadas ---');
  for (const item of recent) {
    console.log(
      `[${item.platform.toUpperCase()} | ${item.status.toUpperCase()} | ${item.score}/100] ${item.title} - ${item.company}`,
    );
    console.log(`  URL: ${item.url}`);
    if (item.reason) {
      console.log(`  Motivo: ${item.reason}`);
    }
  }
}

async function askPlatformMenu(prompt: TerminalPrompt, allowAll: boolean): Promise<JobPlatform[]> {
  console.log('\nElige plataforma:');
  console.log('  1. LinkedIn');
  console.log('  2. Indeed México');
  console.log('  3. Computrabajo México');
  if (allowAll) {
    console.log('  4. Todas las anteriores');
  }

  const choice = await prompt.ask(allowAll ? '\nPlataforma [1-4]: ' : '\nPlataforma [1-3]: ');
  switch (choice) {
    case '1':
      return ['linkedin'];
    case '2':
      return ['indeed'];
    case '3':
      return ['computrabajo'];
    case '4':
      return allowAll ? [...SUPPORTED_PLATFORMS] : ['linkedin'];
    default:
      console.log('Opción no reconocida; usando LinkedIn por defecto.');
      return ['linkedin'];
  }
}

async function ensureCvLoadedOrPrintError(cvPath: string): Promise<string | null> {
  const cvService = new CvService();
  try {
    const result = await cvService.loadCv(cvPath);
    console.log(
      `\n[CV] Cargado correctamente desde ${result.filePath} (${result.charCount} caracteres extraídos).`,
    );
    return result.text;
  } catch (error) {
    if (error instanceof CvNotFoundError) {
      console.error('\n==============================================================');
      console.error(' ERROR: FALTA TU ARCHIVO cv.pdf');
      console.error(` ${error.message}`);
      console.error(' Tip: también puedes subirlo desde el Panel Web (npm run ui).');
      console.error('==============================================================');
      return null;
    }
    throw error;
  }
}

async function runLoginFlow(
  prompt: TerminalPrompt,
  db: DbService,
  platform: JobPlatform,
): Promise<void> {
  const { profile, config } = getEffectiveProfileAndConfig(db);

  if (!fs.existsSync(profile.cvPath)) {
    console.log(
      `\n[Aviso] Aún no existe ${profile.cvPath}. Puedes colocarlo en la raíz o subirlo desde el Panel Web (npm run ui).`,
    );
  }

  const ai = new AiService(config.geminiApiKey, config.geminiModel, profile);
  const interaction = new TerminalInteractionBridge(prompt);
  const scraper = createScraper(platform, { profile, config, ai, db, interaction });
  await scraper.runLoginMode();
}

async function runPreviewFlow(
  prompt: TerminalPrompt,
  db: DbService,
  platforms: JobPlatform[],
): Promise<boolean> {
  const { profile, config } = getEffectiveProfileAndConfig(db);

  if (!config.geminiApiKey || config.geminiApiKey === 'tu_api_key_de_google_ai_studio') {
    console.error('\n[Configuración incompleta] GEMINI_API_KEY no está definida en .env.');
    return false;
  }

  const cvText = await ensureCvLoadedOrPrintError(profile.cvPath);
  if (!cvText) {
    return false;
  }

  const ai = new AiService(config.geminiApiKey, config.geminiModel, profile, cvText);
  const interaction = new TerminalInteractionBridge(prompt);

  for (const platform of platforms) {
    console.log(`\n=== Vista Previa (Sin postular) en ${platform.toUpperCase()} ===`);
    const scraper = createScraper(platform, { profile, config, ai, db, interaction });
    const stats = await scraper.previewJobs(config.maxApplicationsPerRun);
    console.log(
      `[${platform.toUpperCase()}] Inspeccionadas: ${stats.inspected} | Planeadas: ${stats.planned} | Descartadas: ${stats.discarded} | Errores: ${stats.errors}`,
    );
  }

  return true;
}

async function runBotFlow(
  prompt: TerminalPrompt,
  db: DbService,
  platforms: JobPlatform[],
): Promise<boolean> {
  const { profile, config } = getEffectiveProfileAndConfig(db);

  if (!config.geminiApiKey || config.geminiApiKey === 'tu_api_key_de_google_ai_studio') {
    console.error('\n[Configuración incompleta] GEMINI_API_KEY no está definida en .env.');
    return false;
  }

  const cvText = await ensureCvLoadedOrPrintError(profile.cvPath);
  if (!cvText) {
    return false;
  }

  const ai = new AiService(config.geminiApiKey, config.geminiModel, profile, cvText);
  const interaction = new TerminalInteractionBridge(prompt);

  console.log(`\nCandidato : ${profile.fullName}`);
  console.log(`Experiencia: ${profile.yearsOfExperience} año(s)`);
  console.log(`Ciudades  : ${config.searchLocations.join(' | ')}`);
  console.log(`CV PDF    : ${profile.cvPath} (${cvText.length} caracteres)`);
  console.log(
    `Salario   : ${profile.expectedSalaryText} (mostrando desde $${profile.minVisibleSalary.toLocaleString('es-MX')} MXN)`,
  );
  console.log(`Modelo IA : ${config.geminiModel}`);
  console.log(`Búsquedas : ${config.searchQueries.join(', ')}`);

  for (const platform of platforms) {
    console.log(`\n=== Ejecutando Bot Human-in-the-loop en ${platform.toUpperCase()} ===`);
    const scraper = createScraper(platform, { profile, config, ai, db, interaction });
    const runStats = await scraper.runApplyMode();

    console.log(`\n--- RESUMEN ${platform.toUpperCase()} ---`);
    console.log(`Vacantes inspeccionadas        : ${runStats.inspected}`);
    console.log(`Descartadas por filtro IA      : ${runStats.discarded}`);
    console.log(`Listas para validar (pausadas) : ${runStats.readyForValidation}`);
    console.log(`Marcadas como enviadas         : ${runStats.submittedByUser}`);
    console.log(`Errores / omitidas             : ${runStats.skippedOrErrors}`);
  }

  return true;
}

async function runWebDashboard(
  db: DbService,
  onSignalCleanup: (closer: () => Promise<void>) => void,
): Promise<void> {
  const started = await startWebServer({ db });
  onSignalCleanup(() => started.close());

  console.log('\n==============================================================');
  console.log(` PANEL WEB LOCAL ACTIVO: ${started.url}`);
  console.log(' Desde ahí puedes:');
  console.log('  - Subir tu archivo cv.pdf con un clic');
  console.log('  - Iniciar sesión en LinkedIn, Indeed y Computrabajo');
  console.log('  - Previsualizar las postulaciones planeadas antes de aplicar');
  console.log('  - Lanzar postulaciones Human-in-the-loop y confirmar envíos');
  console.log(' Presiona Ctrl+C para detener el servidor.');
  console.log('==============================================================');

  await new Promise<void>((resolve) => {
    started.server.once('close', resolve);
  });
}

async function main(): Promise<void> {
  const config = getRuntimeConfig();
  const prompt = new TerminalPrompt();
  const db = new DbService(config.dbPath);

  let activeWebCloser: (() => Promise<void>) | null = null;
  let cleanedUp = false;

  const cleanup = (): void => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    db.close();
    prompt.close();
  };

  let shuttingDown = false;
  const handleSignal = (): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log('\n[Interrupción] Cerrando aplicación de forma segura...');
    const closer = activeWebCloser;
    activeWebCloser = null;
    if (closer) {
      void closer()
        .catch(() => {})
        .finally(() => {
          cleanup();
          process.exit(0);
        });
      return;
    }
    cleanup();
    process.exit(0);
  };

  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

  try {
    const argv = process.argv.slice(2);
    printBanner();

    if (argv.includes('--ui')) {
      await runWebDashboard(db, (closer) => {
        activeWebCloser = closer;
      });
      return;
    }

    const loginArg = parseFlagValue(argv, '--login');
    if (loginArg !== undefined) {
      const target = parsePlatformSelection(loginArg || 'linkedin')[0] ?? 'linkedin';
      await runLoginFlow(prompt, db, target);
      return;
    }

    const previewArg = parseFlagValue(argv, '--preview');
    if (previewArg !== undefined) {
      const targets = parsePlatformSelection(previewArg || 'all');
      const ok = await runPreviewFlow(prompt, db, targets);
      if (!ok) {
        process.exitCode = 1;
      }
      return;
    }

    const botArg = parseFlagValue(argv, '--bot');
    if (botArg !== undefined) {
      const targets = parsePlatformSelection(botArg || 'linkedin');
      const ok = await runBotFlow(prompt, db, targets);
      if (!ok) {
        process.exitCode = 1;
      }
      return;
    }

    let exitRequested = false;
    while (!exitRequested) {
      console.log('\nSelecciona una opción:');
      console.log('  1. Abrir Panel Web Local (subir CV, sesiones y vista previa)');
      console.log('  2. Modo Login Manual (LinkedIn / Indeed / Computrabajo)');
      console.log('  3. Previsualizar vacantes con IA sin postular (Dry-Run)');
      console.log('  4. Ejecutar Bot de Postulación Human-in-the-loop');
      console.log('  5. Ver resumen e historial en SQLite');
      console.log('  6. Salir');

      const choice = await prompt.ask('\nOpción [1-6]: ');

      switch (choice) {
        case '1':
          await runWebDashboard(db, (closer) => {
            activeWebCloser = closer;
          });
          exitRequested = true;
          break;
        case '2': {
          const selected = await askPlatformMenu(prompt, false);
          await runLoginFlow(prompt, db, selected[0] ?? 'linkedin');
          break;
        }
        case '3': {
          const selected = await askPlatformMenu(prompt, true);
          await runPreviewFlow(prompt, db, selected);
          break;
        }
        case '4': {
          const selected = await askPlatformMenu(prompt, true);
          await runBotFlow(prompt, db, selected);
          break;
        }
        case '5':
          printStatsAndHistory(db);
          break;
        case '6':
          exitRequested = true;
          break;
        default:
          console.log('Opción no válida. Elige entre 1 y 6.');
      }
    }
  } finally {
    cleanup();
  }
}

main().catch((error) => {
  console.error('\n[Error fatal]', error instanceof Error ? error.message : error);
  process.exit(1);
});
