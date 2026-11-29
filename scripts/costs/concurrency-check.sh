#!/usr/bin/env bash
# PARTE 17 — prova real de concorrência (multi-conexão) dos reservadores de custo da IA.
#
# Sobe o schema (stub do Supabase + TODAS as migrations) num Postgres VAZIO e dispara, com início
# SINCRONIZADO, muitas requisições PARALELAS (cada psql = uma conexão de verdade) contra ia_reserve
# e ai_reserve. Prova que o controle é atômico no banco: com 1 vaga, N paralelas NÃO viram N débitos,
# e o teto global em dólar nunca é ultrapassado.
#
# Uso:  DATABASE_URL=postgres://user@host:port/db  bash scripts/costs/concurrency-check.sh
#   - DATABASE_URL precisa apontar para um banco VAZIO (superusuário), que este script popula.
#   - PSQL pode sobrescrever o binário do psql (ex.: um caminho local no Windows).
# Sai 0 se todos os invariantes valem; 1 (com a falha) caso contrário. Não chama a Anthropic.
set -u

PSQL="${PSQL:-psql}"
export PSQLRC=/dev/null
# Arquivos do repo são UTF-8; no Windows o psql assume a codepage do SO (WIN1252) e falha. No Linux/CI já é UTF-8.
export PGCLIENTENCODING="${PGCLIENTENCODING:-UTF8}"
URL="${DATABASE_URL:?defina DATABASE_URL para um Postgres vazio}"
N="${WORKERS:-20}"
HERE="$(cd "$(dirname "$0")/../.." && pwd)" # raiz do repo
cd "$HERE" || { echo "não achei a raiz do repo"; exit 1; }
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
q() { "$PSQL" "$URL" -v ON_ERROR_STOP=1 -tA -q "$@"; }

fail() { echo "❌ CONCORRÊNCIA FALHOU: $*"; exit 1; }
A='11111111-1111-4111-8111-111111111111'
B='66666666-6666-4666-8666-666666666666'

echo "== Montando schema (stub + migrations) =="
q >/dev/null <<'SQL'
do $$ begin
  if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role nologin bypassrls; end if;
end $$;
create schema if not exists auth;
create table if not exists auth.users (id uuid primary key);
create or replace function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create or replace function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
grant usage on schema auth to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
SQL
[ $? -eq 0 ] || fail "stub"

for f in supabase/migrations/*.sql; do
  "$PSQL" "$URL" -v ON_ERROR_STOP=1 -q -f "$f" >/dev/null 2>"$TMP/mig.err" || { cat "$TMP/mig.err"; fail "migration $(basename "$f")"; }
done

for fn in ia_reserve ia_settle ai_reserve ia_global_cap; do
  [ "$(q -c "select count(*) from pg_proc where proname='$fn'")" = "1" ] || fail "função ausente: $fn"
done

# Dispara N psql em paralelo, começando todos em START (clock sincronizado p/ contenção real).
# $1 = SQL (uma linha) que retorna o 'outcome'; grava um arquivo por worker em $TMP/$2.
run_parallel() {
  local body="$1" tag="$2" i
  rm -rf "$TMP/$tag"; mkdir -p "$TMP/$tag"
  local start; start="$(q -c 'select extract(epoch from clock_timestamp())+1.5')"
  for i in $(seq 1 "$N"); do
    ( "$PSQL" "$URL" -tA -q \
        -c "select pg_sleep(greatest(0, $start - extract(epoch from clock_timestamp())))" \
        -c "${body//'{i}'/$(printf %04d "$i")}" 2>/dev/null | tail -1 > "$TMP/$tag/w$i.txt" ) &
  done
  wait
}
count() { cat "$TMP/$1"/w*.txt 2>/dev/null | sed '/^$/d' | grep -c "^$2$"; }

echo "== T1: 1 vaga, $N requisições paralelas do MESMO usuário (ia_reserve) =="
q >/dev/null -c "insert into auth.users(id) values ('$A') on conflict do nothing" -c "delete from ai_usage where kind='ia'; delete from ai_entitlements;"
run_parallel "select outcome from ia_reserve('$A','turn-cc-{i}',1,'haiku','rapida',5000,1000)" t1
ok1=$(count t1 ok); busy1=$(count t1 busy)
rows1=$(q -c "select count(*) from ai_usage where kind='ia'")
echo "   ok=$ok1 busy=$busy1 linhas=$rows1 (esperado ok=1, linhas=1)"
[ "$ok1" = "1" ] || fail "T1: esperava exatamente 1 'ok', veio $ok1"
[ "$rows1" = "1" ] || fail "T1: esperava 1 reserva no banco, veio $rows1"
[ "$busy1" = "$((N-1))" ] || fail "T1: esperava $((N-1)) 'busy', veio $busy1"

echo "== T2: teto global em dólar p/ 2, $N usuários DISTINTOS em paralelo (ia_reserve) =="
q >/dev/null -c "delete from ai_usage where kind='ia'; delete from ai_entitlements;" -c "update quota_limits set max_value=10000 where key='ia.global_hard_daily_micros'"
for i in $(seq 1 "$N"); do q >/dev/null -c "insert into auth.users(id) values ('$(printf '555555%02d-5555-4555-8555-555555555555' "$i")') on conflict do nothing"; done
# cada usuário distinto; wanted=min=5000 (sem concessão parcial) → no teto 10000 cabem exatamente 2
rm -rf "$TMP/t2"; mkdir -p "$TMP/t2"
start="$(q -c 'select extract(epoch from clock_timestamp())+1.5')"
for i in $(seq 1 "$N"); do
  U="$(printf '555555%02d-5555-4555-8555-555555555555' "$i")"
  ( "$PSQL" "$URL" -tA -q -c "select pg_sleep(greatest(0, $start - extract(epoch from clock_timestamp())))" \
      -c "select outcome from ia_reserve('$U','turn-g-$(printf %04d "$i")',1,'haiku','rapida',5000,5000)" 2>/dev/null | tail -1 > "$TMP/t2/w$i.txt" ) &
done
wait
ok2=$(count t2 ok)
reserved2=$(q -c "select coalesce(sum(reserved_micros),0) from ai_usage where kind='ia' and status='pending'")
echo "   ok=$ok2 reservado=$reserved2 (teto=10000; esperado ok=2, reservado<=10000)"
q >/dev/null -c "update quota_limits set max_value=10000000 where key='ia.global_hard_daily_micros'"
[ "$reserved2" -le 10000 ] || fail "T2: reservado $reserved2 passou do teto global 10000 (débito duplo!)"
[ "$ok2" = "2" ] || fail "T2: esperava exatamente 2 'ok' no teto, veio $ok2"

echo "== T3: limite por contagem = 1, $N requisições paralelas do MESMO usuário (ai_reserve) =="
q >/dev/null -c "insert into auth.users(id) values ('$B') on conflict do nothing" -c "delete from ai_usage where user_id='$B'"
run_parallel "select outcome from ai_reserve('$B','routine','req-ccc-{i}',1,60)" t3
ok3=$(count t3 ok)
rows3=$(q -c "select count(*) from ai_usage where user_id='$B'")
echo "   ok=$ok3 linhas=$rows3 (esperado ok=1, linhas=1)"
[ "$ok3" = "1" ] || fail "T3: esperava exatamente 1 'ok', veio $ok3"
[ "$rows3" = "1" ] || fail "T3: esperava 1 linha, veio $rows3"

echo "✅ CONCORRÊNCIA OK — advisory lock atômico: paralelas não ultrapassam quota nem geram débito duplo (ia_reserve e ai_reserve)."
