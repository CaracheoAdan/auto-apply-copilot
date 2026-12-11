import path from 'node:path';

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
  targetRoles: string[];
  excludedRoles: string[];
  networkKnowledgeScope: string;
  education: string;
  experienceSummary: string;
  keySkills: string[];
  expectedSalary: number;
  minVisibleSalary: number;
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

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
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
 * Devuelve el perfil configurado de Adán Javier Campos Caracheo combinando
 * sus datos reales con las variables de entorno para CV, salario y contacto.
 */
export function getCandidateProfile(): CandidateProfile {
  const cvPath = path.resolve(process.env.CV_PATH?.trim() || './cv.pdf');
  const expectedSalary = parsePositiveInt(
    process.env.EXPECTED_SALARY ?? process.env.SALARY_EXPECTATION_MXN,
    18000,
  );
  const minVisibleSalary = parsePositiveInt(process.env.MIN_VISIBLE_SALARY, 15000);
  const expectedSalaryText =
    process.env.EXPECTED_SALARY_TEXT?.trim() ||
    process.env.SALARY_EXPECTATION_TEXT?.trim() ||
    `${expectedSalary.toLocaleString('es-MX')} MXN mensuales brutos (negociable según prestaciones)`;

  return {
    fullName: 'Adán Javier Campos Caracheo',
    firstName: 'Adán Javier',
    lastName: 'Campos Caracheo',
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
    education: 'Ingeniería en Sistemas Computacionales (TecNM Celaya)',
    experienceSummary:
      'Information Technology Engineer en Totebin Empaques y prácticas profesionales en TI en Gentherm, administrando infraestructura TI, servidores, soporte técnico Nivel 2, mantenimiento preventivo/correctivo, bases de datos (PostgreSQL, SQL Server) y ERP Odoo.',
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
    geminiModel: process.env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash',
    cvPath: path.resolve(process.env.CV_PATH?.trim() || './cv.pdf'),
    searchQueries: parseCommaList(
      process.env.SEARCH_QUERIES ?? process.env.SEARCH_KEYWORDS,
      defaultQueries,
    ),
    searchLocations: parseLocationList(
      process.env.SEARCH_LOCATIONS ?? process.env.SEARCH_LOCATION,
      defaultLocations,
    ),
    maxApplicationsPerRun: parsePositiveInt(process.env.MAX_APPLICATIONS_PER_RUN, 10),
    userDataDir: path.resolve(process.env.USER_DATA_DIR?.trim() || './user-data'),
    dbPath: path.resolve(process.env.DB_PATH?.trim() || './data/applications.db'),
    headless: parseBoolean(process.env.HEADLESS, false),
  };
}

/**
 * Construye un bloque estructurado con el perfil, restricciones estrictas y el texto real de cv.pdf.
 */
export function buildProfileContextForAI(profile: CandidateProfile, cvText?: string): string {
  const sections = [
    `CANDIDATO: ${profile.fullName}`,
    `UBICACIÓN BASE: ${profile.baseLocation}`,
    `CIUDADES PERMITIDAS POR EL MOMENTO: Celaya (Guanajuato), León (Guanajuato) y Querétaro (o modalidad 100% remota).`,
    `DISPONIBILIDAD DE TRASLADO/REUBICACIÓN: Sí, disponibilidad para reubicación o traslado a ${profile.relocationLocations.join(', ')}.`,
    `FORMACIÓN: ${profile.education}`,
    `RESUMEN DE EXPERIENCIA: ${profile.experienceSummary}`,
    `ALCANCE EN REDES: ${profile.networkKnowledgeScope}`,
    `HABILIDADES CLAVE: ${profile.keySkills.join(', ')}`,
    `ROLES OBJETIVO (ALTA PRIORIDAD): ${profile.targetRoles.join(' | ')}`,
    `ROLES A DESCARTAR ESTRICTAMENTE: ${profile.excludedRoles.join(' | ')}`,
    `DATOS ESTÁNDAR: Pretensión salarial esperada para formularios: ${profile.expectedSalaryText} (${profile.expectedSalary} MXN mensuales). Rango mínimo para mostrar vacantes: desde ${profile.minVisibleSalary} MXN (si está entre ${profile.minVisibleSalary} y ${profile.expectedSalary} MXN, incluirla avisando el rango; si es menor a ${profile.minVisibleSalary} MXN, descartarla). Disponibilidad inmediata (${profile.immediateAvailability ? 'Sí' : 'No'}); licencia de conducir vigente (${profile.validDriversLicense ? 'Sí' : 'No'}); inglés ${profile.englishLevel}; autorizado para trabajar en México (${profile.workAuthorizationMexico ? 'Sí' : 'No'}).`,
  ];

  if (cvText && cvText.trim().length > 0) {
    sections.push('');
    sections.push('=== TEXTO REAL EXTRAÍDO DEL CV (cv.pdf) ===');
    sections.push(cvText.slice(0, 12000));
  }

  return sections.join('\n');
}
