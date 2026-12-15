import { describe, expect, it, vi } from 'vitest';
vi.mock('../db', () => ({ prisma: {} }));
import { KEEP_CANDIDATES, PEOPLE_MAX, knownPeople, peopleMatching, searchPeople, type FindPeople, type PersonRow } from './userSearch';

const row = (over: Partial<PersonRow> & { id: string }): PersonRow => ({
  googleEmail: `${over.id}@x.test`, displayName: over.id, unixUsername: over.id, lastSeenAt: null, ...over,
});

describe('peopleMatching', () => {
  it('needs two characters, and never lists the caller', () => {
    const rows = [row({ id: 'gus' }), row({ id: 'me', googleEmail: 'gus.me@x.test' })];
    expect(peopleMatching(rows, 'g', 'me')).toEqual([]);
    expect(peopleMatching(rows, ' gu ', 'me')).toEqual([{ email: 'gus@x.test', displayName: 'gus' }]);
  });

  it('matches email, any word of the name and the username by prefix only', () => {
    const rows = [
      row({ id: 'a', googleEmail: 'ada@x.test', displayName: 'Ada Lovelace' }),
      row({ id: 'b', googleEmail: 'bob@x.test', displayName: 'Bob Love' }),
      row({ id: 'c', googleEmail: 'cleo@x.test', displayName: 'Cleo', unixUsername: 'lovec' }),
      row({ id: 'd', googleEmail: 'glove@x.test', displayName: 'Dee Glover' }),
    ];
    expect(peopleMatching(rows, 'LOVE', 'nobody').map(p => p.email).sort()).toEqual(['ada@x.test', 'bob@x.test', 'cleo@x.test']);
    expect(peopleMatching(rows, 'x.test', 'nobody')).toEqual([]);
  });

  it('puts the exact email first, then email prefixes, then names; recently seen first within each', () => {
    const seen = (d: string) => new Date(d);
    const rows = [
      row({ id: 'n1', googleEmail: 'zed@x.test', displayName: 'Sam Old', lastSeenAt: seen('2026-01-01') }),
      row({ id: 'n2', googleEmail: 'yan@x.test', displayName: 'Sam New', lastSeenAt: seen('2026-10-01') }),
      row({ id: 'e1', googleEmail: 'sam.b@x.test', lastSeenAt: null }),
      row({ id: 'e2', googleEmail: 'sam.a@x.test', lastSeenAt: null }),
      row({ id: 'e3', googleEmail: 'sam.c@x.test', lastSeenAt: seen('2026-05-01') }),
      row({ id: 'x', googleEmail: 'sam@x.test' }),
    ];
    expect(peopleMatching(rows, 'sam', 'nobody').map(p => p.email)).toEqual([
      'sam.c@x.test', 'sam.a@x.test', 'sam.b@x.test', 'sam@x.test', 'yan@x.test', 'zed@x.test',
    ]);
    // The whole email beats a longer one it is a prefix of, however recently that one was seen.
    rows.push(row({ id: 'y', googleEmail: 'sam@x.test.example', lastSeenAt: seen('2026-10-20') }));
    expect(peopleMatching(rows, 'Sam@x.test', 'nobody').map(p => p.email)).toEqual(['sam@x.test', 'sam@x.test.example']);
  });

  it('returns at most PEOPLE_MAX, with only email and name', () => {
    const rows = Array.from({ length: 20 }, (_, i) => row({ id: `kim${i}` }));
    const found = peopleMatching(rows, 'kim', 'nobody');
    expect(found).toHaveLength(PEOPLE_MAX);
    expect(Object.keys(found[0]).sort()).toEqual(['displayName', 'email']);
  });

  it('decides on the text, not ILIKE: `_` and `%` are not wildcards here', () => {
    const rows = [row({ id: 'a', googleEmail: 'ab@x.test' }), row({ id: 'b', googleEmail: 'a_b@x.test' })];
    expect(peopleMatching(rows, 'a_', 'nobody').map(p => p.email)).toEqual(['a_b@x.test']);
    expect(peopleMatching(rows, 'a%', 'nobody')).toEqual([]);
  });
});

