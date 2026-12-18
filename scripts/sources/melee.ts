/**
 * melee.gg backfill — one-off harvest of Lorcana tournament decklists from the
 * window where Ravensburger OP ran on melee (~2024-08 → ~2025-07). This fills
 * the Reign of Jafar era (2025-05-30 → 2025-07-31 slice) that no aggregator
 * covers: dot.gg has no events, TopDeck's Lorcana data starts 2025-11-22.
 *
 * Anonymous retrieval (verified 2026-12-18):
 *   GET  /Tournament/View/{id}          → DecklistEnabled flag + round ids
 *   POST /Standing/GetRoundStandings    → DataTables rows w/ Decklists GUIDs
 *   GET  /Decklist/View/{guid}          → server-rendered card quantities
 *
 * Decklist publication is per-organizer opt-in: disabled events are recorded
 * complete with 0 lists (the gate is permanent — never retried). Coverage is
 * per-player submission, so fields are partial by nature.
 *
 * Event seed: scripts/sources/melee-events-seed.csv — the community index
 * (github.com/jerrylshen/melee.gg-scraper, MIT) verbatim; dates there are
 * partially year-scrambled, decodeSeedDate() repairs the known pattern.
 *
 * Raw HTML caches (.data-cache/melee) are the resume layer; event caches under
 * scripts/training/data/melee/events are the immutable record, mirroring the
 * other source adapters.
 */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type CardIndex,
  normalize,
  readEventCache,
  writeEventCache,
} from './shared';
import { loadSyncState, type SyncState, saveSyncState } from './sync-state';

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const DATA_DIR = path.join(ROOT, 'scripts', 'training', 'data', 'melee');
const DATASET_PATH = path.join(DATA_DIR, '..', 'melee.json');
const SEED_CSV = path.join(ROOT, 'scripts', 'sources', 'melee-events-seed.csv');
const CACHE_DIR = path.join(ROOT, '.data-cache', 'melee');
const VIEW_URL = (id: string) => `https://melee.gg/Tournament/View/${id}`;
const STANDINGS_URL = 'https://melee.gg/Standing/GetRoundStandings';
const DECKLIST_URL = (guid: string) => `https://melee.gg/Decklist/View/${guid}`;
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

export interface MeleeEntry {
  player: string | null;
  standing: number | null;
  winRate: number | null;
  cards: { cardId: number; count: number }[];
  unmatched: string[];
}

export interface MeleeTournament {
  eventId: string;
  name: string;
  date: string;
  playerCount: number;
  topCut: number;
  entries: MeleeEntry[];
}

export interface MeleeDataset {
  source: 'melee';
  fetchedOn: string;
  tournaments: MeleeTournament[];
}

export interface MeleeOptions {
  cards: CardIndex[];
  seedCsvPath?: string;
  dataDir?: string;
  datasetPath?: string;
  cacheDir?: string;
  start: string;
  end: string;
  minPlayers?: number;
  maxEvents?: number;
  maxDecklists?: number;
  sleepMs?: number;
  log?: (line: string) => void;
  fetchImpl?: typeof fetch;
}

// ---------------------------------------------------------------------------
// seed parsing
//

/** repair the community index's scrambled years: the scraper wrote some year
 *  fields digit-rotated ("5202/06/07" = 2025-06-07). Decode by reversal and
 *  keep only results landing in the Lorcana era (2023-2026) — everything else
 *  (e.g. "8202" → 2028) is corrupt source data and the row is dropped. */
export function decodeSeedDate(raw: string): string | null {
  const m = /^(\d{4})\/(\d{2})\/(\d{2})$/.exec(raw.trim());
  if (!m || !m[1] || !m[2] || !m[3]) return null;
  const candidates = [m[1], [...m[1]].reverse().join('')];
  for (const year of candidates) {
    if (/^202[3-6]$/.test(year)) return `${year}-${m[2]}-${m[3]}`;
  }
  return null;
}

export interface SeedEvent {
  id: string;
  date: string;
  playerCount: number;
}

