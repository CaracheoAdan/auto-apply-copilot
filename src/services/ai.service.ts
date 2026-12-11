import { GoogleGenAI, Type, type Schema } from '@google/genai';
import { buildProfileContextForAI, type CandidateProfile } from '../config/profile.js';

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
 * Servicio de inteligencia artificial con @google/genai (gemini-2.5-flash)
 * que combina las reglas de perfil con el texto real extraído de ./cv.pdf.
 */
export class AiService {
  private readonly ai: GoogleGenAI | null;
  private readonly model: string;
  private readonly profile: CandidateProfile;
  private readonly profileContext: string;

  constructor(apiKey: string, model: string, profile: CandidateProfile, cvText = '') {
    const hasValidKey = Boolean(apiKey && apiKey !== 'tu_api_key_de_google_ai_studio');
    this.ai = hasValidKey ? new GoogleGenAI({ apiKey }) : null;
    this.model = model;
    this.profile = profile;
    this.profileContext = buildProfileContextForAI(profile, cvText);
  }

  private getClient(): GoogleGenAI {
    if (!this.ai) {
      throw new Error(
        'GEMINI_API_KEY no está configurada. Crea tu archivo .env basado en .env.example antes de ejecutar el bot.',
      );
    }
    return this.ai;
  }

  private async withRetry<T>(fn: () => Promise<T>, maxRetries = 3): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        return await fn();
      } catch (error) {
        lastError = error;
        if (attempt < maxRetries) {
          const waitMs = 1500 * attempt;
          await new Promise<void>((resolve) => {
            setTimeout(resolve, waitMs);
          });
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /**
   * Evalúa con Gemini 2.5 Flash (JSON estructurado) si la vacante encaja con el CV real y las reglas.
   */
  async evaluateJob(job: JobDetails): Promise<JobEvaluationResult> {
    const prompt = [
      'Eres un filtro estricto de reclutamiento técnico en México.',
      'Evalúa la vacante comparándola contra el CV REAL del candidato y sus reglas de exclusión.',
      '',
      '=== PERFIL Y CV REAL DEL CANDIDATO ===',
      this.profileContext,
      '',
      '=== REGLAS ESTRICTAS DE DESCARTE (OBLIGATORIO RESPETAR) ===',
      '1. DESCARTAR (aplica: false) si es un puesto 100% de desarrollo de software / programación pura (Frontend, Backend, Fullstack, Software Engineer, React, Angular, Node, Java, .NET, Mobile, QA Automation puro).',
      '2. DESCARTAR (aplica: false) si es un puesto especializado de Administrador de Redes / Network Engineer Senior (CCNP, CCIE, BGP, MPLS, OSPF avanzado, arquitectura de redes empresariales o firewalling avanzado), porque el candidato solo tiene conocimientos básicos/operativos de red (TCP/IP, VLANs básicas, cableado, diagnóstico).',
      '3. DESCARTAR (aplica: false) si es de ventas, ejecutivo comercial, prospección, telemarketing o soporte call center genérico Nivel 1 básico.',
      '4. DESCARTAR (aplica: false) cualquier vacante presencial o híbrida ubicada fuera de Celaya (Guanajuato), León (Guanajuato) o Querétaro (incluyendo otras ciudades como CDMX, Guadalajara, Monterrey, Irapuato, Salamanca, etc., salvo si es 100% remota en México).',
      '5. DESCARTAR (aplica: false) si exige inglés fluido/C1-C2 obligatorio y excluyente (el nivel del candidato es B1 intermedio).',
      `6. REGLA ESTRICTA DE SUELDO: Si la vacante publica sueldo mensual explícitamente inferior a ${this.profile.minVisibleSalary} MXN (menor a $15,000), DESCARTAR (aplica: false). Si el sueldo está entre ${this.profile.minVisibleSalary} y ${this.profile.expectedSalary - 1} MXN (entre $15,000 y $18,000) y cumple con el rol/CV/ciudad, INCLUIR (aplica: true) prefijando la razón exactamente con "[Sueldo $15k-$18k] ". Si es >= ${this.profile.expectedSalary} MXN o no publica sueldo, INCLUIR normalmente (aplica: true) si cumple con el rol/CV/ciudad.`,
      '',
      '=== ROLES OBJETIVO DE ALTA PRIORIDAD (aplica: true si coincide con el CV y ubicación) ===',
      '- Soporte Técnico Nivel 2 / Help Desk Avanzado',
      '- Infraestructura TI / Ingeniero de TI / Coordinador de TI',
      '- Administrador de Servidores (Windows/Linux) o Base de Datos (PostgreSQL / SQL Server)',
      '- Soporte / Administración de ERP Odoo o mantenimiento preventivo/correctivo TI',
      '- Ubicación permitida únicamente: Celaya (Gto.), León (Gto.), Querétaro o modalidad 100% remota.',
      '',
      '=== VACANTE A EVALUAR ===',
      `Título: ${job.title}`,
      `Empresa: ${job.company}`,
      `Ubicación: ${job.location}`,
      `URL: ${job.url}`,
      `Descripción:\n${job.description.slice(0, 6000)}`,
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

      const parsed = JSON.parse(rawText) as JobEvaluationResult;
      return {
        aplica: Boolean(parsed.aplica),
        razon: parsed.razon?.trim() || 'Sin razón especificada',
        puntajeAjuste: Number.isFinite(parsed.puntajeAjuste) ? parsed.puntajeAjuste : 0,
        rolDetectado: parsed.rolDetectado?.trim() || 'No especificado',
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
      if (/\b(reubicar|relocat|traslad|cambiar de residencia|disponibilidad para viajar|leon|queretaro)\b/.test(label)) {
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

      const parsed = JSON.parse(rawText) as { answer?: string };
      const answer = parsed.answer?.trim();
      if (!answer) {
        throw new Error(`Gemini no devolvió "answer" para el campo "${ctx.label}".`);
      }

      if (ctx.fieldType === 'number') {
        const numericMatch = answer.match(/\d+/);
        return numericMatch ? numericMatch[0] : '0';
      }

      return answer;
    });
  }
}
