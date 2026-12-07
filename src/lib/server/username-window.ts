// Single username writer protocol shared by application signup, profile changes
// and the identity trigger. Every path takes the same advisory lock before it
// reads, then decides with a clock read after the lock.

export const USERNAME_WRITE_LOCK_KEY = 794212345;

const COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;

export type UsernameErrorCode = 'SAME' | 'RESERVED' | 'COOLDOWN' | 'TAKEN' | 'UNAVAILABLE';

export class UsernameError extends Error {
  constructor(readonly code: UsernameErrorCode, readonly until?: string) {
    super(code);
    this.name = 'UsernameError';
  }
}

export interface Queryable {
  query(sql: string, params?: any[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

interface HistoryRow {
  user_id: string;
  reserved_until: string | Date | null;
  reclaimed_at: string | Date | null;
  superseded_at: string | Date | null;
}

const time = (value: unknown): number => (value ? new Date(value as any).getTime() : 0);

async function lockAndClock(client: Queryable): Promise<string | Date> {
  await client.query(`SET LOCAL lock_timeout = '3s'`);
  await client.query('SELECT pg_advisory_xact_lock($1)', [USERNAME_WRITE_LOCK_KEY]);
  const { rows } = await client.query('SELECT clock_timestamp() AS at');
  return rows[0].at as string | Date;
}

/** Returns true when the caller is recovering their own still-open reservation. */
async function decide(
  client: Queryable,
  userId: string,
  newHandle: string,
  at: string | Date
): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT user_id, reserved_until, reclaimed_at, superseded_at
       FROM public.member_username_history
      WHERE old_username=$1`,
    [newHandle]
  );
  const history = rows[0] as HistoryRow | undefined;
  const last = (
    await client.query(
      `SELECT max(changed_at) AS last_change FROM public.member_username_changes WHERE user_id=$1 AND recovery = false`,
      [userId]
    )
  ).rows[0]?.last_change as string | Date | null | undefined;

  const atMs = time(at);
  const reservedMs = time(history?.reserved_until);
  const ownLive = Boolean(
    history && history.user_id === userId && !history.reclaimed_at && !history.superseded_at && reservedMs > atMs
  );
  const otherLive = Boolean(history && history.user_id !== userId && !history.superseded_at && reservedMs > atMs);

  if (otherLive) throw new UsernameError('RESERVED', new Date(reservedMs).toISOString());
  if (!ownLive && last && time(last) > atMs - COOLDOWN_MS) {
    throw new UsernameError('COOLDOWN', new Date(time(last) + COOLDOWN_MS).toISOString());
  }
  return ownLive;
}

// A third party taking the handle voids the historical guarantee for that name.
async function supersede(client: Queryable, handle: string, userId: string, at: string | Date) {
  await client.query(
    `UPDATE public.member_username_history
        SET superseded_at=$1
      WHERE old_username=$2 AND user_id<>$3 AND superseded_at IS NULL`,
    [at, handle, userId]
  );
}

async function consume(client: Queryable, handle: string, userId: string, at: string | Date) {
  await client.query(
    `UPDATE public.member_username_history
        SET reclaimed_at=$1
      WHERE old_username=$2 AND user_id=$3 AND reclaimed_at IS NULL`,
    [at, handle, userId]
  );
}

// The handle being left is reserved to its owner for 72h. A recovery also marks
// that row as consumed, so an immediate ping-pong cannot reuse the exception.
async function recordLeaving(
  client: Queryable,
  oldHandle: string,
  userId: string,
  at: string | Date,
  consumed: boolean
) {
  await client.query(
    `INSERT INTO public.member_username_history
       (old_username, user_id, changed_at, reserved_until, reclaimed_at, superseded_at)
     VALUES ($1, $2, $3, $3::timestamptz + interval '72 hours', $4, NULL)
     ON CONFLICT (old_username) DO UPDATE SET
       user_id = EXCLUDED.user_id,
       changed_at = EXCLUDED.changed_at,
       reserved_until = EXCLUDED.reserved_until,
       reclaimed_at = EXCLUDED.reclaimed_at,
       superseded_at = NULL`,
    [oldHandle, userId, at, consumed ? at : null]
  );
}

async function recordChange(
  client: Queryable,
  userId: string,
  oldHandle: string,
  newHandle: string,
  at: string | Date,
  recovery: boolean
) {
  await client.query(
    `INSERT INTO public.member_username_changes (user_id, old_username, new_username, changed_at, recovery)
     VALUES ($1,$2,$3,$4,$5)`,
    [userId, oldHandle, newHandle, at, recovery]
  );
}

const isUniqueViolation = (err: any) => err?.code === '23505';

export async function claimHandleForChange(
  client: Queryable,
  { userId, newHandle }: { userId: string; newHandle: string }
): Promise<{ username: string }> {
  const handle = String(newHandle).trim().toLowerCase();
  const at = await lockAndClock(client);

  const current = (
    await client.query('SELECT username FROM public.members WHERE id=$1', [userId])
  ).rows[0]?.username;
  if (current === undefined || current === null) throw new UsernameError('UNAVAILABLE');
  const oldHandle = String(current).trim().toLowerCase();
  if (oldHandle === handle) throw new UsernameError('SAME');

  const recovering = await decide(client, userId, handle, at);
  await supersede(client, handle, userId, at);
  if (recovering) await consume(client, handle, userId, at);
  await recordLeaving(client, oldHandle, userId, at, recovering);
  await recordChange(client, userId, oldHandle, handle, at, recovering);

  try {
    const updated = await client.query('UPDATE public.members SET username=$1 WHERE id=$2', [handle, userId]);
    if (updated.rowCount === 0) throw new UsernameError('UNAVAILABLE');
  } catch (err) {
    if (err instanceof UsernameError) throw err;
    if (isUniqueViolation(err)) throw new UsernameError('TAKEN');
    throw err;
  }
  return { username: handle };
}

export async function claimHandleForSignup(
  client: Queryable,
  {
    userId,
    handle,
    email,
    password,
    displayName,
    termsVersion,
    privacyVersion
  }: {
    userId: string;
    handle: string;
    email: string;
    password: string;
    displayName: string;
    termsVersion?: string;
    privacyVersion?: string;
  }
): Promise<{ username: string }> {
  const username = String(handle).trim().toLowerCase();
  const at = await lockAndClock(client);

  await decide(client, userId, username, at);
  await supersede(client, username, userId, at);

  try {
    await client.query(
      `INSERT INTO auth.users (id, email, encrypted_password, email_confirmed_at, raw_user_meta_data, raw_app_meta_data)
       VALUES ($1, $2, crypt($3, gen_salt('bf', 10)), NULL, $4::jsonb, $5::jsonb)`,
      [
        userId,
        email,
        password,
        JSON.stringify({ username, display_name: displayName }),
        JSON.stringify({ provider: 'email', providers: ['email'] })
      ]
    );
  } catch (err) {
    // The identity trigger raises 23505 for a taken or reserved handle.
    if (isUniqueViolation(err) && !/email/i.test(String((err as any)?.constraint || (err as any)?.detail || ''))) {
      throw new UsernameError('TAKEN');
    }
    throw err;
  }

  try {
    await client.query(
      `INSERT INTO public.members (id, username, display_name)
       VALUES ($1,$2,$3)
       ON CONFLICT (id) DO UPDATE SET display_name=EXCLUDED.display_name`,
      [userId, username, displayName]
    );
  } catch (err) {
    if (isUniqueViolation(err)) throw new UsernameError('TAKEN');
    throw err;
  }

  await client.query(
    `INSERT INTO public.access_roles (user_id, role, suspended)
     VALUES ($1, 'USER', false)
     ON CONFLICT (user_id) DO NOTHING`,
    [userId]
  );

  if (termsVersion || privacyVersion) {
    // Use savepoint so isolated pre-migration test DBs without the legal columns never abort the signup transaction.
    try {
      await client.query('SAVEPOINT sp_terms_consent');
      await client.query(
        `UPDATE public.members
            SET terms_version = COALESCE($2, terms_version),
                terms_accepted_at = CASE WHEN $2 IS NOT NULL THEN COALESCE(terms_accepted_at, now()) ELSE terms_accepted_at END,
                privacy_version_acknowledged = COALESCE($3, privacy_version_acknowledged),
                privacy_acknowledged_at = CASE WHEN $3 IS NOT NULL THEN COALESCE(privacy_acknowledged_at, now()) ELSE privacy_acknowledged_at END
          WHERE id = $1`,
        [userId, termsVersion ?? null, privacyVersion ?? null]
      );
      await client.query('RELEASE SAVEPOINT sp_terms_consent');
    } catch (err: any) {
      await client.query('ROLLBACK TO SAVEPOINT sp_terms_consent').catch(() => {});
      if (err?.code !== '42703') {
        throw err;
      }
    }
  }
  return { username };
}
