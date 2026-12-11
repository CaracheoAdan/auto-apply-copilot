import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

/**
 * Administra una única interfaz readline compartida para pausas Human-in-the-loop
 * y menú CLI sin crear múltiples listeners sobre stdin.
 */
export class TerminalPrompt {
  private readonly rl: readline.Interface;
  private closed = false;

  constructor() {
    this.rl = readline.createInterface({ input, output });
  }

  /**
   * Hace una pregunta en consola y devuelve la respuesta recortada.
   */
  async ask(question: string): Promise<string> {
    if (this.closed) {
      throw new Error('La interfaz de consola ya fue cerrada.');
    }
    const answer = await this.rl.question(question);
    return answer.trim();
  }

  /**
   * Pausa la ejecución hasta que el usuario presione ENTER (opcionalmente capturando texto).
   */
  async waitForEnter(message: string): Promise<string> {
    return this.ask(`\n${message}\n> Presiona ENTER para continuar... `);
  }

  /**
   * Cierra la interfaz readline de forma segura.
   */
  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.rl.close();
    }
  }
}
