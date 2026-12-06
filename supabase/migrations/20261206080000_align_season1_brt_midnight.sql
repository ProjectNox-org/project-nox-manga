-- Align Season 1 timestamps to Brasília midnight (America/Sao_Paulo = UTC-03:00)
-- so both public /ranking and /admin/rankings display exact 06/12/2026 -> 06/06/2027 dates.
UPDATE public.seasons
SET
  starts_at = '2026-12-06 03:00:00+00',
  ends_at = '2027-06-06 03:00:00+00'
WHERE id = 'season_1';
