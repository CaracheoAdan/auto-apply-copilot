import type { BaseJobScraper, JobPlatform, ScraperDependencies } from './base.scraper.js';
import { ComputrabajoScraper } from './computrabajo.scraper.js';
import { IndeedScraper } from './indeed.scraper.js';
import { LinkedInScraper } from './linkedin.scraper.js';

export const SUPPORTED_PLATFORMS: readonly JobPlatform[] = [
  'linkedin',
  'indeed',
  'computrabajo',
] as const;

export function createScraper(
  platform: JobPlatform,
  deps: ScraperDependencies,
): BaseJobScraper {
  switch (platform) {
    case 'linkedin':
      return new LinkedInScraper(deps);
    case 'indeed':
      return new IndeedScraper(deps);
    case 'computrabajo':
      return new ComputrabajoScraper(deps);
  }
}
