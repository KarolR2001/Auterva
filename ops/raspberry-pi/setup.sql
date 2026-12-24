-- Dane startowe nowego środowiska, po migracjach i bootstrapie superadmina. Można uruchomić ponownie.
-- psql -v marketing=<host strony Autervy>
BEGIN;
INSERT INTO "HostMapping" (id, hostname, area, kind, status)
VALUES (gen_random_uuid(), lower(:'marketing'), 'MARKETING', 'PROVIDER', 'ACTIVE')
ON CONFLICT (hostname) DO NOTHING;

-- Bez kategorii nie da się opublikować pojazdu, a panel ich nie tworzy. To przykładowa lista z docs/design/SPEC.md;
-- ostateczny słownik podaje właściciel. Kategorii użytej w pojeździe nie da się usunąć, można zmienić jej nazwę.
INSERT INTO "VehicleCategory" (id, code, name, "requiresSeats") VALUES
  (gen_random_uuid(), 'osobowy', 'Osobowy', true),
  (gen_random_uuid(), 'bus', 'Bus', true),
  (gen_random_uuid(), 'van', 'Van', true),
  (gen_random_uuid(), 'premium', 'Premium', true)
ON CONFLICT (code) DO NOTHING;
COMMIT;
