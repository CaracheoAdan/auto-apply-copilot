import { GoogleGenAI, Type, type Schema } from '@google/genai';
import { buildProfileContextForAI, type CandidateProfile } from '../config/profile.js';
import {
  validateGeminiFormAnswer,
  validateGeminiJobEvaluation,
} from '../validation/schemas.js';

export interface JobDetails {
  title: string;
  company: string;
  location: string;
  description: string;
  url: string;
}

export interface JobEvaluationResult {
  aplica: boolean;
  razon: string;
  puntajeAjuste: number;
  rolDetectado: string;
}

export type FormFieldType = 'text' | 'number' | 'textarea' | 'select' | 'radio';

export interface FormQuestionContext {
  label: string;
  fieldType: FormFieldType;
  options?: string[];
  required?: boolean;
  jobTitle: string;
  company: string;
}

export interface FormAnswerResult {
  answer: string;
  source: 'local' | 'ai';
}

const JOB_EVALUATION_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    aplica: {
      type: Type.BOOLEAN,
      description:
        'true solo si la vacante encaja con Soporte N2 / Infraestructura TI / Servidores / BD (PostgreSQL/SQL Server) / Help Desk Avanzado / Coordinador TI, conforme al CV real, sin ser desarrollo puro, redes senior ni call center/ventas.',
    },
    razon: {
      type: Type.STRING,
      description: 'Explicación breve y concreta en español (máximo 220 caracteres).',
    },
    puntajeAjuste: {
      type: Type.INTEGER,
      description: 'Puntaje de compatibilidad de 0 a 100 respecto al CV y reglas.',
    },
    rolDetectado: {
      type: Type.STRING,
      description: 'Clasificación corta del rol detectado en la vacante.',
    },
  },
  required: ['aplica', 'razon', 'puntajeAjuste', 'rolDetectado'],
};

const FORM_ANSWER_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    answer: {
      type: Type.STRING,
      description:
        'Respuesta corta, honesta y directa basada únicamente en el CV y perfil. Para select o radio, debe coincidir exactamente con una opción disponible.',
    },
  },
  required: ['answer'],
};

/**
 * Servicio de inteligencia artificial con @google/genai (Gemini AI)
 * que combina las reglas de perfil con el texto real extraído de ./cv.pdf,
 * con timeouts acotados, reintentos con jitter y validación estricta de JSON.
 */
export class AiService {
  private readonly ai: GoogleGenAI | null;
  private readonly model: string;
  private readonly profile: CandidateProfile;
  private readonly profileContext: string;
  private readonly timeoutMs: number;
  private readonly isCancelledFn: () => boolean;

  constructor(
    apiKey: string,
    model: string,
    profile: CandidateProfile,
    cvText = '',
    options?: { timeoutMs?: number; isCancelled?: () => boolean },
  ) {
    const hasValidKey = Boolean(apiKey && apiKey !== 'tu_api_key_de_google_ai_studio');
    this.ai = hasValidKey ? new GoogleGenAI({ apiKey }) : null;
    this.model = model;
    this.profile = profile;
    this.profileContext = buildProfileContextForAI(profile, cvText);
    this.timeoutMs = options?.timeoutMs ?? 35_000;
    this.isCancelledFn = options?.isCancelled ?? (() => false);
  }

  private getClient(): GoogleGenAI {
    if (!this.ai) {
      throw new Error(
        'GEMINI_API_KEY no está configurada. Crea tu archivo .env basado en .env.example antes de ejecutar el bot.',
      );
    }
    return this.ai;
  }

  private isNonRetryableError(error: unknown): boolean {
    const msg = error instanceof Error ? error.message : String(error);
    return /"code"\s*:\s*40[0134]\b|\b(400|401|403|404)\b|NOT_FOUND|INVALID_ARGUMENT|PERMISSION_DENIED/.test(
      msg,
    );
  }

