import fs from 'node:fs';
import path from 'node:path';
import { PDFParse } from 'pdf-parse';

/**
 * Error lanzado cuando el archivo ./cv.pdf no existe en la ruta configurada.
 */
export class CvNotFoundError extends Error {
  constructor(resolvedPath: string) {
    super(
      `No se encontró tu currículum en: ${resolvedPath}\n` +
        'Por favor coloca tu archivo PDF en la raíz del proyecto con el nombre "cv.pdf" (o ajusta CV_PATH en .env).',
    );
    this.name = 'CvNotFoundError';
  }
}

export interface CvLoadResult {
  filePath: string;
  text: string;
  charCount: number;
}

/**
 * Servicio encargado de validar y extraer texto limpio de ./cv.pdf con pdf-parse
 * para inyectar el contexto real del candidato en Gemini.
 */
export class CvService {
  /**
   * Valida y extrae texto limpio desde un Buffer PDF en memoria antes de persistir en disco.
   */
  async parseBuffer(
    pdfBuffer: Buffer,
    sourceLabel = 'cv.pdf',
  ): Promise<{ text: string; charCount: number }> {
    if (pdfBuffer.length < 5 || !pdfBuffer.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
      throw new Error('El archivo no parece ser un PDF válido (encabezado %PDF- ausente).');
    }

    const parser = new PDFParse({ data: pdfBuffer });
    let rawText = '';
    try {
      const result = await parser.getText();
      rawText = result.text ?? '';
    } finally {
      await parser.destroy().catch(() => {
        // Ignorar fallos menores al liberar recursos internos del parser.
      });
    }

    const cleanedText = this.cleanExtractedText(rawText);
    if (cleanedText.length === 0) {
      throw new Error(
        `El archivo ${sourceLabel} se leyó correctamente, pero no contiene texto extraíble (podría ser un PDF escaneado como imagen). Exporta tu CV con texto seleccionable.`,
      );
    }

    return {
      text: cleanedText,
      charCount: cleanedText.length,
    };
  }

  /**
   * Lee y extrae el texto de un archivo PDF local.
   */
  async loadCv(cvPath: string): Promise<CvLoadResult> {
    const resolvedPath = path.resolve(cvPath);

    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(resolvedPath);
    } catch {
      throw new CvNotFoundError(resolvedPath);
    }

    if (!stat.isFile()) {
      throw new CvNotFoundError(resolvedPath);
    }

    const pdfBuffer = await fs.promises.readFile(resolvedPath);
    const parsed = await this.parseBuffer(pdfBuffer, resolvedPath);

    return {
      filePath: resolvedPath,
      text: parsed.text,
      charCount: parsed.charCount,
    };
  }

  private cleanExtractedText(raw: string): string {
    return raw
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
}
