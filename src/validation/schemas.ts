import {
  CLEAR_APPLICATIONS_SCOPES,
  isApplicationStatus,
  isJobPlatform,
  JOB_PLATFORMS,
  type ApplicationStatus,
  type ClearApplicationsScope,
  type JobPlatform,
  type UserBotSettings,
} from '../types/contracts.js';

/**
 * Error HTTP explícito para respuestas controladas 4xx/5xx sin filtrar detalles internos.
 */
export class HttpError extends Error {
  readonly statusCode: number;
  readonly publicMessage: string;

  constructor(statusCode: number, publicMessage: string) {
    super(publicMessage);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.publicMessage = publicMessage;
  }
}

const PLATFORM_ALLOWED_DOMAINS: Record<JobPlatform, readonly string[]> = {
  linkedin: ['linkedin.com'],
  indeed: ['indeed.com'],
  computrabajo: ['computrabajo.com'],
};

export function assertPlainObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new HttpError(400, 'El cuerpo JSON debe ser un objeto válido.');
  }
  return raw as Record<string, unknown>;
}

/**
 * Permite únicamente URLs HTTP/HTTPS válidas (bloquea javascript:, data:, file:, etc.).
 */
export function sanitizeExternalUrl(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string') {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Verifica que una URL pertenezca estrictamente al dominio oficial HTTPS de la plataforma.
 */
export function assertSafePlatformUrl(platform: JobPlatform, rawUrl: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new Error(`URL vacía para la plataforma ${platform}.`);
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`URL malformada para la plataforma ${platform}.`);
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(`Protocolo no permitido (${parsed.protocol}) para ${platform}; se requiere https:.`);
  }

  const host = parsed.hostname.toLowerCase();
  const allowedDomains = PLATFORM_ALLOWED_DOMAINS[platform];
  const matches = allowedDomains.some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  );
  if (!matches) {
    throw new Error(`Dominio no autorizado "${host}" para la plataforma ${platform}.`);
  }

  return parsed.toString();
}

/**
 * Escapa celdas CSV y neutraliza CSV Formula Injection (=, +, -, @, \t, \r).
 */
export function escapeCsvCell(value: unknown): string {
  const flat = String(value ?? '').replace(/\r?\n/g, ' ');
  const neutralized = /^[ \t]*[=+\-@\t\r]/.test(flat) ? `'${flat}` : flat;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

function validateStringArrayField(
  raw: unknown,
  fieldName: string,
  options: { minItems: number; maxItems: number; maxItemLength: number },
): string[] {
  if (!Array.isArray(raw)) {
    throw new HttpError(400, `El campo "${fieldName}" debe ser una lista de textos.`);
  }
  if (raw.length > options.maxItems * 2) {
    throw new HttpError(400, `El campo "${fieldName}" excede el máximo permitido.`);
  }

  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new HttpError(400, `Todos los elementos de "${fieldName}" deben ser texto.`);
    }
    const trimmed = item.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (trimmed.length > options.maxItemLength) {
      throw new HttpError(
        400,
        `Cada elemento de "${fieldName}" debe tener máximo ${options.maxItemLength} caracteres.`,
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      cleaned.push(trimmed);
    }
  }

  if (cleaned.length < options.minItems) {
    throw new HttpError(
      400,
      `El campo "${fieldName}" requiere al menos ${options.minItems} elemento(s).`,
    );
  }
  if (cleaned.length > options.maxItems) {
    throw new HttpError(
      400,
      `El campo "${fieldName}" acepta máximo ${options.maxItems} elementos.`,
    );
  }

  return cleaned;
}

function validateIntegerInRange(
  raw: unknown,
  fieldName: string,
  min: number,
  max: number,
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new HttpError(400, `El campo "${fieldName}" debe ser un número válido.`);
  }
  const rounded = Math.round(raw);
  if (rounded < min || rounded > max) {
    throw new HttpError(400, `El campo "${fieldName}" debe estar entre ${min} y ${max}.`);
  }
  return rounded;
}

