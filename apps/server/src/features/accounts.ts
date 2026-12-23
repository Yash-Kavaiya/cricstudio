import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccountStudio, AccountUser, TeamMember } from '@cricstudio/shared';
import { perMinute } from '../http';
import { decrypt, encrypt, hashToken, newId, newToken, serverKey, tokenMatches } from '../store/crypto';
import type { MemberRecord, Repo, StudioRecord, UserRecord } from '../store/repo';
import type { StudioManager } from '../studio/manager';

const SESSION_MS = 90 * 86_400_000;
const INVITE_MS = 7 * 86_400_000;

const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((ok, fail) => scrypt(password.normalize('NFKC'), salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? fail(e) : ok(k))));

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return `s1$${salt.toString('base64')}$${(await derive(password, salt)).toString('base64')}`;
}

export async function checkPassword(password: string, stored: string) {
  const [, salt = '', hash = ''] = stored.split('$');
  const want = Buffer.from(hash, 'base64');
  const got = await derive(password, Buffer.from(salt, 'base64'));
  return want.length === got.length && timingSafeEqual(want, got);
}

/** 7-day team invitation. Tied to the current host key, so replacing the keys also cancels it. */
const inviteSig = (s: Pick<StudioRecord, 'id' | 'hostTokenHash'>, exp: number) => createHmac('sha256', serverKey()).update(`team|${s.id}|${exp}|${s.hostTokenHash}`).digest('base64url');
export const teamInvite = (s: StudioRecord, now = Date.now()) => `${now + INVITE_MS}.${inviteSig(s, now + INVITE_MS)}`;
export function inviteValid(s: StudioRecord, token: unknown, now = Date.now()) {
  const [exp = '', sig = ''] = String(token ?? '').split('.');
  const want = inviteSig(s, Number(exp));
  return Number(exp) > now && sig.length === want.length && timingSafeEqual(Buffer.from(sig), Buffer.from(want));
}

const oops = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const publicUser = (u: UserRecord): AccountUser => ({ id: u.id, email: u.email, name: u.name });
const recoveryCode = () => randomBytes(10).toString('hex').toUpperCase().match(/.{5}/g)!.join('-');
const normalCode = (c: unknown) => String(c ?? '').toUpperCase().replace(/[^0-9A-F]/g, '');

interface Keys {
  hostToken: string;
  programToken: string;
}

