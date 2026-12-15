import { prisma } from '../db';

/**
 * Finding a termag user by what someone types into an email field: the share
 * dialog's and the space dialog's person picker (`GET /api/users/search`).
 * Prefix matches only, at most PEOPLE_MAX of them, and nothing beyond what the
 * caller would type anyway (email and name): everyone signed in sits behind
 * Okta, so the directory is not secret, but it is not handed out wholesale.
 */
export const PEOPLE_MIN_QUERY = 2;
export const PEOPLE_MAX_QUERY = 100;
export const PEOPLE_MAX = 8;
/** Rows each rank's query narrows to before peopleMatching decides; ILIKE's `_` and `%` can over-match. */
const CANDIDATES = 50;
/**
 * The same with a `keep` (a chat invite's): so many better-ranked people `keep` drops can't crowd out one it keeps
 * (Devin, Bugbot, #2839). termag has a few hundred accounts, so this is every match in practice; past it, the
 * least recently seen of a rank are never read, a documented limit. `keep` reads stop once PEOPLE_MAX are kept.
 */
export const KEEP_CANDIDATES = 1000;

export interface PersonRow {
  id: string;
  googleEmail: string;
  displayName: string;
  unixUsername: string;
  lastSeenAt: Date | null;
  // The rest of a flag user context (services/featureFlags.ts), so a `keep` can read a flag for them.
  defaultAgentProvider?: string;
  earlyAccess?: string[];
  earlyAccessOff?: string[];
}

/**
 * Which of the people found may be offered, read one at a time, best first, until PEOPLE_MAX are kept: the chat
 * Invite dialog's people multiplayer is on for. Without one, everyone found is.
 */
export type KeepPerson = (row: PersonRow) => Promise<boolean>;

export interface Person {
  email: string;
  displayName: string;
}

/** 0 the email itself, 1 an email prefix, 2 a name (any word) or username prefix; null no match. */
function rankOf(row: PersonRow, q: string): number | null {
  const email = row.googleEmail.toLowerCase();
  if (email === q) return 0;
  if (email.startsWith(q)) return 1;
  const name = row.displayName.toLowerCase();
  if (name.startsWith(q) || name.split(/\s+/).some(word => word.startsWith(q))) return 2;
  if (row.unixUsername.toLowerCase().startsWith(q)) return 2;
  return null;
}

/**
 * Of `rows`, the ones `query` matches, best first: the exact email, then email
 * prefixes, then name or username prefixes; within each, the most recently
 * seen first (never seen last), then by email. `selfId` is left out.
 */
export function peopleMatching(rows: PersonRow[], query: string, selfId: string): Person[] {
  return rankedRows(rows, query, selfId).slice(0, PEOPLE_MAX).map(personOf);
}

/** peopleMatching's order, every match. */
function rankedRows(rows: PersonRow[], query: string, selfId: string): PersonRow[] {
  const q = query.trim().toLowerCase();
  if (q.length < PEOPLE_MIN_QUERY) return [];
  return rows
    .filter(row => row.id !== selfId)
    .map(row => ({ row, rank: rankOf(row, q) }))
    .filter((r): r is { row: PersonRow; rank: number } => r.rank !== null)
    .sort((a, b) => a.rank - b.rank
      || (b.row.lastSeenAt?.getTime() ?? 0) - (a.row.lastSeenAt?.getTime() ?? 0)
      || a.row.googleEmail.localeCompare(b.row.googleEmail))
    .map(({ row }) => row);
}

function personOf(row: PersonRow): Person {
  return { email: row.googleEmail, displayName: row.displayName };
}

/** The first PEOPLE_MAX of `rows` that `keep` keeps, in order (all of them, up to PEOPLE_MAX, without one). */
async function keptPeople(rows: PersonRow[], keep?: KeepPerson): Promise<Person[]> {
  if (!keep) return rows.slice(0, PEOPLE_MAX).map(personOf);
  const out: Person[] = [];
  for (const row of rows) {
    if (out.length >= PEOPLE_MAX) break;
    if (await keep(row)) out.push(personOf(row));
  }
  return out;
}

type UserWhere = NonNullable<Parameters<typeof prisma.user.findMany>[0]>['where'];
export type FindPeople = (where: UserWhere, take: number) => Promise<PersonRow[]>;

const findPeople: FindPeople = (where, take) => prisma.user.findMany({
  where,
  select: { id: true, googleEmail: true, displayName: true, unixUsername: true, lastSeenAt: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true },
  orderBy: [{ lastSeenAt: { sort: 'desc', nulls: 'last' } }, { googleEmail: 'asc' }],
  take,
});

/**
 * The database half, one query per rank (the email itself, email prefixes,
 * then names and usernames), each capped on its own: a cap shared by all of
 * them would be filled by the most recently seen, and newer name matches
 * could push out the exact email. Prisma's insensitive equals/startsWith/
 * contains is ILIKE, where `_` and `%` are wildcards, so the queries only
 * narrow candidates and peopleMatching decides (the same split as
 * findUserByEmail).
 */
export async function searchPeople(query: string, selfId: string, find: FindPeople = findPeople, keep?: KeepPerson): Promise<Person[]> {
  const q = query.trim();
  if (q.length < PEOPLE_MIN_QUERY) return [];
  const notMe = { id: { not: selfId } };
  const take = keep ? KEEP_CANDIDATES : CANDIDATES;
  const ranks = await Promise.all([
    find({ ...notMe, googleEmail: { equals: q, mode: 'insensitive' } }, PEOPLE_MAX),
    find({ ...notMe, googleEmail: { startsWith: q, mode: 'insensitive' } }, take),
    find({
      ...notMe,
      OR: [
        { displayName: { startsWith: q, mode: 'insensitive' } },
        { displayName: { contains: ` ${q}`, mode: 'insensitive' } },
        { unixUsername: { startsWith: q, mode: 'insensitive' } },
      ],
    }, take),
  ]);
  const byId = new Map<string, PersonRow>();
  for (const row of ranks.flat()) byId.set(row.id, row);
  return keptPeople(rankedRows([...byId.values()], q, selfId), keep);
}

/** At most this many addresses in one knownPeople ask (the browser keeps 10 recent people). */
export const KNOWN_PEOPLE_MAX = 20;

/**
 * Of the addresses the browser remembers (utils/recentPeople.ts), the termag accounts they name that `keep` keeps,
 * in the order given, never the caller: so the Invite dialog offers a recent person only while they may be invited
 *. Each address names its account as an invite does (routes/chatMembers.ts inviteeOf): the one stored
 * exactly as given, else the only one matching without casing.
 */
export async function knownPeople(emails: string[], selfId: string, keep: KeepPerson, find: FindPeople = findPeople): Promise<Person[]> {
  const list = emails.slice(0, KNOWN_PEOPLE_MAX);
  if (!list.length) return [];
  const rows = await find({ id: { not: selfId }, googleEmail: { in: list, mode: 'insensitive' } }, KNOWN_PEOPLE_MAX * 2);
  const out: Person[] = [];
  const seen = new Set<string>();
  for (const email of list) {
    const loose = rows.filter(r => r.googleEmail.toLowerCase() === email.toLowerCase());
    const who = loose.find(r => r.googleEmail === email) ?? (loose.length === 1 ? loose[0] : null);
    if (!who || who.id === selfId || seen.has(who.id)) continue;
    seen.add(who.id);
    if (await keep(who)) out.push(personOf(who));
  }
  return out;
}
