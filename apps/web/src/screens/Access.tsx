// Enroll, sign-in and idle lock screens (design.md §9.2, §9.4, §10.1).
import { useEffect, useRef, useState } from 'react';
import type { Branding } from '@wdb/shared';
import { copy } from '../copy.en.ts';
import { checkOffline, saveCred } from '../sync/creds.ts';
import type { Cred, WdbDb } from '../sync/db.ts';
import { ApiError, demoSignIn, enroll, enrollDemo, enrollmentStatus, forgetDemoTablet, signIn, type Net } from '../sync/device.ts';
import { Banner, Button, Field, LiveRegion, PinPad, useFocusHeading } from '../ui/kit.tsx';

const isIos = () => /iPad|iPhone/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = () => matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;

function Screen(p: { title: string; children: React.ReactNode }) {
  useFocusHeading(p.title);
  return (
    <main className="mx-auto flex max-w-md flex-col gap-5 p-6">
      <h1 className="text-2xl font-semibold">{p.title}</h1>
      {p.children}
    </main>
  );
}

/** First run: make the device key, enroll, show the fingerprint, wait for an admin to approve. */
export function EnrollScreen(p: { db: WdbDb; net: Net; onApproved: () => void }) {
  const [label, setLabel] = useState('');
  const [fingerprint, setFingerprint] = useState<string | null>(null);
  const [status, setStatus] = useState<'new' | 'pending' | 'revoked'>('new');
  const [error, setError] = useState<string>();

  useEffect(() => {
    void p.db.meta.get('device').then((m) => {
      if (m?.fingerprint) {
        setFingerprint(m.fingerprint);
        setStatus('pending');
      }
    });
  }, [p.db]);

  useEffect(() => {
    if (status !== 'pending') return;
    const poll = async () => {
      const s = await enrollmentStatus(p.db, p.net).catch(() => null);
      if (s === 'active') p.onApproved();
      if (s === 'revoked') setStatus('revoked');
    };
    void poll();
    const t = setInterval(poll, 5000);
    return () => clearInterval(t);
  }, [status, p]);

  if (isIos() && !standalone()) return <Screen title="Set up this tablet">{copy.installHome}</Screen>;
  if (status === 'revoked') return <Screen title="Removed">{copy.revoked}</Screen>;
  if (fingerprint)
    return (
      <Screen title="Waiting for approval">
        <p>Read this code to the ward admin. They approve the tablet in Admin → Devices.</p>
        <p className="rounded-lg border-2 border-border p-4 text-center font-mono text-4xl tracking-widest tabular-nums" aria-label={`Code ${fingerprint.split('').join(' ')}`}>
          {fingerprint.slice(0, 4)} {fingerprint.slice(4, 8)} {fingerprint.slice(8)}
        </p>
        <p className="text-text-muted">This screen moves on by itself once approved.</p>
      </Screen>
    );
  return (
    <Screen title="Set up this tablet">
      <form
        className="flex flex-col gap-4"
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            setFingerprint(await enroll(p.db, p.net, label.trim()));
            setStatus('pending');
          } catch (err) {
            setError(err instanceof ApiError ? `The ward server refused this (${err.code}).` : copy.needsServer);
          }
        }}
      >
        <Field label="Tablet name" hint="For example: Bay A tablet 2" value={label} onChange={setLabel} maxLength={40} error={error} autoFocus />
        <Button type="submit" variant="primary" wide disabled={!label.trim()}>
          Ask to join the ward board
        </Button>
      </form>
    </Screen>
  );
}

export const StartingScreen = () => <Screen title={copy.starting}>{null}</Screen>;

