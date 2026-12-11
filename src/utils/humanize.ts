import type { Locator, Page } from 'playwright';

/**
 * Genera un número entero aleatorio inclusivo entre min y max.
 */
export function randomBetween(minMs: number, maxMs: number): number {
  const min = Math.ceil(Math.min(minMs, maxMs));
  const max = Math.floor(Math.max(minMs, maxMs));
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

/**
 * Pausa aleatoria humana entre 1.5s y 4s por defecto.
 */
export async function humanDelay(minMs = 1500, maxMs = 4000): Promise<void> {
  const wait = randomBetween(minMs, maxMs);
  await new Promise<void>((resolve) => {
    setTimeout(resolve, wait);
  });
}

/**
 * Pausa breve entre micro-interacciones dentro de un mismo formulario.
 */
export async function shortHumanDelay(minMs = 450, maxMs = 1100): Promise<void> {
  await humanDelay(minMs, maxMs);
}

/**
 * Escribe texto letra por letra usando `page.keyboard.type` con velocidades aleatorias
 * para simular tipeo humano natural.
 */
export async function humanType(
  page: Page,
  locator: Locator,
  text: string,
  clearFirst = true,
): Promise<void> {
  await locator.scrollIntoViewIfNeeded();
  await shortHumanDelay(250, 600);
  await locator.click({ force: false });

  if (clearFirst) {
    await page.keyboard.press('Control+A');
    await shortHumanDelay(120, 260);
    await page.keyboard.press('Backspace');
    await shortHumanDelay(150, 320);
  }

  for (const char of text) {
    await page.keyboard.type(char, { delay: randomBetween(45, 135) });
    if (char === ' ' || char === ',' || char === '.') {
      await shortHumanDelay(70, 180);
    }
  }
}

/**
 * Desplaza suavemente la página o un contenedor scrollable específico en pasos incrementales.
 */
export async function humanScroll(
  page: Page,
  containerSelector?: string,
  totalDistance = 600,
): Promise<void> {
  const steps = randomBetween(4, 7);
  const stepDistance = Math.round(totalDistance / steps);

  for (let i = 0; i < steps; i++) {
    const delta = stepDistance + randomBetween(-25, 35);
    await page.evaluate(
      ({ selector, dy }) => {
        if (selector) {
          const el = document.querySelector(selector);
          if (el) {
            el.scrollBy({ top: dy, behavior: 'smooth' });
            return;
          }
        }
        window.scrollBy({ top: dy, behavior: 'smooth' });
      },
      { selector: containerSelector, dy: delta },
    );
    await shortHumanDelay(280, 650);
  }
}

/**
 * Hace scroll hacia un elemento, simula un hover breve y ejecuta clic.
 */
export async function humanClick(page: Page, locator: Locator): Promise<void> {
  await locator.scrollIntoViewIfNeeded();
  await shortHumanDelay(250, 550);
  await locator.hover().catch(() => {
    // Algunos elementos cubiertos por estilos no admiten hover previo; el click siguiente continúa.
  });
  await shortHumanDelay(180, 420);
  await locator.click();
}