export function validateSettingsPayload(
  raw: unknown,
  currentEffective: { expectedSalary: number; minVisibleSalary: number },
): Partial<UserBotSettings> {
  const obj = assertPlainObject(raw);
  const next: Partial<UserBotSettings> = {};

  if (obj.candidateName !== undefined) {
    if (typeof obj.candidateName !== 'string') {
      throw new HttpError(400, 'candidateName debe ser texto.');
    }
    const trimmed = obj.candidateName.trim();
    if (trimmed.length > 120) {
      throw new HttpError(400, 'El nombre del candidato no puede superar 120 caracteres.');
    }
    if (trimmed.length > 0) {
      next.candidateName = trimmed;
    }
  }

  if (obj.searchQueries !== undefined) {
    next.searchQueries = validateStringArrayField(obj.searchQueries, 'searchQueries', {
      minItems: 1,
      maxItems: 30,
      maxItemLength: 100,
    });
  }

  if (obj.searchLocations !== undefined) {
    next.searchLocations = validateStringArrayField(obj.searchLocations, 'searchLocations', {
      minItems: 1,
      maxItems: 25,
      maxItemLength: 100,
    });
  }

  if (obj.allowRemote !== undefined) {
    if (typeof obj.allowRemote !== 'boolean') {
      throw new HttpError(400, 'allowRemote debe ser booleano.');
    }
    next.allowRemote = obj.allowRemote;
  }

  if (obj.excludedRoles !== undefined) {
    next.excludedRoles = validateStringArrayField(obj.excludedRoles, 'excludedRoles', {
      minItems: 0,
      maxItems: 30,
      maxItemLength: 180,
    });
  }

  if (obj.expectedSalary !== undefined) {
    next.expectedSalary = validateIntegerInRange(obj.expectedSalary, 'expectedSalary', 1000, 1000000);
  }

  if (obj.minVisibleSalary !== undefined) {
    next.minVisibleSalary = validateIntegerInRange(
      obj.minVisibleSalary,
      'minVisibleSalary',
      1000,
      1000000,
    );
  }

  if (obj.yearsOfExperience !== undefined) {
    next.yearsOfExperience = validateIntegerInRange(
      obj.yearsOfExperience,
      'yearsOfExperience',
      0,
      40,
    );
  }

  if (obj.customProfileNotes !== undefined) {
    if (typeof obj.customProfileNotes !== 'string') {
      throw new HttpError(400, 'customProfileNotes debe ser texto.');
    }
    const trimmed = obj.customProfileNotes.trim();
    if (trimmed.length > 2500) {
      throw new HttpError(400, 'Las notas de perfil no pueden exceder 2500 caracteres.');
    }
    next.customProfileNotes = trimmed;
  }

  const effectiveExpected = next.expectedSalary ?? currentEffective.expectedSalary;
  const effectiveMin = next.minVisibleSalary ?? currentEffective.minVisibleSalary;
  if (effectiveMin > effectiveExpected) {
    throw new HttpError(
      400,
      `El sueldo mínimo visible (${effectiveMin}) no puede ser mayor que el sueldo esperado (${effectiveExpected}).`,
    );
  }

  return next;
}

/**
 * Sanitiza configuraciones leídas de SQLite sin lanzar excepciones ante datos legados.
 */
export function validateStoredUserSettings(raw: unknown): UserBotSettings {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const safe: UserBotSettings = {};

  if (typeof obj.candidateName === 'string' && obj.candidateName.trim().length > 0) {
    safe.candidateName = obj.candidateName.trim().slice(0, 120);
  }
  if (Array.isArray(obj.searchQueries)) {
    const items = obj.searchQueries
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim().slice(0, 100))
      .filter((item) => item.length > 0)
      .slice(0, 30);
    if (items.length > 0) {
      safe.searchQueries = items;
    }
  }
  if (Array.isArray(obj.searchLocations)) {
    const items = obj.searchLocations
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim().slice(0, 100))
      .filter((item) => item.length > 0)
      .slice(0, 25);
    if (items.length > 0) {
      safe.searchLocations = items;
    }
  }
  if (typeof obj.allowRemote === 'boolean') {
    safe.allowRemote = obj.allowRemote;
  }
  if (Array.isArray(obj.excludedRoles)) {
    safe.excludedRoles = obj.excludedRoles
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim().slice(0, 180))
      .filter((item) => item.length > 0)
      .slice(0, 30);
  }
  if (typeof obj.expectedSalary === 'number' && Number.isFinite(obj.expectedSalary)) {
    const val = Math.round(obj.expectedSalary);
    if (val >= 1000 && val <= 1000000) {
      safe.expectedSalary = val;
    }
  }
  if (typeof obj.minVisibleSalary === 'number' && Number.isFinite(obj.minVisibleSalary)) {
    const val = Math.round(obj.minVisibleSalary);
    if (val >= 1000 && val <= 1000000) {
      safe.minVisibleSalary = val;
    }
  }
  if (typeof obj.yearsOfExperience === 'number' && Number.isFinite(obj.yearsOfExperience)) {
    const val = Math.round(obj.yearsOfExperience);
    if (val >= 0 && val <= 40) {
      safe.yearsOfExperience = val;
    }
  }
  if (typeof obj.customProfileNotes === 'string') {
    safe.customProfileNotes = obj.customProfileNotes.trim().slice(0, 2500);
  }

  return safe;
}

