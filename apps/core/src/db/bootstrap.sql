-- Cluster + database bootstrap for Lightcone Forest.
--
-- Runs once per cluster (via docker-entrypoint-initdb.d on first volume init)
-- and idempotently against any fresh database (the test harness runs it too).
-- Executed by the postgres superuser.
--
-- Roles:
--   lf_owner   migrations/owner role (NOSUPERUSER, no BYPASSRLS)
--   lf_app     HTTP request handlers (NOSUPERUSER, NOBYPASSRLS)
--   lf_system  background workers + shared-source writes (BYPASSRLS)
--
-- All passwords here are development-only placeholders.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lf_owner') THEN
    CREATE ROLE lf_owner LOGIN PASSWORD 'lf_owner_dev' NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lf_app') THEN
    CREATE ROLE lf_app LOGIN PASSWORD 'lf_app_dev' NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS NOREPLICATION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lf_system') THEN
    CREATE ROLE lf_system LOGIN PASSWORD 'lf_system_dev' NOSUPERUSER NOCREATEROLE NOCREATEDB BYPASSRLS NOREPLICATION;
  END IF;
END $$;

ALTER ROLE lf_owner SET search_path = lf, public;
ALTER ROLE lf_app SET search_path = lf, public;
ALTER ROLE lf_system SET search_path = lf, public;

-- Schema for application tables, owned by the migration role.
CREATE SCHEMA IF NOT EXISTS lf AUTHORIZATION lf_owner;
-- Schema for graphile-worker's queue tables, owned by the worker role.
CREATE SCHEMA IF NOT EXISTS graphile_worker AUTHORIZATION lf_system;

-- graphile-worker issues `create schema if not exists` on every migration,
-- which requires CREATE privilege on the current database even when the schema
-- already exists. Grant it to the worker role, scoped to the current database.
DO $$
BEGIN
  EXECUTE format('GRANT CREATE ON DATABASE %I TO lf_system', current_database());
END $$;

GRANT USAGE ON SCHEMA lf TO lf_app, lf_system;
GRANT USAGE ON SCHEMA graphile_worker TO lf_system;
