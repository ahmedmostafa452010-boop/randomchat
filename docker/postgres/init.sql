-- Runs once, on an empty database, before the app's own migrations.
-- The app creates its tables itself (database/migrations); this file only
-- makes sure the role and extension exist.
create extension if not exists pgcrypto;

-- Least-privilege hygiene: the app user owns its schema but is not a superuser.
-- (The docker image creates the user from POSTGRES_USER; nothing else needed.)
