#!/bin/bash
# Optional one-time provisioning on a fresh dedicated Debian cluster.
# The coordinator never receives a database administrator credential.
set -euo pipefail
export PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
[[ $EUID == 0 && $# == 1 && $1 =~ ^[1-8]$ && $(cat /opt/peyton/role) == coordinator ]] || {
  echo "As root on a fresh coordinator, supply the number of PostgreSQL ingress slots (1–8)." >&2
  exit 2
}
id peyton >/dev/null
cd /
runuser -u postgres -- env -i PATH=/usr/bin:/bin psql -X -w -v ON_ERROR_STOP=1 -v slots="$1" -h /var/run/postgresql -p 5432 -d postgres <<'SQL'
SELECT pg_advisory_lock(1346722132);
DO $$
BEGIN
  IF current_setting('server_version_num')::integer < 170000 OR pg_is_in_recovery() OR
     EXISTS (SELECT FROM pg_roles WHERE rolname='peyton') OR
     EXISTS (SELECT FROM pg_database WHERE datname LIKE 'peyton!_edge!_%' ESCAPE '!') THEN
    RAISE EXCEPTION 'Need a fresh PostgreSQL 17+ primary without a peyton role or reserved databases. See SELF_HOSTED_APPS.md for manual setup.';
  END IF;
END $$;
CREATE ROLE peyton LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
SELECT format('CREATE DATABASE %I OWNER peyton TEMPLATE template0 ENCODING %L', 'peyton_edge_' || n, 'UTF8')
  FROM generate_series(1, :slots) AS n
\gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', 'peyton_edge_' || n)
  FROM generate_series(1, :slots) AS n
\gexec
SQL
for ((i=1; i<=$1; i++)); do
  runuser -u peyton -- env -i PATH=/usr/bin:/bin psql -X -w -qAt -h /var/run/postgresql -p 5432 -d "peyton_edge_$i" -c 'SELECT current_database(), current_user'
done
