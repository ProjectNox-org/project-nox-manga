-- Onda 5D (Ponto 06.4): Align Season 1 dates strictly to the documented 6-month cycle
-- (created/activated 2026-12-06 -> ends 2027-06-06), eliminating the 9-month 2026-09-07 discrepancy.

UPDATE public.seasons
SET starts_at = '2026-12-06 00:11:59.453691+00'::timestamptz,
    ends_at = '2027-06-06 00:11:59.453691+00'::timestamptz
WHERE id = 'season_1'
  AND is_active = true;