export function registerAccounts(app: FastifyInstance, repo: Repo, studios: StudioManager) {
  const byIp = perMinute(15);
  const byEmail = perMinute(8);
  // checked even when the email is unknown, so response time doesn't reveal who has an account
  const decoy = hashPassword(newToken());

  const creds = (req: FastifyRequest) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const email = String(b.email ?? '').trim().toLowerCase();
    if (!/^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 200) throw oops(400, 'Enter a valid email address');
    if (!byIp(req.ip) || !byEmail(email)) throw oops(429, 'Too many attempts. Wait a minute and try again.');
    return { email, password: String(b.password ?? ''), body: b };
  };
  const strong = (p: string) => {
    if (p.length < 8 || p.length > 200) throw oops(400, 'Use a password with at least 8 characters');
  };
  const open = async (u: UserRecord) => {
    const session = newToken();
    await repo.createSession(hashToken(session), u.id, Date.now() + SESSION_MS);
    return { session, user: publicUser(u) };
  };
  const sessionOf = (req: FastifyRequest) => String(req.headers['x-session'] ?? '');
  const me = async (req: FastifyRequest): Promise<UserRecord> => {
    const s = sessionOf(req);
    const userId = s ? await repo.getSession(hashToken(s), Date.now()) : null;
    const u = userId ? await repo.getUser(userId) : null;
    if (!u) throw oops(401, 'Sign in again');
    return u;
  };
  const keysOf = (m: MemberRecord) => JSON.parse(decrypt(m.keysEnc)) as Keys;
  const toStudio = (s: StudioRecord, m: MemberRecord): AccountStudio => ({ id: s.id, name: s.name, matchKey: s.matchKey, createdAt: s.createdAt, ...keysOf(m), guestToken: `${s.id}.${decrypt(s.guestTokenEnc)}`, role: m.role });
  const membership = async (studioId: string, userId: string, owner = false) => {
    const [s, m] = await Promise.all([repo.getStudio(studioId), repo.getMember(studioId, userId)]);
    if (!s || !m) throw oops(404, 'This studio is not in your account');
    if (owner && m.role !== 'owner') throw oops(403, 'Only the owner can change the team');
    return { s, m };
  };

  app.post('/api/account/register', async (req) => {
    const { email, password, body } = creds(req);
    strong(password);
    const code = recoveryCode();
    const u: UserRecord = {
      id: newId() + newId(),
      email,
      name: String(body.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 40) || email.split('@')[0],
      passHash: await hashPassword(password),
      recoveryHash: hashToken(normalCode(code)),
      createdAt: Date.now(),
    };
    if (!(await repo.createUser(u))) throw oops(409, 'This email already has an account. Sign in instead.');
    return { ...(await open(u)), recoveryCode: code };
  });

  app.post('/api/account/login', async (req) => {
    const { email, password } = creds(req);
    const u = await repo.getUserByEmail(email);
    const ok = await checkPassword(password.slice(0, 200), u?.passHash ?? (await decoy));
    if (!u || !ok) throw oops(401, 'Wrong email or password');
    return open(u);
  });

  /** no email is sent by this server, so a forgotten password is reset with the code shown at sign-up */
  app.post('/api/account/reset', async (req) => {
    const { email, password, body } = creds(req);
    strong(password);
    const u = await repo.getUserByEmail(email);
    if (!u || !tokenMatches(normalCode(body.code), u.recoveryHash)) throw oops(401, 'That email and recovery code do not match');
    const code = recoveryCode();
    await repo.updateUser(u.id, { passHash: await hashPassword(password), recoveryHash: hashToken(normalCode(code)) });
    await repo.deleteUserSessions(u.id);
    return { ...(await open(u)), recoveryCode: code };
  });

  app.post('/api/account/logout', async (req) => {
    const s = sessionOf(req);
    if (s) await repo.deleteSession(hashToken(s));
    return { ok: true };
  });

  app.get('/api/account', async (req) => {
    const u = await me(req);
    const list = await Promise.all(
      (await repo.listMemberships(u.id)).map(async (m) => {
        const s = await repo.getStudio(m.studioId);
        try {
          return s ? toStudio(s, m) : null;
        } catch {
          return null; // server secret changed since it was saved
        }
      }),
    );
    return { user: publicUser(u), studios: list.filter((x) => x !== null).sort((a, b) => b.createdAt - a.createdAt) };
  });

  /** keep a studio this browser already controls in the account */
  app.post<{ Body: { id?: string } & Partial<Keys> }>('/api/account/studios', async (req) => {
    const u = await me(req);
    const { id = '', hostToken = '', programToken = '' } = req.body ?? {};
    const s = await repo.getStudio(String(id));
    if (!s || !tokenMatches(String(hostToken), s.hostTokenHash) || !tokenMatches(String(programToken), s.programTokenHash)) throw oops(403, 'This browser no longer has access to that studio');
    if (await repo.getMember(s.id, u.id)) return { ok: true };
    if ((await repo.listMembers(s.id)).some((m) => m.role === 'owner')) throw oops(409, 'Another account owns this studio. Ask its owner for a team invite.');
    await repo.putMember({ studioId: s.id, userId: u.id, role: 'owner', keysEnc: encrypt(JSON.stringify({ hostToken, programToken })), createdAt: Date.now() });
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>('/api/account/studios/:id', async (req) => {
    const u = await me(req);
    const { m } = await membership(req.params.id, u.id);
    if (m.role === 'owner' && (await repo.listMembers(req.params.id)).length > 1) throw oops(409, 'Remove the other people from the team first');
    await repo.deleteMember(req.params.id, u.id);
    return { ok: true };
  });

  /* ---- team ---- */

  app.get<{ Params: { id: string } }>('/api/studios/:id/team', async (req) => {
    const u = await me(req);
    const { m } = await membership(req.params.id, u.id);
    const members: TeamMember[] = [];
    for (const x of await repo.listMembers(req.params.id)) {
      const p = await repo.getUser(x.userId);
      if (p) members.push({ userId: p.id, email: p.email, name: p.name, role: x.role });
    }
    return { role: m.role, members };
  });

  app.post<{ Params: { id: string } }>('/api/studios/:id/team/invite', async (req) => {
    const { s } = await membership(req.params.id, (await me(req)).id, true);
    return { token: teamInvite(s) };
  });

  app.post<{ Params: { id: string }; Body: { token?: string } }>('/api/studios/:id/team/join', async (req) => {
    const u = await me(req);
    const s = await repo.getStudio(req.params.id);
    if (!s || !inviteValid(s, req.body?.token)) throw oops(403, 'This invitation has expired. Ask for a new one.');
    const mine = await repo.getMember(s.id, u.id);
    if (mine) return { studio: toStudio(s, mine) };
    const owner = (await repo.listMembers(s.id)).find((m) => m.role === 'owner');
    if (!owner) throw oops(409, 'This studio has no owner any more');
    const m: MemberRecord = { studioId: s.id, userId: u.id, role: 'producer', keysEnc: encrypt(JSON.stringify(keysOf(owner))), createdAt: Date.now() };
    await repo.putMember(m);
    return { studio: toStudio(s, m) };
  });

  /** The removed person has seen the studio's keys, so removing them replaces every key and link. */
  app.delete<{ Params: { id: string; userId: string } }>('/api/studios/:id/team/:userId', async (req) => {
    const u = await me(req);
    const { s, m } = await membership(req.params.id, u.id, true);
    if (req.params.userId === u.id) throw oops(400, 'You are the owner');
    if (!(await repo.getMember(s.id, req.params.userId))) throw oops(404, 'That person is not on the team');
    const room = await studios.load(s.id);
    if (room?.keepAlive || room?.state.wantLive) throw oops(409, 'End the broadcast first: removing someone replaces the studio links');
    const keys: Keys = { hostToken: newToken(), programToken: newToken() };
    const guest = newToken();
    const patch = { hostTokenHash: hashToken(keys.hostToken), programTokenHash: hashToken(keys.programToken), guestTokenHash: hashToken(guest), guestTokenEnc: encrypt(guest) };
    await repo.updateStudio(s.id, patch);
    room?.replaceKeys(patch);
    const stay = (await repo.listMembers(s.id)).filter((x) => x.userId !== req.params.userId);
    for (const x of stay) await repo.putMember({ ...x, keysEnc: encrypt(JSON.stringify(keys)) });
    // last, so that a failure above leaves them listed and the owner can try again
    await repo.deleteMember(s.id, req.params.userId);
    return { studio: toStudio({ ...s, ...patch }, { ...m, keysEnc: encrypt(JSON.stringify(keys)) }) };
  });
}