/** decode year-scrambled dates by testing candidates against the live page is
 *  too costly; instead rows whose decoded date is plausible are kept, and the
 *  residual scramble pattern (digit-reversal) is verified by the caller via
 *  decodeSeedDate's Lorcana-era check. */
export async function loadSeedEvents(
  csvPath: string,
  start: string,
  end: string,
  minPlayers: number,
): Promise<SeedEvent[]> {
  const raw = await readFile(csvPath, 'utf8');
  const out = new Map<string, SeedEvent>();
  for (const line of raw.split('\n').slice(1)) {
    const [dateField, urlField, , countField] = line.split(',');
    if (!urlField?.includes('/Tournament/View/')) continue;
    const id = urlField.split('/').pop()!.trim();
    if (!/^\d+$/.test(id)) continue;
    const date = decodeSeedDate(dateField ?? '');
    if (!date || date < start || date > end) continue;
    const playerCount = Number.parseInt(countField ?? '', 10) || 0;
    if (playerCount < minPlayers) continue;
    const prev = out.get(id);
    // duplicates across scrambled/unscrambled rows: keep the first decoded date
    if (!prev) out.set(id, { id, date, playerCount });
  }
  return [...out.values()].sort((a, b) => b.playerCount - a.playerCount);
}

// ---------------------------------------------------------------------------
// melee payloads + parsing (pure, unit-tested)
//

/** DataTables server-side request — melee 500s unless the full column set is sent */
export function standingsPayload(
  roundId: number,
  start = 0,
  length = 4000,
): string {
  const columns = [
    'Rank',
    'Players',
    'Decklists',
    'MatchRecord',
    'GameRecord',
    'Points',
    'TieBreaker1',
    'TieBreaker2',
    'TieBreaker3',
    'OpponentCount',
  ];
  const params = new URLSearchParams();
  params.set('draw', '1');
  params.set('start', String(start));
  params.set('length', String(length));
  params.set('search[value]', '');
  params.set('search[regex]', 'false');
  params.set('order[0][column]', '0');
  params.set('order[0][dir]', 'asc');
  columns.forEach((col, i) => {
    params.set(`columns[${i}][data]`, col);
    params.set(`columns[${i}][name]`, '');
    params.set(`columns[${i}][searchable]`, 'true');
    params.set(`columns[${i}][orderable]`, 'true');
    params.set(`columns[${i}][search][value]`, '');
    params.set(`columns[${i}][search][regex]`, 'false');
  });
  params.set('roundId', String(roundId));
  return params.toString();
}

