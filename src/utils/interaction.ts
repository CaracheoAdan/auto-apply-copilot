import crypto from 'node:crypto';
import type { TerminalPrompt } from './prompt.js';

export interface InteractionChoice {
  label: string;
  value: string;
  style?: 'primary' | 'success' | 'danger' | 'secondary';
}

export interface PendingInteraction {
  id: string;
  message: string;
  choices?: InteractionChoice[];
  createdAt: string;
}

/**
 * Puente de interacción desacoplado para que los scrapers funcionen
 * tanto desde consola (readline) como desde el Panel Web Local.
 */
export interface InteractionBridge {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  waitForUser(message: string, choices?: InteractionChoice[]): Promise<string>;
}

/**
 * Implementación de consola basada en TerminalPrompt (node:readline/promises).
 */
export class TerminalInteractionBridge implements InteractionBridge {
  constructor(private readonly prompt: TerminalPrompt) {}

  log(message: string): void {
    console.log(message);
  }

  warn(message: string): void {
    console.warn(message);
  }

  error(message: string): void {
    console.error(message);
  }

  async waitForUser(message: string, _choices?: InteractionChoice[]): Promise<string> {
    return this.prompt.waitForEnter(message);
  }
}

/**
 * Implementación para el Panel Web Local: acumula logs en memoria
 * y expone promesas pendientes que el usuario resuelve desde el navegador.
 */
export class WebInteractionBridge implements InteractionBridge {
  private readonly logs: string[] = [];
  private readonly maxLogs = 300;
  private pending: {
    info: PendingInteraction;
    resolve: (value: string) => void;
    reject: (reason?: Error) => void;
  } | null = null;

  log(message: string): void {
    this.appendLog(message);
    console.log(message);
  }

  warn(message: string): void {
    this.appendLog(`[AVISO] ${message}`);
    console.warn(message);
  }

  error(message: string): void {
    this.appendLog(`[ERROR] ${message}`);
    console.error(message);
  }

  async waitForUser(message: string, choices?: InteractionChoice[]): Promise<string> {
    if (this.pending) {
      this.pending.reject(new Error('Reemplazada por una nueva solicitud de interacción.'));
      this.pending = null;
    }

    this.appendLog(`\n[ESPERANDO CONFIRMACIÓN DEL USUARIO]\n${message}`);

    return new Promise<string>((resolve, reject) => {
      const info: PendingInteraction = {
        id: crypto.randomUUID(),
        message,
        choices,
        createdAt: new Date().toISOString(),
      };
      this.pending = { info, resolve, reject };
    });
  }

  getLogs(): string[] {
    return [...this.logs];
  }

  getPendingPrompt(): PendingInteraction | null {
    return this.pending ? { ...this.pending.info } : null;
  }

  resolvePendingPrompt(response: string): boolean {
    if (!this.pending) {
      return false;
    }
    const { resolve } = this.pending;
    this.pending = null;
    this.appendLog(`[Usuario respondió]: ${response || '(ENTER)'}`);
    resolve(response.trim());
    return true;
  }

  cancelPending(reason = 'Tarea cancelada por el usuario.'): void {
    if (!this.pending) {
      return;
    }
    const { reject } = this.pending;
    this.pending = null;
    reject(new Error(reason));
  }

  private appendLog(entry: string): void {
    const lines = entry.split(/\r?\n/);
    for (const line of lines) {
      this.logs.push(line);
      if (this.logs.length > this.maxLogs) {
        this.logs.shift();
      }
    }
  }
}
