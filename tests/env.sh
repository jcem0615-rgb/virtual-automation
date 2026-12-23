# The harness's own settings. Nothing here is a real secret: the key below is
# a throwaway used only to prove the encrypt/decrypt path runs, and the token
# is the development default these tests deliberately exercise.
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export TESTDIR="$HERE"
export REPO="$(cd "$HERE/.." && pwd)"
export PGHOST=127.0.0.1 PGPORT=5433 PGUSER=office PGPASSWORD=office PGDATABASE=virtual_office
export DB="postgres://office:office@127.0.0.1:5433/virtual_office"
export DATABASE_URL="$DB"
export INTERNAL_TOKEN=dev-internal-token
export CREDENTIALS_KEY="MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="
export COOKIE_SECURE=false
export OAUTH_REDIRECT_BASE=http://localhost:5173
export PUBLIC_URL=http://localhost:5173
export UPLOAD_DIR="$TESTDIR/uploads"
export API=http://127.0.0.1:4100
export PORT=4100
export MOCKS=http://127.0.0.1:4700
export PW='correct horse battery'
