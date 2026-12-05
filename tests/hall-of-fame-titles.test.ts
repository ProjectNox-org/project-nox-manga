// B-118: Hall of Fame title ids carry the season number; season 1 keeps the historical ids and names.
import { expect, it } from 'vitest';
import { hallOfFameTitle, NOX_HALL_OF_FAME_TITLES, parseHallOfFameTitleId } from '../src/lib/levels';

it('keeps the season 1 ids and names', () => {
  expect(NOX_HALL_OF_FAME_TITLES.map((t) => [t.id, t.name])).toEqual([
    ['hof-s1-campeao', 'Campeão da 1ª Temporada — Despertar Cósmico'],
    ['hof-s1-vice', 'Vice-Campeão da 1ª Temporada — Despertar Cósmico'],
    ['hof-s1-terceiro', 'Terceiro Colocado da 1ª Temporada — Despertar Cósmico']
  ]);
  expect(hallOfFameTitle(1, 1, 'Temporada 1 — Despertar Cósmico').name).toBe('Campeão da 1ª Temporada — Despertar Cósmico');
});

it('gives each season its own id and round-trips the id', () => {
  const t = hallOfFameTitle(2, 2, 'Eclipse');
  expect(t).toMatchObject({ id: 'hof-s2-vice', name: 'Vice-Campeão da 2ª Temporada — Eclipse' });
  expect(parseHallOfFameTitleId(t.id)).toEqual({ season: 2, place: 2 });
  expect(parseHallOfFameTitleId('hof-s12-terceiro')).toEqual({ season: 12, place: 3 });
  expect(parseHallOfFameTitleId('hof-sx-campeao')).toBeNull();
});