  private async withTimeout<T>(promise: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Tiempo de espera agotado (${this.timeoutMs}ms) llamando a Gemini.`));
          }, this.timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private async withRetry<T>(fn: () => Promise<T>, maxRetries = 3): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      if (this.isCancelledFn()) {
        throw new Error('Tarea detenida por el usuario.');
      }
      try {
        return await this.withTimeout(fn());
      } catch (error) {
        lastError = error;
        if (this.isCancelledFn()) {
          throw new Error('Tarea detenida por el usuario.');
        }
        if (this.isNonRetryableError(error)) {
          throw error instanceof Error ? error : new Error(String(error));
        }
        if (attempt < maxRetries) {
          const jitter = Math.floor(Math.random() * 400);
          const waitMs = 1500 * attempt + jitter;
          await new Promise<void>((resolve) => {
            setTimeout(resolve, waitMs);
          });
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /**
   * Evalúa con Gemini (JSON estructurado) si la vacante encaja con el CV real y las reglas configuradas.
   * Nunca descarta una vacante únicamente por no tener descripción extraída.
   */
  async evaluateJob(job: JobDetails): Promise<JobEvaluationResult> {
    const cleanDesc = (job.description || '').trim();
    const missingDescription =
      cleanDesc.length < 60 || cleanDesc.includes('Sin descripción extraída');

    const allowedLocationsText =
      this.profile.relocationLocations.length > 0
        ? this.profile.relocationLocations.join(', ')
        : this.profile.baseLocation;
    const remoteRule = this.profile.allowRemote
      ? 'o modalidad 100% remota'
      : '(NO aceptar modalidad remota si exige otra ubicación; validar presencia en las ciudades permitidas)';

    const excludedRulesBlock =
      this.profile.excludedRoles.length > 0
        ? this.profile.excludedRoles.map((r, idx) => `  - ${idx + 1}. ${r}`).join('\n')
        : '  - Ninguna exclusión fija adicional; evalúa según los roles objetivo y el CV.';

    const targetRolesBlock =
      this.profile.targetRoles.length > 0
        ? this.profile.targetRoles.map((r) => `- ${r}`).join('\n')
        : '- Roles afines al CV del candidato.';

    const prompt = [
      'Eres un filtro inteligente de reclutamiento laboral en México.',
      'Evalúa la vacante comparándola contra el CV REAL del candidato, sus puestos objetivo y sus ubicaciones configuradas.',
      '',
      '=== PERFIL Y CV REAL DEL CANDIDATO ===',
      this.profileContext,
      '',
      '=== REGLAS DE DESCARTE CONFIGURADAS (OBLIGATORIO RESPETAR) ===',
      '1. REGLA ESTRICTA DE ÁREA / CARRERA: La función principal del puesto DEBE pertenecer genuinamente a la misma carrera/área que los PUESTOS OBJETIVO y el CV del candidato. DESCARTAR (aplica: false) cualquier vacante de otra profesión ajena (ej. maestros, docentes, profesores, enfermería, logística/almacén, choferes, recepcionistas, auxiliares administrativos generales, contabilidad, ventas cuando no son el objetivo), aunque mencione herramientas genéricas como Microsoft Office, Excel, Word, PowerPoint o uso básico de computadora.',
      `2. REGLA ESTRICTA DE AÑOS DE EXPERIENCIA: El candidato cuenta con ${this.profile.yearsOfExperience} año(s) de experiencia. DESCARTAR (aplica: false) si la vacante exige como mínimo estrictamente más de ${this.profile.yearsOfExperience} año(s) de experiencia (o exige nivel Senior/Gerencial incompatible), indicando en la razón cuántos años pide vs los ${this.profile.yearsOfExperience} configurados.`,
      '3. DESCARTAR (aplica: false) si la vacante corresponde claramente a alguno de los ROLES A EXCLUIR:',
      excludedRulesBlock,
      ...(this.profile.networkKnowledgeScope
        ? [`   Nota sobre redes: ${this.profile.networkKnowledgeScope}`]
        : []),
      `4. DESCARTAR (aplica: false) cualquier vacante presencial o híbrida ubicada fuera de: ${allowedLocationsText} ${remoteRule}.`,
      `5. REGLA ESTRICTA DE SUELDO: Si la vacante publica sueldo mensual explícitamente inferior a ${this.profile.minVisibleSalary} MXN, DESCARTAR (aplica: false). Si el sueldo está entre ${this.profile.minVisibleSalary} y ${this.profile.expectedSalary - 1} MXN y cumple con el rol/área/ubicación/experiencia, INCLUIR (aplica: true) prefijando la razón exactamente con "[Sueldo $${Math.round(this.profile.minVisibleSalary / 1000)}k-$${Math.round(this.profile.expectedSalary / 1000)}k] ". Si es >= ${this.profile.expectedSalary} MXN o no publica sueldo, INCLUIR normalmente (aplica: true) si cumple con el rol/área/ubicación/experiencia.`,
      '6. REGLA CUANDO FALTA DESCRIPCIÓN: NUNCA descartes (aplica: false) una vacante solo porque no tiene descripción o está vacía, SIEMPRE QUE el Título pertenezca al área de los PUESTOS OBJETIVO. Si el Título sí es compatible (o cercano) y falta descripción, márcala como aplica: true prefijando la razón con "[Sin descripción completa] ". Si el Título es claramente de otra carrera/profesión ajena (ej. Maestro, Docente, Chofer, Vendedor), DESCÁRTALA (aplica: false) por título incompatible.',
      '',
      '=== PUESTOS / ROLES OBJETIVO CONFIGURADOS ===',
      targetRolesBlock,
      `- Ubicación permitida: ${allowedLocationsText} ${remoteRule}.`,
      '',
      '=== VACANTE A EVALUAR ===',
      `Título: ${job.title}`,
      `Empresa: ${job.company}`,
      `Ubicación: ${job.location}`,
      `URL: ${job.url}`,
      `Descripción disponible:\n${cleanDesc ? cleanDesc.slice(0, 6000) : 'Sin descripción extraída.'}`,
    ].join('\n');

    return this.withRetry(async () => {
      const response = await this.getClient().models.generateContent({
        model: this.model,
        contents: prompt,
        config: {
          temperature: 0.1,
          responseMimeType: 'application/json',
          responseSchema: JOB_EVALUATION_SCHEMA,
        },
      });

      const rawText = response.text?.trim();
      if (!rawText) {
        throw new Error('Gemini devolvió una respuesta vacía al evaluar la vacante.');
      }

      const rawJson: unknown = JSON.parse(rawText);
      const parsed = validateGeminiJobEvaluation(rawJson, job.title);
      let aplica = parsed.aplica;
      let razon = parsed.razon;
      let puntajeAjuste = parsed.puntajeAjuste;

      // Guarda de seguridad: jamás permitir que una vacante sea descartada por falta de descripción
      if (
        missingDescription &&
        !aplica &&
        /sin descripci|falta.*descripci|no.*descripci|insuficiente.*informaci|no contiene detalles|descripci[oó]n vac[ií]a/i.test(
          razon,
        )
      ) {
        aplica = true;
        razon = `[Sin descripción completa] Evaluada por título "${job.title}" para revisión manual.`;
        puntajeAjuste = Math.max(puntajeAjuste, 65);
      } else if (missingDescription && aplica && !razon.includes('[Sin descripción completa]')) {
        razon = `[Sin descripción completa] ${razon}`;
      }

      return {
        aplica,
        razon,
        puntajeAjuste,
        rolDetectado: parsed.rolDetectado?.trim() || job.title,
      };
    });
  }

  /**
   * Resuelve respuestas de formulario usando datos exactos del perfil para campos estándar
   * y Gemini + CV real para preguntas técnicas, experiencia específica o preguntas abiertas.
   */
  async resolveFieldAnswer(ctx: FormQuestionContext): Promise<FormAnswerResult> {
    const localMatch = this.tryLocalMatch(ctx);
    if (localMatch !== null) {
      return { answer: localMatch, source: 'local' };
    }

    const aiAnswer = await this.askGeminiForField(ctx);
    return { answer: aiAnswer, source: 'ai' };
  }

  private tryLocalMatch(ctx: FormQuestionContext): string | null {
    const label = ctx.label.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const options = ctx.options ?? [];

    // Nombre / Apellido / Contacto
    if (/\b(first name|nombre\(s\)|primer nombre|nombre completo)\b/.test(label)) {
      if (label.includes('completo') || label.includes('full name')) {
        return this.profile.fullName;
      }
      if (!label.includes('empresa') && !label.includes('company')) {
        return this.profile.firstName;
      }
    }
    if (/\b(last name|apellido|apellidos)\b/.test(label)) {
      return this.profile.lastName;
    }
    if (/\b(email|correo)\b/.test(label) && this.profile.email) {
      return this.profile.email;
    }
    if (/\b(phone|telefono|celular|movil|whatsapp)\b/.test(label) && this.profile.phone) {
      return this.profile.phone;
    }

    // Ubicación / Ciudad
    if (
      /\b(city|ciudad|ubicacion|location|municipio|residencia)\b/.test(label) &&
      !label.includes('reubicar') &&
      !label.includes('relocate')
    ) {
      if (ctx.fieldType === 'text' || ctx.fieldType === 'textarea') {
        return this.profile.baseLocation;
      }
    }

    // Pretensión salarial
    if (/\b(salar|sueldo|compensacion|remuneracion|expectativa economica|pretension|pay|compensation)\b/.test(label)) {
      if (ctx.fieldType === 'number') {
        return String(this.profile.expectedSalary);
      }
      if (ctx.fieldType === 'text' || ctx.fieldType === 'textarea') {
        return label.includes('numero') || label.includes('mensual')
          ? String(this.profile.expectedSalary)
          : this.profile.expectedSalaryText;
      }
    }

    // Preguntas de opción múltiple sobre datos estándar del candidato
    if (options.length > 0 && (ctx.fieldType === 'radio' || ctx.fieldType === 'select')) {
      if (/\b(disponibilidad inmediata|incorporacion inmediata|start immediately|inmediata)\b/.test(label)) {
        return this.matchBooleanOption(options, this.profile.immediateAvailability);
      }
      if (/\b(licencia de conducir|driver.?s? license|licencia vigente|conducir)\b/.test(label)) {
        return this.matchBooleanOption(options, this.profile.validDriversLicense);
      }
      if (/\b(reubicar|relocat|traslad|cambiar de residencia|disponibilidad para viajar)\b/.test(label)) {
        return this.matchBooleanOption(options, true);
      }
      if (/\b(autorizad[oa] para trabajar|legally authorized|work in mexico|trabajar en mexico)\b/.test(label)) {
        return this.matchBooleanOption(options, this.profile.workAuthorizationMexico);
      }
      if (/\b(patrocinio|sponsorship|visa)\b/.test(label)) {
        return this.matchBooleanOption(options, this.profile.requiresVisaSponsorship);
      }
      if (/\b(ingles|english)\b/.test(label)) {
        const matched = this.findBestOption(options, [
          'b1',
          'intermedio',
          'intermediate',
          'conversacional',
          'profesional',
        ]);
        if (matched) {
          return matched;
        }
      }
    }

    return null;
  }

  private matchBooleanOption(options: string[], expectedYes: boolean): string | null {
    const yesTokens = ['si', 'sí', 'yes', 'true', 'claro', 'disponible'];
    const noTokens = ['no', 'false'];
    const targets = expectedYes ? yesTokens : noTokens;

    for (const option of options) {
      const normalized = option.trim().toLowerCase();
      if (targets.some((token) => normalized === token || normalized.startsWith(`${token} `))) {
        return option;
      }
    }
    return null;
  }

  private findBestOption(options: string[], keywords: string[]): string | null {
    for (const keyword of keywords) {
      const found = options.find((opt) =>
        opt.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').includes(keyword),
      );
      if (found) {
        return found;
      }
    }
    return null;
  }

  private async askGeminiForField(ctx: FormQuestionContext): Promise<string> {
    const optionsSection =
      ctx.options && ctx.options.length > 0
        ? `Opciones disponibles (DEBE devolver exactamente una de estas cadenas sin alterar):\n${ctx.options
            .map((opt, idx) => `${idx + 1}. ${opt}`)
            .join('\n')}`
        : 'Campo libre (sin opciones predefinidas).';

    const prompt = [
      'Responde la siguiente pregunta de un formulario de postulación laboral en nombre del candidato.',
      'Usa ÚNICAMENTE los hechos presentes en su CV real y perfil. Sé corto, honesto y directo.',
      '',
      '=== PERFIL Y CV REAL DEL CANDIDATO ===',
      this.profileContext,
      '',
      '=== CONTEXTO DE LA VACANTE ===',
      `Puesto: ${ctx.jobTitle}`,
      `Empresa: ${ctx.company}`,
      '',
      '=== CAMPO DEL FORMULARIO ===',
      `Pregunta / Etiqueta: ${ctx.label}`,
      `Tipo de campo: ${ctx.fieldType}`,
      optionsSection,
      '',
      '=== INSTRUCCIONES ESTRICTAS ===',
      '- NUNCA inventes experiencia, herramientas, certificaciones o años que no aparezcan en el CV.',
      '- Si pregunta por años de experiencia en una tecnología ausente del CV o de redes avanzadas (CCNP/BGP/MPLS), responde "0" (en número) o indica honestamente que no cuentas con experiencia avanzada en ello.',
      `- Si el tipo de campo es "number", devuelve ÚNICAMENTE un número entero (ej. "2" o "${this.profile.expectedSalary}") sin texto extra.`,
      '- Si el tipo de campo es "select" o "radio", devuelve EXACTAMENTE el texto de una de las opciones disponibles.',
      '- Si es pregunta abierta ("text" o "textarea"), responde en 1 o 2 oraciones claras y honestas en el idioma de la pregunta.',
    ].join('\n');

    return this.withRetry(async () => {
      const response = await this.getClient().models.generateContent({
        model: this.model,
        contents: prompt,
        config: {
          temperature: 0.1,
          responseMimeType: 'application/json',
          responseSchema: FORM_ANSWER_SCHEMA,
        },
      });

      const rawText = response.text?.trim();
      if (!rawText) {
        throw new Error(`Gemini devolvió respuesta vacía para el campo "${ctx.label}".`);
      }

      const rawJson: unknown = JSON.parse(rawText);
      const answer = validateGeminiFormAnswer(rawJson, ctx.label);

      if (ctx.fieldType === 'number') {
        const numericMatch = answer.match(/\d+/);
        return numericMatch ? numericMatch[0] : '0';
      }

      return answer;
    });
  }
}