type DemoRole = 'nurse' | 'charge' | 'admin';
const TRY_AS_KEY = 'wdb-demo-try-as';
/** The role a visitor tapped when the recovery reload below began, so the tap still counts afterwards. Per tab. */
const rememberTryAs = (role: DemoRole) => {
  try {
    sessionStorage.setItem(TRY_AS_KEY, role);
  } catch {
    // storage blocked (private mode): the visitor taps again, as before
  }
};
const takeTryAs = (): DemoRole | null => {
  try {
    const r = sessionStorage.getItem(TRY_AS_KEY);
    sessionStorage.removeItem(TRY_AS_KEY);
    return r === 'nurse' || r === 'charge' || r === 'admin' ? r : null;
  } catch {
    return null;
  }
};

/** FR-17 demo only: what to tell the visitor. After the nightly reset it reloads instead, which enrolls this tablet again. */
async function demoFailure(db: WdbDb, e: unknown, role?: DemoRole): Promise<string | undefined> {
  if (await forgetDemoTablet(db, e)) {
    if (role) rememberTryAs(role);
    location.reload();
    return undefined;
  }
  if (e instanceof TypeError) return copy.demoOffline; // fetch: no network, or the Go offline switch
  if (!(e instanceof ApiError)) return copy.demoSignInFailed;
  if (e.code === 'DEVICE_SIG_INVALID') return copy.demoUnknownTablet;
  if (e.status === 429 && e.retryAfterMs) return copy.demoBusy(Math.ceil(e.retryAfterMs / 60_000));
  return copy.demoSignInFailed;
}

/** FR-17 demo first run: enrolls by itself, with no tablet name, code or admin. */
export function DemoSetupScreen(p: { db: WdbDb; net: Net; branding: Branding; onReady: () => void }) {
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const running = useRef(false); // React runs effects twice in development; two enrolments would clash
  const start = async () => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      await enrollDemo(p.db, p.net, p.branding);
      p.onReady();
    } catch (e) {
      setError(await demoFailure(p.db, e));
    }
    running.current = false;
    setBusy(false);
  };
  useEffect(() => void start(), []);
  if (!error) return <StartingScreen />;
  return (
    <Screen title={copy.demoFailedTitle}>
      <p role="alert">{error}</p>
      <Button variant="primary" wide onClick={start}>
        {busy ? copy.starting : copy.tryAgain}
      </Button>
    </Screen>
  );
}

/** FR-17 demo: one tap signs in as a role, without a PIN. */
function TryAs(p: { db: WdbDb; net: Net; onSignedIn: () => void }) {
  const [signing, setSigning] = useState<DemoRole | null>(null);
  const busy = signing !== null;
  const [error, setError] = useState<string>();
  const signInAs = async (role: DemoRole, auto = false) => {
    if (busy) return; // not `disabled`, which would drop keyboard focus
    setSigning(role);
    setError(undefined);
    try {
      await demoSignIn(p.db, p.net, role);
      p.onSignedIn();
    } catch (e) {
      // The automatic attempt never stores the role again, so a second recovery reload cannot repeat itself.
      setError(await demoFailure(p.db, e, auto ? undefined : role));
    }
    setSigning(null);
  };
  // After the nightly reset the first tap reloads to enrol again (demoFailure); finish that tap's sign-in here.
  useEffect(() => {
    const role = takeTryAs();
    if (role) void signInAs(role, true);
  }, []);
  return (
    <fieldset aria-busy={busy} className={`flex flex-col gap-2 ${busy ? 'opacity-50' : ''}`}>
      <legend className="mb-2 font-semibold">{copy.tryDemo}</legend>
      <LiveRegion message={signing ? copy.signingInAs[signing] : ''} />
      {(['nurse', 'charge', 'admin'] as const).map((role) => (
        <Button key={role} variant="primary" wide onClick={() => signInAs(role)}>
          {copy.tryAs[role]}
        </Button>
      ))}
      {error && (
        <p role="alert" className="font-semibold text-status-error">
          {error}
        </p>
      )}
    </fieldset>
  );
}

