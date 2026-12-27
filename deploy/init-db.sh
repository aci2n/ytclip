#!/bin/sh
set -eu
APP_PASSWORD="$(cat /run/secrets/database-password)" export APP_PASSWORD
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<'SQL'
\getenv app_password APP_PASSWORD
CREATE ROLE ytclip LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'app_password';
CREATE DATABASE ytclip OWNER ytclip;
REVOKE ALL ON DATABASE ytclip FROM PUBLIC;
ALTER ROLE ytclip SET statement_timeout='30s';
ALTER ROLE ytclip SET idle_in_transaction_session_timeout='60s';
SQL
