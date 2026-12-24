-- Uprawnienia roli aplikacji w bieżącej bazie. Uruchamiane przy inicjalizacji i po odtworzeniu kopii.
SELECT current_database() AS database \gset
BEGIN;
REVOKE ALL ON DATABASE :"database" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"database" TO auterva_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO auterva_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO auterva_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO auterva_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO auterva_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO auterva_app;
COMMIT;