/** Online sign-in when the ward server answers; otherwise the offline PIN verifier (SEC-7). */
export async function signInAnywhere(db: WdbDb, net: Net, staffId: string, pin: string): Promise<string | null> {
  try {
    const s = await signIn(db, net, staffId, pin);
    await saveCred(db, s, pin);
    return null;
  } catch (e) {
    if (e instanceof ApiError) {
      if (e.code === 'ACCOUNT_LOCKED') return copy.locked;
      if (e.code === 'SIGNIN_PAUSED') return copy.paused;
      if (e.code === 'DEVICE_REVOKED') return copy.revoked;
      // The server is up but cannot verify this tablet; an offline sign-in would be signed out again at once.
      if (e.code === 'DEVICE_SIG_INVALID') return copy.deviceSigInvalid;
      // The server did not check the PIN (a proxy in front of a stopped server, or its database is down): offline check.
      if (e.status < 500 && !e.code.startsWith('HTTP_')) return copy.wrongPinOnline;
    }
  }
  const r = await checkOffline(db, staffId, pin, Date.now());
  if (r.ok) {
    const c = await db.creds.get(staffId);
    await db.session.put({ id: 'current', staffId, role: r.role, expiresAt: c?.exp ?? new Date().toISOString() });
    return null;
  }
  if (r.reason === 'WRONG_PIN') return copy.wrongPin(r.triesLeft);
  if (r.reason === 'WIPED') return copy.offlineWiped;
  return copy.noOfflineCred;
}

export function SignInScreen(p: { db: WdbDb; net: Net; message?: string | undefined; demo?: boolean | undefined; onSignedIn: () => void }) {
  const [known, setKnown] = useState<Cred[]>([]);
  const [staffId, setStaffId] = useState('');
  const [error, setError] = useState<string>();
  useEffect(() => {
    void p.db.creds.toArray().then(setKnown);
  }, [p.db]);
  const valid = /^S-[0-9]{4}$/.test(staffId);
  return (
    <Screen title="Sign in">
      {p.message && <Banner tone="warn">{p.message}</Banner>}
      {p.demo && <TryAs db={p.db} net={p.net} onSignedIn={p.onSignedIn} />}
      {known.length > 0 && (
        <fieldset className="flex flex-wrap gap-2">
          <legend className="mb-2 font-semibold">Signed in on this tablet recently</legend>
          {known.map((c) => (
            <Button key={c.staffId} variant={staffId === c.staffId ? 'primary' : 'secondary'} onClick={() => setStaffId(c.staffId)}>
              {c.staffId}
            </Button>
          ))}
        </fieldset>
      )}
      <Field label="Staff ID" hint="For example: S-0003" value={staffId} onChange={(v) => setStaffId(v.toUpperCase().trim())} maxLength={6} />
      <PinPad
        submitLabel="Sign in"
        error={error}
        onSubmit={async (pin) => {
          if (!valid) return setError('Enter a staff ID like S-0003.');
          const err = await signInAnywhere(p.db, p.net, staffId, pin);
          setError(err ?? undefined);
          if (!err) p.onSignedIn();
        }}
      />
    </Screen>
  );
}

/** Idle lock (§9.4.3): the signed-in staff member's PIN unlocks, checked on the device. */
export function LockScreen(p: { db: WdbDb; staffId: string; onUnlock: () => void; onSwitchUser: () => void }) {
  const [error, setError] = useState<string>();
  return (
    <Screen title="Locked">
      <p>
        Signed in as <strong>{p.staffId}</strong>. Enter your PIN to continue.
      </p>
      <PinPad
        submitLabel="Unlock"
        error={error}
        onSubmit={async (pin) => {
          const r = await checkOffline(p.db, p.staffId, pin, Date.now());
          if (r.ok) return p.onUnlock();
          if (r.reason === 'WRONG_PIN') return setError(copy.wrongPin(r.triesLeft));
          p.onSwitchUser(); // expired or wiped: a full sign-in is needed
        }}
      />
      <Button onClick={p.onSwitchUser}>Switch user</Button>
    </Screen>
  );
}
