export const JOB_PLATFORMS = ['linkedin', 'indeed', 'computrabajo'] as const;
export type JobPlatform = (typeof JOB_PLATFORMS)[number];

export const APPLICATION_STATUSES = [
  'planeada',
  'descartada',
  'lista_para_validar',
  'enviada',
] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

export const CLEAR_APPLICATIONS_SCOPES = ['evaluated_only', 'filtered', 'all'] as const;
export type ClearApplicationsScope = (typeof CLEAR_APPLICATIONS_SCOPES)[number];

export function isJobPlatform(value: unknown): value is JobPlatform {
  return typeof value === 'string' && (JOB_PLATFORMS as readonly string[]).includes(value);
}

export function isApplicationStatus(value: unknown): value is ApplicationStatus {
  return typeof value === 'string' && (APPLICATION_STATUSES as readonly string[]).includes(value);
}

export interface ApplicationRecord {
  id: number;
  platform: JobPlatform;
  job_id: string | null;
  url: string;
  title: string;
  company: string;
  location: string | null;
  status: ApplicationStatus;
  reason: string | null;
  score: number;
  role_detected: string | null;
  description_snippet: string | null;
  applied_at: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface NewApplicationRecord {
  platform: JobPlatform;
  jobId?: string;
  url: string;
  title: string;
  company: string;
  location?: string;
  status: ApplicationStatus;
  reason?: string;
  score?: number;
  roleDetected?: string;
  descriptionSnippet?: string;
}

export interface ApplicationStats {
  total: number;
  planeadas: number;
  descartadas: number;
  listasParaValidar: number;
  enviadas: number;
}

export interface PlatformSessionRecord {
  platform: JobPlatform;
  last_login_at: string;
  user_data_dir: string;
}

export interface UserBotSettings {
  candidateName?: string;
  searchQueries?: string[];
  searchLocations?: string[];
  allowRemote?: boolean;
  excludedRoles?: string[];
  expectedSalary?: number;
  minVisibleSalary?: number;
  yearsOfExperience?: number;
  customProfileNotes?: string;
}

export interface EffectiveSettingsDto {
  candidateName: string;
  searchQueries: string[];
  searchLocations: string[];
  allowRemote: boolean;
  excludedRoles: string[];
  expectedSalary: number;
  minVisibleSalary: number;
  yearsOfExperience: number;
  customProfileNotes: string;
}
