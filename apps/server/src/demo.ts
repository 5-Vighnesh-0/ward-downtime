// Recruiter demo (FR-17, SEC-33). Only used when AppOptions.demo is set; main.ts (the ward install) never sets it.
import type { Bays } from '@wdb/shared';

export const DEMO_STAFF = { admin: 'S-0901', charge: 'S-0902', nurse: 'S-0903' } as const;
export type DemoRole = keyof typeof DEMO_STAFF;
export const DEMO_HOSPITAL = 'Demo General Hospital';
export const DEMO_ACCENT = '#0e7490';
export const DEMO_BAYS: Bays = [
  { name: 'Bay A', beds: ['B01', 'B02', 'B03', 'B04', 'B05', 'B06'] },
  { name: 'Bay B', beds: ['B07', 'B08', 'B09', 'B10', 'B11', 'B12'] },
];

/** SEC-33: a demo server must never be mistaken for a ward server. */
export function assertDemoWard(ward: string | null): void {
  if (!ward?.startsWith('Demo')) throw new Error('Demo mode needs WDB_WARD_NAME starting with "Demo" (SEC-33)');
}
