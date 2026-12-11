import path from 'node:path';
import type { DbService } from '../services/db.service.js';

/**
 * Perfil profesional, ruta del CV y reglas estrictas de filtrado del candidato.
 */
export interface CandidateProfile {
  fullName: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  cvPath: string;
  baseLocation: string;
  city: string;
  state: string;
  country: string;
  relocationLocations: string[];
  allowRemote: boolean;
  targetRoles: string[];
  excludedRoles: string[];
  networkKnowledgeScope: string;
  customProfileNotes: string;
  education: string;
  experienceSummary: string;
  keySkills: string[];
  expectedSalary: number;
  minVisibleSalary: number;
  yearsOfExperience: number;
  expectedSalaryText: string;
  immediateAvailability: boolean;
  validDriversLicense: boolean;
  englishLevel: string;
  workAuthorizationMexico: boolean;
  requiresVisaSponsorship: boolean;
}

/**
 * Configuración operativa leída desde variables de entorno (.env).
 */
export interface BotRuntimeConfig {
  geminiApiKey: string;
  geminiModel: string;
  cvPath: string;
  searchQueries: string[];
  searchLocations: string[];
  maxApplicationsPerRun: number;
  userDataDir: string;
  dbPath: string;
  headless: boolean;
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  options?: { min?: number; max?: number; envName?: string },
): number {
  if (!raw || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  const min = options?.min ?? 1;
  const max = options?.max ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    if (options?.envName) {
      console.warn(
        `[Config] Variable ${options.envName}="${raw}" fuera de rango (${min}..${max}); usando ${fallback}.`,
      );
    }
    return fallback;
  }
  return parsed;
}

function parseNonNegativeInt(
  raw: string | undefined,
  fallback: number,
  options?: { max?: number; envName?: string },
): number {
  if (!raw || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  const max = options?.max ?? 40;
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > max) {
    if (options?.envName) {
      console.warn(
        `[Config] Variable ${options.envName}="${raw}" fuera de rango (0..${max}); usando ${fallback}.`,
      );
    }
    return fallback;
  }
  return parsed;
}

/**
 * Valida y retorna el puerto HTTP del panel web (0..65535).
 */
export function getServerPort(): number {
  return parseNonNegativeInt(process.env.PORT, 3000, { max: 65535, envName: 'PORT' });
}

function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (!raw) {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false;
  }
  return fallback;
}

function parseCommaList(raw: string | undefined, fallback: string[]): string[] {
  if (!raw || raw.trim().length === 0) {
    return fallback;
  }
  const items = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return items.length > 0 ? items : fallback;
}

function parseLocationList(raw: string | undefined, fallback: string[]): string[] {
  if (!raw || raw.trim().length === 0) {
    return fallback;
  }
  const items = raw
    .split(';')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return items.length > 0 ? items : fallback;
}

/**
 * Devuelve el perfil base configurado combinando valores genéricos por defecto
 * con las variables de entorno para identidad, CV, salario y contacto.
 */
