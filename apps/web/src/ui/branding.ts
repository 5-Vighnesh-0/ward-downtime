// Hospital branding on the tablet (spec 2026-11-18 §1.4, FR-16): fetched from the ward server, kept for offline use.
import { contrastOnWhite, MIN_CONTRAST, type Branding } from '@wdb/shared';
import type { WdbDb } from '../sync/db.ts';
import { request, type Net } from '../sync/device.ts';

export const NO_BRANDING: Branding = { hospitalName: null, accent: null, logo: null, bays: null, ward: null };

export async function loadBranding(db: WdbDb): Promise<Branding> {
  return (await db.meta.get('device'))?.branding ?? NO_BRANDING;
}

/** Fetches and stores the branding; with nothing changed (304) or the server unreachable it returns the stored copy. */
export async function refreshBranding(db: WdbDb, net: Net): Promise<Branding> {
  try {
    const etag = (await db.meta.get('device'))?.brandingEtag;
    const res = await request(net, 'GET', '/api/v1/branding', undefined, etag ? { 'if-none-match': etag } : {});
    const b = (await res.json()) as Branding;
    await db.meta.update('device', { branding: b, brandingEtag: res.headers.get('etag') ?? undefined });
    return b;
  } catch {
    // request() also throws on a 304
    return loadBranding(db);
  }
}

/** The accent to show, or null to fall back to the default teal: only #rrggbb colours readable on white (4.5:1). */
export const safeAccent = (accent: string | null): string | null =>
  accent && /^#[0-9a-fA-F]{6}$/.test(accent) && contrastOnWhite(accent) >= MIN_CONTRAST ? accent : null;

/** Sets the accent for the whole app through CSSOM, which the CSP's style-src 'self' allows. */
export function applyAccent(accent: string | null): void {
  const safe = safeAccent(accent);
  const root = document.documentElement.style;
  if (safe) root.setProperty('--color-accent', safe);
  else root.removeProperty('--color-accent');
}