export function validateLoginPayload(raw: unknown): { platform: JobPlatform } {
  const obj = assertPlainObject(raw);
  if (!isJobPlatform(obj.platform)) {
    throw new HttpError(400, 'Plataforma inválida. Usa linkedin, indeed o computrabajo.');
  }
  return { platform: obj.platform };
}

export function validatePreviewPayload(
  raw: unknown,
  defaults: { searchLocations: string[]; maxApplicationsPerRun: number },
): { platforms: JobPlatform[]; locations: string[]; maxPerPlatform: number } {
  const obj = assertPlainObject(raw);

  let platforms: JobPlatform[] = [...JOB_PLATFORMS];
  if (obj.platforms !== undefined) {
    if (!Array.isArray(obj.platforms)) {
      throw new HttpError(400, 'platforms debe ser una lista de plataformas.');
    }
    const valid = Array.from(
      new Set(
        obj.platforms.map((item) => {
          if (!isJobPlatform(item)) {
            throw new HttpError(400, 'Plataforma inválida en preview.');
          }
          return item;
        }),
      ),
    );
    if (valid.length > 0) {
      platforms = valid;
    }
  }

  let locations = defaults.searchLocations;
  if (obj.locations !== undefined) {
    if (!Array.isArray(obj.locations)) {
      throw new HttpError(400, 'locations debe ser una lista de ubicaciones.');
    }
    const validLocs = validateStringArrayField(obj.locations, 'locations', {
      minItems: 0,
      maxItems: 25,
      maxItemLength: 100,
    });
    if (validLocs.length > 0) {
      locations = validLocs;
    }
  }

  let maxPerPlatform = Math.min(5, defaults.maxApplicationsPerRun);
  if (obj.maxPerPlatform !== undefined) {
    maxPerPlatform = validateIntegerInRange(obj.maxPerPlatform, 'maxPerPlatform', 1, 25);
  }

  return { platforms, locations, maxPerPlatform };
}

export function validateApplyPlannedPayload(raw: unknown): { platform?: JobPlatform } {
  const obj = assertPlainObject(raw);
  if (obj.platform === undefined || obj.platform === '' || obj.platform === 'all') {
    return {};
  }
  if (!isJobPlatform(obj.platform)) {
    throw new HttpError(400, 'Plataforma inválida. Usa linkedin, indeed, computrabajo o all.');
  }
  return { platform: obj.platform };
}

export function validatePatchApplicationPayload(raw: unknown): {
  status?: ApplicationStatus;
  reason?: string;
  notes?: string;
} {
  const obj = assertPlainObject(raw);
  const result: { status?: ApplicationStatus; reason?: string; notes?: string } = {};

  if (obj.status !== undefined) {
    if (!isApplicationStatus(obj.status)) {
      throw new HttpError(400, 'Estado inválido.');
    }
    result.status = obj.status;
  }

  if (obj.reason !== undefined) {
    if (typeof obj.reason !== 'string') {
      throw new HttpError(400, 'El motivo debe ser texto.');
    }
    const trimmed = obj.reason.trim();
    if (trimmed.length > 500) {
      throw new HttpError(400, 'El motivo no puede exceder 500 caracteres.');
    }
    result.reason = trimmed;
  }

  if (obj.notes !== undefined) {
    if (typeof obj.notes !== 'string') {
      throw new HttpError(400, 'Las notas deben ser texto.');
    }
    const trimmed = obj.notes.trim();
    if (trimmed.length > 1500) {
      throw new HttpError(400, 'Las notas no pueden exceder 1500 caracteres.');
    }
    result.notes = trimmed;
  }

  if (result.status === undefined && result.notes === undefined) {
    throw new HttpError(400, 'Debes enviar status o notes para actualizar.');
  }

  return result;
}