describe('searchPeople', () => {
  it('asks once per rank, so 50 newer name matches cannot push out the exact email', async () => {
    const names = Array.from({ length: 50 }, (_, i) => row({ id: `n${i}`, googleEmail: `n${i}@x.test`, displayName: `sam@x.test fan ${i}`, lastSeenAt: new Date(2026, 9, 1, 0, i) }));
    const exact = row({ id: 'old', googleEmail: 'sam@x.test', displayName: 'Sam', lastSeenAt: new Date(2020, 0, 1) });
    const asked: { where: unknown; take: number }[] = [];
    const find: FindPeople = async (where, take) => {
      asked.push({ where, take });
      const w = where as { googleEmail?: { equals?: string; startsWith?: string } };
      if (w.googleEmail?.equals) return [exact];
      if (w.googleEmail?.startsWith) return [exact];
      return names.slice(0, take);
    };
    const found = await searchPeople(' sam@x.test ', 'me', find);
    expect(found[0]).toEqual({ email: 'sam@x.test', displayName: 'Sam' });
    expect(found).toHaveLength(PEOPLE_MAX);
    expect(asked).toHaveLength(3);
    for (const { where } of asked) expect(where).toMatchObject({ id: { not: 'me' } });
    expect(asked.map(a => a.take)).toEqual([PEOPLE_MAX, 50, 50]);
  });

  it('asks nothing under two characters', async () => {
    const find = vi.fn();
    expect(await searchPeople(' s ', 'me', find)).toEqual([]);
    expect(find).not.toHaveBeenCalled();
  });

  it('keeps only the people `keep` keeps, best first, still up to PEOPLE_MAX', async () => {
    const rows = Array.from({ length: 20 }, (_, i) => row({ id: `s${i}`, googleEmail: `sam${String(i).padStart(2, '0')}@x.test` }));
    const find: FindPeople = async () => rows;
    const keep = vi.fn(async (r: PersonRow) => Number(r.id.slice(1)) % 2 === 1);
    const found = await searchPeople('sam', 'me', find, keep);
    expect(found.map(p => p.email)).toEqual(['sam01', 'sam03', 'sam05', 'sam07', 'sam09', 'sam11', 'sam13', 'sam15'].map(e => `${e}@x.test`));
    // It stops once it has enough.
    expect(keep).toHaveBeenCalledTimes(16);
  });
});

describe('searchPeople with keep', () => {
  it('reads far past 50 per rank, so 50 newer people it drops cannot hide one it keeps (Devin, Bugbot, #2839)', async () => {
    const off = Array.from({ length: 50 }, (_, i) => row({ id: `off${i}`, googleEmail: `o${i}@x.test`, displayName: `Sam Off ${i}`, lastSeenAt: new Date(2026, 9, 1, 0, i) }));
    const sasha = row({ id: 'on', googleEmail: 'sasha@x.test', displayName: 'Sam Sasha', lastSeenAt: new Date(2020, 0, 1) });
    const takes: number[] = [];
    const find: FindPeople = async (where, take) => {
      takes.push(take);
      const w = where as { googleEmail?: unknown };
      return w.googleEmail ? [] : [...off, sasha].slice(0, take);
    };
    const keep = async (r: PersonRow) => r.id === 'on';
    expect(await searchPeople('sam', 'me', find, keep)).toEqual([{ email: 'sasha@x.test', displayName: 'Sam Sasha' }]);
    expect(takes).toEqual([PEOPLE_MAX, KEEP_CANDIDATES, KEEP_CANDIDATES]);
    // Without one, the plain search keeps its 50.
    takes.length = 0;
    await searchPeople('sam', 'me', find);
    expect(takes).toEqual([PEOPLE_MAX, 50, 50]);
  });
});

describe('knownPeople', () => {
  const find = (rows: PersonRow[]): FindPeople => async () => rows;
  const all = [
    row({ id: 'a', googleEmail: 'ada@x.test', displayName: 'Ada' }),
    row({ id: 'b', googleEmail: 'Bob@x.test', displayName: 'Bob' }),
    row({ id: 'c', googleEmail: 'cy@x.test', displayName: 'Cy' }),
    row({ id: 'd1', googleEmail: 'Dee@x.test' }),
    row({ id: 'd2', googleEmail: 'dEE@x.test' }),
  ];

  it('answers the accounts the addresses name that keep keeps, in the order given', async () => {
    const keep = async (r: PersonRow) => r.id !== 'c';
    expect(await knownPeople(['cy@x.test', 'bob@x.test', 'nobody@x.test', 'ada@x.test'], 'me', keep, find(all)))
      .toEqual([{ email: 'Bob@x.test', displayName: 'Bob' }, { email: 'ada@x.test', displayName: 'Ada' }]);
  });

  it('names an account as an invite does: exact, else the only one without casing; never the caller', async () => {
    const keep = async () => true;
    expect((await knownPeople(['dee@x.test'], 'me', keep, find(all)))).toEqual([]);
    expect((await knownPeople(['dEE@x.test'], 'me', keep, find(all))).map(p => p.email)).toEqual(['dEE@x.test']);
    expect(await knownPeople(['ada@x.test'], 'a', keep, find(all))).toEqual([]);
  });

  it('asks nothing for no addresses', async () => {
    const f = vi.fn();
    expect(await knownPeople([], 'me', async () => true, f)).toEqual([]);
    expect(f).not.toHaveBeenCalled();
  });
});
