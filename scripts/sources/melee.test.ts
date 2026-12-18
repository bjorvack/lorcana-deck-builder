import { describe, expect, it } from 'vitest';
import {
  buildNameIndex,
  decodeSeedDate,
  extractRoundIds,
  isDecklistEnabled,
  mapCards,
  parseDecklistHtml,
  standingsPayload,
} from './melee';
import type { CardIndex } from './shared';

describe('decodeSeedDate', () => {
  it('passes sane dates through', () => {
    expect(decodeSeedDate('2025/06/07')).toBe('2025-06-07');
  });
  it('repairs the year-scramble pattern into the Lorcana era', () => {
    // community index writes some years digit-rotated; 5202 → 2025 etc.
    expect(decodeSeedDate('5202/06/07')).toBe('2025-06-07');
    expect(decodeSeedDate('6202/07/13')).toBe('2026-07-13');
  });
  it('rejects undecodable or out-of-era years', () => {
    expect(decodeSeedDate('8202/09/27')).toBeNull(); // → 2028, outside the era
    expect(decodeSeedDate('1999/01/01')).toBeNull();
    expect(decodeSeedDate('garbage')).toBeNull();
  });
});

describe('standingsPayload', () => {
  it('builds the full DataTables form melee 500s without', () => {
    const body = standingsPayload(14, 25, 100);
    const params = new URLSearchParams(body);
    expect(params.get('roundId')).toBe('14');
    expect(params.get('start')).toBe('25');
    expect(params.get('length')).toBe('100');
    expect(params.get('columns[2][data]')).toBe('Decklists');
    expect(params.get('columns[9][data]')).toBe('OpponentCount');
  });
});

describe('parseDecklistHtml', () => {
  it('extracts quantity/name span pairs and decodes entities', () => {
    const html =
      `<div class="decklist-record"><span class="decklist-record-quantity">4</span>` +
      `<span class="decklist-record-name">Pawpsicle</span></div>` +
      `<div class="decklist-record"><span class="decklist-record-quantity">2</span>` +
      `<span class="decklist-record-name">How Far I&#x27;ll Go</span></div>` +
      `<span class="decklist-record-name">SectionHeaderWithoutQuantity</span>`;
    expect(parseDecklistHtml(html)).toEqual([
      { name: 'Pawpsicle', count: 4 },
      { name: "How Far I'll Go", count: 2 },
    ]);
  });
  it('strips the stray slashes melee imports leave in card names', () => {
    const html =
      `<span class="decklist-record-quantity">4</span>` +
      `<span class="decklist-record-name">Cursed Merfolk -/ Ursula&#x27;s Handiwork/</span>` +
      `<span class="decklist-record-quantity">4</span>` +
      `<span class="decklist-record-name">Goofy | Super Goof</span>`;
    expect(parseDecklistHtml(html)).toEqual([
      { name: "Cursed Merfolk - Ursula's Handiwork", count: 4 },
      { name: 'Goofy - Super Goof', count: 4 },
    ]);
  });
});

describe('extractRoundIds / isDecklistEnabled', () => {
  it('finds round ids and dedupes them', () => {
    const html =
      `<select class="round-selector" data-id="12"></select>` +
      `<select class="round-selector" data-id="3"></select>` +
      `<select class="round-selector" data-id="12"></select>`;
    expect(extractRoundIds(html)).toEqual([3, 12]);
  });
  it('reads the organizer decklist flag', () => {
    expect(
      isDecklistEnabled(`<input id="DecklistEnabled" value="true"/>`),
    ).toBe(true);
    expect(
      isDecklistEnabled(`<input id="DecklistEnabled" value="false"/>`),
    ).toBe(false);
    expect(isDecklistEnabled(`<div>no flag</div>`)).toBe(false);
  });
});

describe('buildNameIndex / mapCards', () => {
  const cards: CardIndex[] = [
    {
      id: 100,
      fullName: 'Sisu - Daring Visitor',
      setCode: '6',
      collectorNumber: '100',
    },
    {
      id: 200,
      fullName: 'Sisu - Daring Visitor',
      setCode: '9',
      collectorNumber: '42',
    },
    { id: 300, fullName: 'Pawpsicle', setCode: '6', collectorNumber: '3' },
  ];
  it('maps names to the newest printing id', () => {
    const { byName } = buildNameIndex(cards);
    const { cards: mapped, unmatched } = mapCards(
      [
        { name: 'Sisu - Daring Visitor', count: 4 },
        { name: 'pawpsicle', count: 3 },
        { name: 'Not A Real Card', count: 2 },
      ],
      byName,
    );
    expect(mapped).toEqual([
      { cardId: 200, count: 4 },
      { cardId: 300, count: 3 },
    ]);
    expect(unmatched).toEqual(['Not A Real Card']);
  });
});