export function getCandidateProfile(): CandidateProfile {
  const cvPath = path.resolve(process.env.CV_PATH?.trim() || './cv.pdf');
  const fullName = process.env.CANDIDATE_NAME?.trim() || 'Candidato';
  const nameParts = fullName.split(/\s+/).filter(Boolean);
  const firstName =
    nameParts.length > 1 ? nameParts.slice(0, nameParts.length - 1).join(' ') : fullName;
  const lastName = nameParts.length > 1 ? (nameParts[nameParts.length - 1] ?? '') : '';

  const expectedSalary = parsePositiveInt(
    process.env.EXPECTED_SALARY ?? process.env.SALARY_EXPECTATION_MXN,
    18000,
    { min: 1000, max: 1000000, envName: 'EXPECTED_SALARY' },
  );
  const rawMinSalary = parsePositiveInt(process.env.MIN_VISIBLE_SALARY, 15000, {
    min: 1000,
    max: 1000000,
    envName: 'MIN_VISIBLE_SALARY',
  });
  const minVisibleSalary = Math.min(rawMinSalary, expectedSalary);
  const yearsOfExperience = parseNonNegativeInt(process.env.YEARS_OF_EXPERIENCE, 2, {
    max: 40,
    envName: 'YEARS_OF_EXPERIENCE',
  });
  const expectedSalaryText =
    process.env.EXPECTED_SALARY_TEXT?.trim() ||
    process.env.SALARY_EXPECTATION_TEXT?.trim() ||
    `${expectedSalary.toLocaleString('es-MX')} MXN mensuales brutos (negociable según prestaciones)`;

  return {
    fullName,
    firstName,
    lastName,
    email: process.env.CANDIDATE_EMAIL?.trim() || '',
    phone: process.env.CANDIDATE_PHONE?.trim() || '',
    cvPath,
    baseLocation: 'Celaya, Guanajuato, México',
    city: 'Celaya',
    state: 'Guanajuato',
    country: 'México',
    relocationLocations: [
      'Celaya, Guanajuato',
      'León, Guanajuato',
      'Querétaro, Querétaro',
    ],
    allowRemote: true,
    targetRoles: [
      'Soporte Técnico Nivel 2',
      'Infraestructura TI',
      'Administrador de Servidores',
      'Administrador de Base de Datos (PostgreSQL / SQL Server)',
      'Help Desk Avanzado',
      'Coordinador de TI / Ingeniero de TI',
    ],
    excludedRoles: [
      'Desarrollo de software 100% / programación pura (Frontend, Backend, Fullstack, Software Engineer)',
      'Administrador de Redes especializado / Network Engineer Senior (CCNP, BGP, MPLS, arquitectura avanzada de redes)',
      'Ventas / Ejecutivo comercial',
      'Soporte call center genérico Nivel 1 básico / Telemarketing',
    ],
    networkKnowledgeScope:
      'Conocimientos de redes básicos/operativos (TCP/IP, VLANs básicas, cableado, diagnóstico de conectividad), no de arquitectura avanzada de redes.',
    customProfileNotes: '',
    education:
      process.env.CANDIDATE_EDUCATION?.trim() || 'Formación profesional (según cv.pdf)',
    experienceSummary:
      process.env.CANDIDATE_EXPERIENCE_SUMMARY?.trim() ||
      'Resumen profesional basado en el texto extraído de cv.pdf.',
    keySkills: [
      'Soporte Técnico Nivel 2 / Help Desk Avanzado',
      'Infraestructura TI',
      'Administración de Servidores',
      'Mantenimiento Preventivo y Correctivo de Hardware/Software',
      'Bases de Datos: PostgreSQL y SQL Server',
      'ERP Odoo',
      'Redes operativas básicas (TCP/IP, VLANs básicas, cableado, diagnóstico)',
      'Coordinación de TI',
    ],
    expectedSalary,
    minVisibleSalary,
    yearsOfExperience,
    expectedSalaryText,
    immediateAvailability: true,
    validDriversLicense: true,
    englishLevel: 'B1 (Intermedio)',
    workAuthorizationMexico: true,
    requiresVisaSponsorship: false,
  };
}

/**
 * Carga la configuración operativa del bot desde `.env`.
 */
export function getRuntimeConfig(): BotRuntimeConfig {
  const defaultQueries = [
    'Soporte Tecnico Nivel 2',
    'Infraestructura TI',
    'Administrador de Servidores',
    'Coordinador TI',
  ];
  const defaultLocations = [
    'Celaya, Guanajuato',
    'León, Guanajuato',
    'Querétaro, México',
  ];

  return {
    geminiApiKey: process.env.GEMINI_API_KEY?.trim() ?? '',
    geminiModel: process.env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite',
    cvPath: path.resolve(process.env.CV_PATH?.trim() || './cv.pdf'),
    searchQueries: parseCommaList(
      process.env.SEARCH_QUERIES ?? process.env.SEARCH_KEYWORDS,
      defaultQueries,
    ),
    searchLocations: parseLocationList(
      process.env.SEARCH_LOCATIONS ?? process.env.SEARCH_LOCATION,
      defaultLocations,
    ),
    maxApplicationsPerRun: parsePositiveInt(process.env.MAX_APPLICATIONS_PER_RUN, 10, {
      min: 1,
      max: 100,
      envName: 'MAX_APPLICATIONS_PER_RUN',
    }),
    userDataDir: path.resolve(process.env.USER_DATA_DIR?.trim() || './user-data'),
    dbPath: path.resolve(process.env.DB_PATH?.trim() || './data/applications.db'),
    headless: parseBoolean(process.env.HEADLESS, false),
  };
}

/**
 * Combina la configuración base (.env + perfil) con las preferencias personalizadas
 * guardadas en SQLite desde el Panel Web (puestos, ciudades/estados, exclusiones, salario).
 */
