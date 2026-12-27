#!/bin/sh
# Installs Dakiya from its .deb on Debian or Ubuntu. PostgreSQL is installed with it and Dakiya's database is
# created there, unless --skip-database is given: then Dakiya is installed alone, for a database elsewhere,
# and DATABASE_URL is set by hand in /etc/dakiya/dakiya.env.
#
# PostgreSQL 19 comes from PostgreSQL's own package source (apt.postgresql.org), as Debian's and Ubuntu's are older.
# One already installed here is used as it is; --system-postgresql takes the system's instead.
#
#   sudo ./install.sh dakiya_0.1.0_amd64.deb
#   sudo ./install.sh --system-postgresql dakiya_0.1.0_amd64.deb
#   sudo ./install.sh --skip-database dakiya_0.1.0_amd64.deb
set -eu

skip=0
system=0
PG=19
deb=""
while [ $# -gt 0 ]; do
  case "$1" in
    --skip-database) skip=1 ;;
    --system-postgresql) system=1 ;;
    # Also accepted as two words.
    --skip) [ "${2:-}" = database ] && { skip=1; shift; } || { echo "install.sh: --skip what? (--skip-database)" >&2; exit 2; } ;;
    -h | --help) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "install.sh: unknown option $1" >&2; exit 2 ;;
    *) deb="$1" ;;
  esac
  shift
done
if [ -z "$deb" ]; then
  deb="$(ls "$(dirname "$0")"/dakiya_*_amd64.deb 2> /dev/null | sort -V | tail -n 1 || true)"
  [ -n "$deb" ] || { echo "install.sh: say which dakiya_*.deb to install" >&2; exit 2; }
fi
[ "$(id -u)" = 0 ] || { echo "install.sh: run it as root (sudo ./install.sh)" >&2; exit 1; }
case "$deb" in /*) ;; *) deb="./$deb" ;; esac

export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1
apt-get update -q
if [ "$skip" = 1 ]; then
  DAKIYA_SKIP_DATABASE=1 apt-get install -y --no-install-recommends "$deb"
else
  # PostgreSQL first, so it is running by the time Dakiya's database is made in it.
  if ls -d /usr/lib/postgresql/*/bin/postgres > /dev/null 2>&1; then
    echo "install.sh: using the PostgreSQL already installed here"
  elif [ "$system" = 0 ] && apt-get install -y postgresql-common ca-certificates && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y && apt-get install -y "postgresql-$PG"; then
    echo "install.sh: installed PostgreSQL $PG from apt.postgresql.org"
  else
    [ "$system" = 1 ] || echo "install.sh: PostgreSQL $PG is not to be had for this system; using the system's own"
    apt-get install -y postgresql
  fi
  apt-get install -y "$deb"
fi