export function validatePromptResponsePayload(raw: unknown): { response: string } {
  const obj = assertPlainObject(raw);
  if (obj.response !== undefined && typeof obj.response !== 'string') {
    throw new HttpError(400, 'La respuesta debe ser texto.');
  }
  const response = typeof obj.response === 'string' ? obj.response.slice(0, 500) : '';
  return { response };
}

export function validatePaginationParams(searchParams: URLSearchParams): {
  platform?: JobPlatform;
  status?: ApplicationStatus;
  limit: number;
  offset: number;
} {
  const rawPlatform = searchParams.get('platform');
  let platform: JobPlatform | undefined;
  if (rawPlatform && rawPlatform !== 'all') {
    if (!isJobPlatform(rawPlatform)) {
      throw new HttpError(400, 'Parámetro platform inválido.');
    }
    platform = rawPlatform;
  }

  const rawStatus = searchParams.get('status');
  let status: ApplicationStatus | undefined;
  if (rawStatus && rawStatus !== 'all') {
    if (!isApplicationStatus(rawStatus)) {
      throw new HttpError(400, 'Parámetro status inválido.');
    }
    status = rawStatus;
  }

  const rawLimit = searchParams.get('limit');
  let limit = 100;
  if (rawLimit !== null && rawLimit.trim() !== '') {
    const parsed = Number.parseInt(rawLimit, 10);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 250) {
      throw new HttpError(400, 'Parámetro limit inválido (1..250).');
    }
    limit = parsed;
  }

  const rawOffset = searchParams.get('offset');
  let offset = 0;
  if (rawOffset !== null && rawOffset.trim() !== '') {
    const parsed = Number.parseInt(rawOffset, 10);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100000) {
      throw new HttpError(400, 'Parámetro offset inválido (>= 0).');
    }
    offset = parsed;
  }

  return { platform, status, limit, offset };
}

export function validateClearApplicationsPayload(raw: unknown): {
  scope: ClearApplicationsScope;
  platform?: JobPlatform;
  status?: ApplicationStatus;
} {
  const obj = assertPlainObject(raw);

  if (
    typeof obj.scope !== 'string' ||
    !(CLEAR_APPLICATIONS_SCOPES as readonly string[]).includes(obj.scope)
  ) {
    throw new HttpError(
      400,
      'El campo "scope" debe ser evaluated_only, filtered o all.',
    );
  }
  const scope = obj.scope as ClearApplicationsScope;

  let platform: JobPlatform | undefined;
  if (obj.platform !== undefined && obj.platform !== '' && obj.platform !== 'all') {
    if (!isJobPlatform(obj.platform)) {
      throw new HttpError(400, 'Plataforma inválida al limpiar vacantes.');
    }
    platform = obj.platform;
  }

  let status: ApplicationStatus | undefined;
  if (obj.status !== undefined && obj.status !== '' && obj.status !== 'all') {
    if (!isApplicationStatus(obj.status)) {
      throw new HttpError(400, 'Estado inválido al limpiar vacantes.');
    }
    status = obj.status;
  }

  return { scope, platform, status };
}

export function validateGeminiJobEvaluation(
  raw: unknown,
  fallbackTitle: string,
): { aplica: boolean; razon: string; puntajeAjuste: number; rolDetectado: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('La respuesta JSON de Gemini no es un objeto válido.');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.aplica !== 'boolean') {
    throw new Error('Gemini no devolvió el campo booleano "aplica".');
  }

  const razon =
    typeof obj.razon === 'string' && obj.razon.trim().length > 0
      ? obj.razon.trim().slice(0, 350)
      : 'Sin razón especificada';

  const rawScore = typeof obj.puntajeAjuste === 'number' ? obj.puntajeAjuste : 0;
  const puntajeAjuste = Number.isFinite(rawScore)
    ? Math.max(0, Math.min(100, Math.round(rawScore)))
    : 0;

  const rolDetectado =
    typeof obj.rolDetectado === 'string' && obj.rolDetectado.trim().length > 0
      ? obj.rolDetectado.trim().slice(0, 120)
      : fallbackTitle;

  return {
    aplica: obj.aplica,
    razon,
    puntajeAjuste,
    rolDetectado,
  };
}

export function validateGeminiFormAnswer(raw: unknown, fieldLabel: string): string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`La respuesta JSON de Gemini para "${fieldLabel}" no es un objeto válido.`);
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.answer !== 'string' || obj.answer.trim().length === 0) {
    throw new Error(`Gemini no devolvió "answer" para el campo "${fieldLabel}".`);
  }
  return obj.answer.trim().slice(0, 2000);
}