export function getEffectiveProfileAndConfig(db?: DbService): {
  profile: CandidateProfile;
  config: BotRuntimeConfig;
  hasCustomSettings: boolean;
} {
  const profile = getCandidateProfile();
  const config = getRuntimeConfig();

  if (!db) {
    return { profile, config, hasCustomSettings: false };
  }

  const saved = db.getUserSettings();
  const hasCustomSettings = Object.keys(saved).length > 0;

  if (saved.candidateName && saved.candidateName.trim().length > 0) {
    const trimmed = saved.candidateName.trim();
    const parts = trimmed.split(/\s+/);
    profile.fullName = trimmed;
    profile.firstName = parts.slice(0, Math.max(1, parts.length - 1)).join(' ');
    profile.lastName = parts.length > 1 ? parts[parts.length - 1] ?? '' : '';
  }

  if (Array.isArray(saved.searchQueries) && saved.searchQueries.length > 0) {
    const cleanQueries = saved.searchQueries.map((q) => q.trim()).filter((q) => q.length > 0);
    if (cleanQueries.length > 0) {
      config.searchQueries = cleanQueries;
      profile.targetRoles = cleanQueries;
    }
  }

  if (Array.isArray(saved.searchLocations) && saved.searchLocations.length > 0) {
    const cleanLocs = saved.searchLocations.map((l) => l.trim()).filter((l) => l.length > 0);
    if (cleanLocs.length > 0) {
      config.searchLocations = cleanLocs;
      profile.relocationLocations = cleanLocs;
      profile.baseLocation = cleanLocs[0] ?? profile.baseLocation;
    }
  }

  if (typeof saved.allowRemote === 'boolean') {
    profile.allowRemote = saved.allowRemote;
  }

  if (Array.isArray(saved.excludedRoles)) {
    profile.excludedRoles = saved.excludedRoles.map((r) => r.trim()).filter((r) => r.length > 0);
  }

  if (typeof saved.expectedSalary === 'number' && saved.expectedSalary > 0) {
    profile.expectedSalary = Math.round(saved.expectedSalary);
    profile.expectedSalaryText = `${profile.expectedSalary.toLocaleString('es-MX')} MXN mensuales brutos (negociable según prestaciones)`;
  }

  if (typeof saved.minVisibleSalary === 'number' && saved.minVisibleSalary > 0) {
    profile.minVisibleSalary = Math.round(saved.minVisibleSalary);
  }

  if (
    typeof saved.yearsOfExperience === 'number' &&
    Number.isFinite(saved.yearsOfExperience) &&
    saved.yearsOfExperience >= 0
  ) {
    profile.yearsOfExperience = Math.min(40, Math.round(saved.yearsOfExperience));
  }

  if (typeof saved.customProfileNotes === 'string' && saved.customProfileNotes.trim().length > 0) {
    profile.customProfileNotes = saved.customProfileNotes.trim();
    profile.experienceSummary = profile.customProfileNotes;
    profile.networkKnowledgeScope = '';
  } else if (Array.isArray(saved.excludedRoles)) {
    // Si el usuario editó manualmente exclusiones (por ejemplo para otra carrera), limpiar notas rígidas de redes IT
    profile.networkKnowledgeScope = '';
  }

  profile.minVisibleSalary = Math.min(profile.minVisibleSalary, profile.expectedSalary);

  return { profile, config, hasCustomSettings };
}

/**
 * Construye un bloque estructurado con el perfil, restricciones dinámicas y el texto real de cv.pdf.
 */
export function buildProfileContextForAI(profile: CandidateProfile, cvText?: string): string {
  const allowedPlaces = profile.relocationLocations.join(', ');
  const remoteNote = profile.allowRemote ? ' (o modalidad 100% remota)' : '';
  const excludedText =
    profile.excludedRoles.length > 0
      ? profile.excludedRoles.join(' | ')
      : 'Ninguna exclusión rígida adicional fuera del ajuste con el CV y los puestos buscados.';

  const sections = [
    `CANDIDATO: ${profile.fullName}`,
    `UBICACIÓN BASE: ${profile.baseLocation}`,
    `ESTADOS / CIUDADES PERMITIDAS: ${allowedPlaces}${remoteNote}.`,
    `FORMACIÓN: ${profile.education}`,
    `AÑOS DE EXPERIENCIA REAL DEL CANDIDATO: ${profile.yearsOfExperience} año(s)`,
    `RESUMEN / OBJETIVO DEL CANDIDATO: ${profile.experienceSummary}`,
    ...(profile.networkKnowledgeScope ? [`ALCANCE EN REDES: ${profile.networkKnowledgeScope}`] : []),
    ...(profile.customProfileNotes ? [`NOTAS DE CARRERA / PERFIL: ${profile.customProfileNotes}`] : []),
    `ROLES / PUESTOS OBJETIVO: ${profile.targetRoles.join(' | ')}`,
    `ROLES A DESCARTAR ESTRICTAMENTE: ${excludedText}`,
    `DATOS ESTÁNDAR: Pretensión salarial esperada para formularios: ${profile.expectedSalaryText} (${profile.expectedSalary} MXN mensuales). Rango mínimo para mostrar vacantes: desde ${profile.minVisibleSalary} MXN (si está entre ${profile.minVisibleSalary} y ${profile.expectedSalary} MXN, incluirla avisando el rango; si es menor a ${profile.minVisibleSalary} MXN, descartarla). Disponibilidad inmediata (${profile.immediateAvailability ? 'Sí' : 'No'}); licencia de conducir vigente (${profile.validDriversLicense ? 'Sí' : 'No'}); inglés ${profile.englishLevel}; autorizado para trabajar en México (${profile.workAuthorizationMexico ? 'Sí' : 'No'}).`,
  ];

  if (cvText && cvText.trim().length > 0) {
    sections.push('');
    sections.push('=== TEXTO REAL EXTRAÍDO DEL CV (cv.pdf) ===');
    sections.push(cvText.slice(0, 12000));
  }

  return sections.join('\n');
}
