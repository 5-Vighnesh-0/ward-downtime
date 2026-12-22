// FR-16: the tablet keeps the ward's branding, so the board still looks right with the server down.
import { afterEach, describe, expect, it } from 'vitest';
import { refreshBranding, loadBranding, NO_BRANDING, safeAccent } from '../src/ui/branding.ts';
import { startWard, tablet, type Tablet, type Ward } from './support.ts';

let ward: Ward;
let t: Tablet;
afterEach(async () => {
  t?.engine.stop();
  await ward?.close();
});

describe('safeAccent', () => {
  it('keeps readable colours and drops light or malformed ones', () => {
    expect(safeAccent('#0e7490')).toBe('#0e7490');
    expect(safeAccent('#ffff00')).toBeNull();
    expect(safeAccent('teal')).toBeNull();
    expect(safeAccent(null)).toBeNull();
  });
});

describe('branding on the tablet', () => {
  it('stores what the ward server sends and keeps it offline', async () => {
    ward = await startWard();
    t = await tablet(ward, 'nurse');
    expect(await loadBranding(t.db)).toEqual(NO_BRANDING);
    await ward.owner.pool.query("INSERT INTO ward_settings (id, hospital_name, accent) VALUES (1, 'Demo General Hospital', '#1d4ed8')");
    expect(await refreshBranding(t.db, t.net)).toMatchObject({ hospitalName: 'Demo General Hospital', accent: '#1d4ed8' });
    t.net.fetch = async () => {
      throw new TypeError('Failed to fetch');
    };
    expect((await refreshBranding(t.db, t.net)).hospitalName).toBe('Demo General Hospital');
  });

  it('sends the stored ETag, keeps the copy on 304 and replaces both on 200', async () => {
    ward = await startWard();
    t = await tablet(ward, 'nurse');
    const sent: (string | null)[] = [];
    let reply = () => new Response(JSON.stringify({ ...NO_BRANDING, hospitalName: 'Demo One' }), { status: 200, headers: { etag: '"one"' } });
    t.net.fetch = async (_, init) => (sent.push(new Headers(init?.headers).get('if-none-match')), reply());
    await refreshBranding(t.db, t.net);
    reply = () => new Response(null, { status: 304 });
    expect((await refreshBranding(t.db, t.net)).hospitalName).toBe('Demo One');
    reply = () => new Response(JSON.stringify({ ...NO_BRANDING, hospitalName: 'Demo Two' }), { status: 200, headers: { etag: '"two"' } });
    expect((await refreshBranding(t.db, t.net)).hospitalName).toBe('Demo Two');
    await refreshBranding(t.db, t.net);
    expect(sent).toEqual([null, '"one"', '"one"', '"two"']);
  });
});