const decodeEntities = (s: string): string =>
  s
    .replace(/&#xA;|&#10;/gi, ' ')
    .replace(/&#x27;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&amp;/gi, '&');

/** card lines: <span class="decklist-record-quantity">4</span> …
 *  <span class="decklist-record-name">Pawpsicle</span>. Names can carry stray
 *  slashes from organizer imports ("Cursed Merfolk -/ Ursula's Handiwork/")
 *  — no Lorcana name contains '/', so they are stripped. */
export function parseDecklistHtml(
  html: string,
): { name: string; count: number }[] {
  const out: { name: string; count: number }[] = [];
  const re =
    /decklist-record-quantity">(\d+)<[\s\S]{0,200}?decklist-record-name">([^<]+)</g;
  for (const m of html.matchAll(re)) {
    const name = decodeEntities(m[2]!)
      .replace(/\//g, ' ')
      .replace(/\|/g, ' - ')
      .replace(/\s+/g, ' ')
      .trim();
    if (name) out.push({ name, count: Number(m[1]) });
  }
  return out;
}

/** final standings live in the last round's table */
export function extractRoundIds(html: string): number[] {
  const ids: number[] = [];
  for (const m of html.matchAll(/round-selector[^>]*data-id="(\d+)"/g)) {
    ids.push(Number(m[1]));
  }
  return [...new Set(ids)].sort((a, b) => a - b);
}

export function isDecklistEnabled(html: string): boolean {
  const m = /id="DecklistEnabled"[^>]*value="(true|false)"/.exec(html);
  return m?.[1] === 'true';
}

interface StandingsRow {
  Rank?: number;
  Team?: {
    Players?: { DisplayName?: string }[];
    IsActive?: boolean;
  };
  MatchWins?: number;
  MatchLosses?: number;
  MatchDraws?: number;
  Decklists?: { DecklistId?: string; Format?: string }[];
}

/** name → canonical id (newest printing per normalized fullName), plus lookup set */
export function buildNameIndex(cards: CardIndex[]): {
  byName: Map<string, number>;
} {
  const byName = new Map<string, number>();
  const setOf = new Map<number, number>();
  for (const c of cards) {
    setOf.set(c.id, Number.parseInt(c.setCode, 10) || 0);
  }
  for (const c of cards) {
    const key = normalize(c.fullName);
    const prev = byName.get(key);
    // canonical rule: one identity per name — the newest printing wins
    const prevSet = prev === undefined ? undefined : setOf.get(prev);
    if (
      prev === undefined ||
      prevSet === undefined ||
      setOf.get(c.id)! > prevSet
    ) {
      byName.set(key, c.id);
    }
  }
  return { byName };
}

export function mapCards(
  parsed: { name: string; count: number }[],
  byName: Map<string, number>,
): { cards: { cardId: number; count: number }[]; unmatched: string[] } {
  const cards: { cardId: number; count: number }[] = [];
  const unmatched: string[] = [];
  for (const { name, count } of parsed) {
    const id = byName.get(normalize(name));
    if (id === undefined) unmatched.push(name);
    else cards.push({ cardId: id, count });
  }
  return { cards, unmatched };
}

// ---------------------------------------------------------------------------
// sync
//

export async function syncMelee(opts: MeleeOptions): Promise<{
  fetched: number;
  skipped: number;
  decklists: number;
}> {
  const dataDir = opts.dataDir ?? DATA_DIR;
  const eventsDir = path.join(dataDir, 'events');
  const cacheDir = opts.cacheDir ?? CACHE_DIR;
  const datasetPath = opts.datasetPath ?? DATASET_PATH;
  const minPlayers = opts.minPlayers ?? 8;
  const sleepMs = opts.sleepMs ?? 450;
  const log = opts.log ?? (() => {});
  const fetchImpl = opts.fetchImpl ?? fetch;
  await mkdir(eventsDir, { recursive: true });
  await mkdir(cacheDir, { recursive: true });

  const state: SyncState = (await loadSyncState(dataDir)) ?? {
    lastSyncedAt: '',
    lastEventDate: '',
    pending: [],
    events: {},
  };

  const { byName } = buildNameIndex(opts.cards);
  const seed = await loadSeedEvents(
    opts.seedCsvPath ?? SEED_CSV,
    opts.start,
    opts.end,
    minPlayers,
  );
  log(
    `seed: ${seed.length} events in ${opts.start} → ${opts.end} (min ${minPlayers} players)`,
  );

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** cache-or-fetch with melee's anti-bot headers; 403/429 backoff */
  const cachedFetch = async (
    cacheFile: string,
    url: string,
    init?: RequestInit,
  ): Promise<string> => {
    try {
      return await readFile(path.join(cacheDir, cacheFile), 'utf8');
    } catch {
      /* fetch below */
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetchImpl(url, {
        headers: {
          'User-Agent': UA,
          Referer: 'https://melee.gg/',
          'X-Requested-With': 'XMLHttpRequest',
          ...(init?.headers ?? {}),
        },
        ...init,
      });
      if (
        (res.status === 403 || res.status === 429 || res.status === 503) &&
        attempt < 2
      ) {
        // WAF/rate-limit responses: honor Retry-After, else back off hard
        const ra = Number(res.headers.get('retry-after'));
        const waitSec =
          Number.isFinite(ra) && ra > 0
            ? Math.min(ra, 120)
            : 30 * (attempt + 1);
        log(`melee ${res.status} on ${url} — backing off ${waitSec}s`);
        await sleep(waitSec * 1000);
        continue;
      }
      if (!res.ok) throw new Error(`melee ${res.status}: ${url}`);
      const body = await res.text();
      await writeFile(path.join(cacheDir, cacheFile), body);
      if (sleepMs > 0) await sleep(sleepMs + Math.random() * sleepMs);
      return body;
    }
    throw new Error(`melee: gave up on ${url}`);
  };

  const standingsPost = async (tournamentId: string, roundId: number) => {
    const cacheFile = `standings-${tournamentId}-${roundId}.json`;
    try {
      return JSON.parse(
        await readFile(path.join(cacheDir, cacheFile), 'utf8'),
      ) as StandingsRow[];
    } catch {
      /* fetch below */
    }
    let res: Response | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      res = await fetchImpl(STANDINGS_URL, {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Referer: VIEW_URL(tournamentId),
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: standingsPayload(roundId),
      });
      if (
        (res.status === 403 || res.status === 429 || res.status === 503) &&
        attempt < 2
      ) {
        // WAF/rate-limit responses: honor Retry-After, else back off hard
        const ra = Number(res.headers.get('retry-after'));
        const waitSec =
          Number.isFinite(ra) && ra > 0
            ? Math.min(ra, 120)
            : 30 * (attempt + 1);
        log(
          `melee standings ${res.status} for ${tournamentId} — backing off ${waitSec}s`,
        );
        await sleep(waitSec * 1000);
        continue;
      }
      break;
    }
    if (!res || !res.ok)
      throw new Error(
        `melee standings ${res?.status ?? 'network'} for ${tournamentId}`,
      );
    const body = (await res.json()) as
      | { data?: StandingsRow[] }
      | StandingsRow[];
    const rows = Array.isArray(body) ? body : (body.data ?? []);
    await writeFile(path.join(cacheDir, cacheFile), JSON.stringify(rows));
    if (sleepMs > 0) await sleep(sleepMs + Math.random() * sleepMs);
    return rows;
  };

  let fetched = 0;
  let skipped = 0;
  let decklistsFetched = 0;
  let consecutiveFailures = 0;
  // WAF circuit breaker: a sustained Cloudflare block would otherwise burn
  // through every remaining event with futile retries — pause first, then
  // abort cleanly (state is saved; the run is resumable)
  const FAILURE_PAUSE = 5;
  const FAILURE_ABORT = 10;
  const maxEvents = opts.maxEvents ?? Number.POSITIVE_INFINITY;
  const maxDecklists = opts.maxDecklists ?? Number.POSITIVE_INFINITY;
  let sinceSave = 0;

  for (const seedEvent of seed) {
    if (fetched >= maxEvents || decklistsFetched >= maxDecklists) {
      log(`budget reached: ${fetched} events, ${decklistsFetched} decklists`);
      break;
    }
    const cacheFile = `event-${seedEvent.id}.json`;
    const cached = await readEventCache<MeleeTournament>(
      path.join(eventsDir, cacheFile),
    );
    if (cached) {
      skipped++;
      continue;
    }

    let tournament: MeleeTournament;
    try {
      const viewHtml = await cachedFetch(
        `view-${seedEvent.id}.html`,
        VIEW_URL(seedEvent.id),
      );
      if (!isDecklistEnabled(viewHtml)) {
        // organizer gate is permanent — record and move on
        tournament = {
          eventId: seedEvent.id,
          name: `melee ${seedEvent.id}`,
          date: seedEvent.date,
          playerCount: seedEvent.playerCount,
          topCut: 0,
          entries: [],
        };
      } else {
        const rounds = extractRoundIds(viewHtml);
        const roundId = rounds.at(-1);
        if (roundId === undefined)
          throw new Error(`no rounds for ${seedEvent.id}`);
        const rows = await standingsPost(seedEvent.id, roundId);
        const entries: MeleeEntry[] = [];
        for (const row of rows) {
          for (const dl of row.Decklists ?? []) {
            if (dl.Format && !/core|infinity/i.test(dl.Format)) continue;
            if (!dl.DecklistId) continue;
            if (decklistsFetched >= maxDecklists) {
              // budget hit mid-event: never record a truncated event as
              // complete — throw to the retry path (raw caches make the
              // next run free)
              throw new Error(
                `budget: decklist cap reached in ${seedEvent.id}`,
              );
            }
            const html = await cachedFetch(
              `deck-${dl.DecklistId}.html`,
              DECKLIST_URL(dl.DecklistId),
            );
            const parsed = parseDecklistHtml(html);
            const { cards, unmatched } = mapCards(parsed, byName);
            const games =
              (row.MatchWins ?? 0) +
              (row.MatchLosses ?? 0) +
              (row.MatchDraws ?? 0);
            entries.push({
              player: row.Team?.Players?.[0]?.DisplayName ?? null,
              standing: row.Rank ?? null,
              winRate: games > 0 ? (row.MatchWins ?? 0) / games : null,
              cards,
              unmatched,
            });
            decklistsFetched++;
          }
        }
        // the SPA shell has no server-rendered title — stable id-based name
        tournament = {
          eventId: seedEvent.id,
          name: `melee ${seedEvent.id}`,
          date: seedEvent.date,
          playerCount: rows.length || seedEvent.playerCount,
          topCut: 0,
          entries,
        };
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith('budget:')) {
        log(message);
        break; // budget cap — leave the event unrecorded for the next run
      }
      consecutiveFailures++;
      log(
        `event ${seedEvent.id} failed (${consecutiveFailures} consecutive): ${message}`,
      );
      if (consecutiveFailures >= FAILURE_ABORT) {
        log(
          `${FAILURE_ABORT} consecutive failures — aborting (likely WAF block). State saved; rerun to resume.`,
        );
        break;
      }
      if (consecutiveFailures >= FAILURE_PAUSE) {
        log(`${FAILURE_PAUSE} consecutive failures — cooling down 10 minutes`);
        await sleep(10 * 60_000);
      } else {
        await sleep(5_000);
      }
      continue; // not recorded → retried on the next run
    }

    consecutiveFailures = 0;

    await writeEventCache(path.join(eventsDir, cacheFile), tournament);
    state.events[seedEvent.id] = {
      date: seedEvent.date,
      decklistCount: tournament.entries.length,
      complete: true,
    };
    if (seedEvent.date > state.lastEventDate)
      state.lastEventDate = seedEvent.date;
    fetched++;
    if (++sinceSave % 10 === 0) {
      state.lastSyncedAt = new Date().toISOString();
      await saveSyncState(dataDir, state);
      log(`progress: ${fetched} events, ${decklistsFetched} decklists`);
    }
  }

  // event caches are authoritative — merge for the dataset like the other adapters
  const tournaments: MeleeTournament[] = [];
  for (const f of await readdir(eventsDir)) {
    if (!f.startsWith('event-') || !f.endsWith('.json')) continue;
    const cached = await readEventCache<MeleeTournament>(
      path.join(eventsDir, f),
    );
    if (cached) tournaments.push(cached);
  }
  tournaments.sort((a, b) => a.date.localeCompare(b.date));
  const dataset: MeleeDataset = {
    source: 'melee',
    fetchedOn: new Date().toISOString(),
    tournaments,
  };
  await mkdir(path.dirname(datasetPath), { recursive: true });
  await writeFile(datasetPath, JSON.stringify(dataset));
  state.lastSyncedAt = new Date().toISOString();
  await saveSyncState(dataDir, state);
  return { fetched, skipped, decklists: decklistsFetched };
}

// CLI entry: npx tsx scripts/sources/melee.ts --start 2025-05-30 --end 2025-07-31
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  const flag = (name: string): string | undefined => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const num = (name: string): number | undefined => {
    const v = flag(name);
    return v === undefined ? undefined : Number(v);
  };
  const cardsFile = path.join(ROOT, 'public', 'data', 'cards.min.json');
  const raw = JSON.parse(await readFile(cardsFile, 'utf8')) as {
    cards: CardIndex[];
  };
  const result = await syncMelee({
    cards: raw.cards,
    start: flag('start') ?? '2025-05-30',
    end: flag('end') ?? '2025-07-31',
    minPlayers: num('min-players') ?? 8,
    maxEvents: num('max-events'),
    maxDecklists: num('max-decklists'),
    sleepMs: num('sleep-ms'),
    log: (line) => console.log(line),
  });
  console.log(
    `melee: ${result.fetched} events fetched, ${result.skipped} already done, ${result.decklists} decklists`,
  );
}
