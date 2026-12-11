#!/usr/bin/env bash
# Testa deploy/deploy.sh sem Docker: docker, curl, sleep e install falsos no PATH.
# O docker falso imita o compose (a variável do ambiente vence o --env-file) e guarda que
# imagem cada contêiner roda. Um contêiner fica saudável se a imagem dele não estiver em
# "sem_resposta". O pré-teste usa outra lista ("pre_falha"), para simular uma imagem que passa
# no pré-teste e quebra depois da troca. Todos os valores são fictícios.
set -uo pipefail

RAIZ="$(cd "$(dirname "$0")/../../.." && pwd)"
SCRIPT="${DEPLOY_SCRIPT:-$RAIZ/deploy/deploy.sh}"
FALHAS=0; TOTAL=0

confere() { # descrição, condição
  TOTAL=$((TOTAL + 1))
  if eval "$2"; then echo "  ok  $1"; else echo "  FALHOU  $1"; FALHAS=$((FALHAS + 1)); fi
}

prepara() {
  T="$(mktemp -d)"; mkdir -p "$T/bin" "$T/app/nginx" "$T/ctr" "$T/backups"
  echo "server {}" > "$T/app/nginx/fuseai.conf"
  printf 'NODE_ENV=production\nPOSTGRES_PASSWORD=ficticia\n' > "$T/app/.env"
  cat > "$T/bin/docker" <<'D'
#!/usr/bin/env bash
C="$ESTADO/ctr"
saudavel() { local img; img="$(cat "$C/$1" 2>/dev/null)" || return 1; ! grep -qxF "$img" "$ESTADO/$2" 2>/dev/null; }
case "$1" in
  pull) img="${*: -1}"; echo "pull $img" >> "$ESTADO/log"; grep -qxF "$img" "$ESTADO/pull_falha" 2>/dev/null && exit 1; exit 0 ;;
  inspect)
    ctr="${*: -1}"; [ -f "$C/$ctr" ] || exit 1
    case "$3" in
      *Running*) echo true ;;
      *Health*) saudavel "$ctr" sem_resposta && echo healthy || echo unhealthy ;;
    esac; exit 0 ;;
  exec) saudavel "$2" pre_falha; exit $? ;;
  rm) shift 2; for c in "$@"; do rm -f "$C/$c"; done; exit 0 ;;
  logs) exit 0 ;;
  compose) ;;
  *) exit 0 ;;
esac
# docker compose -f arquivo --env-file .env --env-file X <comando...>
args=("$@"); envf=""; i=0
while [ $i -lt ${#args[@]} ]; do
  case "${args[$i]}" in
    --env-file) envf="${args[$((i+1))]}"; i=$((i+2)) ;;
    -f) i=$((i+2)) ;;
    compose) i=$((i+1)) ;;
    *) break ;;
  esac
done
cmd=("${args[@]:$i}")
de_arquivo() { grep "^$1=" "$envf" 2>/dev/null | cut -d= -f2-; }
api="${FUSEAI_API_IMAGE:-$(de_arquivo FUSEAI_API_IMAGE)}"
web="${FUSEAI_WEB_IMAGE:-$(de_arquivo FUSEAI_WEB_IMAGE)}"
case "${cmd[0]}" in
  exec)
    case " ${cmd[*]} " in *" psql "*) echo 7 ;; *" pg_dump "*) echo dump ;; esac; exit 0 ;;
  run)
    nome=""; for j in "${!cmd[@]}"; do [ "${cmd[$j]}" = --name ] && nome="${cmd[$((j+1))]}"; done
    if [ -n "$nome" ]; then
      svc="${cmd[-1]}"; [ "$svc" = web ] && echo "$web" > "$C/$nome" || echo "$api" > "$C/$nome"
    else
      echo "run $api ${cmd[*]: -2}" >> "$ESTADO/log"
    fi
    exit 0 ;;
  up)
    for svc in "${cmd[@]:1}"; do
      case "$svc" in
        api) echo "$api" > "$C/fuseai-api"; echo "up api $api" >> "$ESTADO/log" ;;
        api2) echo "$api" > "$C/fuseai-api-2"; echo "up api2 $api" >> "$ESTADO/log" ;;
        worker) echo "$api" > "$C/fuseai-worker" ;;
        web) echo "$web" > "$C/fuseai-web"; echo "up web $web" >> "$ESTADO/log" ;;
      esac
    done
    exit 0 ;;
esac
exit 0
D
  cat > "$T/bin/curl" <<'C'
#!/usr/bin/env bash
C="$ESTADO/ctr"
ok() { local img; img="$(cat "$C/$1" 2>/dev/null)" || return 1; ! grep -qxF "$img" "$ESTADO/sem_resposta" 2>/dev/null; }
case " $* " in
  *"/health/ready"*) ok fuseai-api && echo 200 || echo 503; exit 0 ;;
  *"www.fusai.com.br"*) ok fuseai-web; exit $? ;;
esac
exit 0
C
  printf '#!/bin/sh\nexit 0\n' > "$T/bin/sleep"
  printf '#!/bin/sh\nfor a; do d="$a"; done; mkdir -p "$d"\n' > "$T/bin/install"
  chmod +x "$T/bin/"*
  : > "$T/log"
}

roda() { # imagem nova da API, imagem nova da web
  ( export PATH="$T/bin:$PATH" ESTADO="$T" APP_DIR="$T/app" BACKUP_DIR="$T/backups"
    FUSEAI_API_IMAGE="$1" FUSEAI_WEB_IMAGE="$2" bash "$SCRIPT" ) > "$T/saida" 2>&1
  echo $? > "$T/codigo"
}

anterior() { # versão no ar
  printf 'FUSEAI_API_IMAGE=%s\nFUSEAI_WEB_IMAGE=%s\n' "$A1" "$W1" > "$T/app/images.env"
  for c in fuseai-api fuseai-api-2 fuseai-worker; do echo "$A1" > "$T/ctr/$c"; done
  echo "$W1" > "$T/ctr/fuseai-web"
}
img() { cat "$T/ctr/$1"; }
arquivo() { grep "^$1=" "$T/app/images.env" | cut -d= -f2-; }

A1=ghcr.io/x/fuseai-api@sha256:a1; A2=ghcr.io/x/fuseai-api@sha256:a2
W1=ghcr.io/x/fuseai-web@sha256:w1; W2=ghcr.io/x/fuseai-web@sha256:w2

echo "1. versão nova responde"
prepara; anterior; roda "$A2" "$W2"
confere "sai com 0" '[ "$(cat $T/codigo)" = 0 ]'
confere "as duas réplicas da API na nova" '[ "$(img fuseai-api)" = "$A2" ] && [ "$(img fuseai-api-2)" = "$A2" ]'
confere "worker e web na nova" '[ "$(img fuseai-worker)" = "$A2" ] && [ "$(img fuseai-web)" = "$W2" ]'
confere "images.env aponta para a nova" '[ "$(arquivo FUSEAI_API_IMAGE)" = "$A2" ]'
confere "migração rodou com a imagem nova" 'grep -q "^run $A2 " "$T/log"'

echo "2. pré-teste reprova a API nova"
prepara; anterior; echo "$A2" > "$T/pre_falha"; roda "$A2" "$W2"
confere "sai com 1" '[ "$(cat $T/codigo)" = 1 ]'
confere "nada foi trocado" '! grep -q "^up " "$T/log"'
confere "a versão anterior segue no ar" '[ "$(img fuseai-api)" = "$A1" ] && [ "$(img fuseai-web)" = "$W1" ]'

echo "3. API nova passa no pré-teste e quebra na troca"
prepara; anterior; echo "$A2" > "$T/sem_resposta"; roda "$A2" "$W2"
confere "sai com 1" '[ "$(cat $T/codigo)" = 1 ]'
confere "réplicas da API de volta na anterior" '[ "$(img fuseai-api)" = "$A1" ] && [ "$(img fuseai-api-2)" = "$A1" ]'
confere "avisa que a anterior voltou" 'grep -q "Versão anterior restaurada e saudável" "$T/saida"'
confere "images.env continua na anterior" '[ "$(arquivo FUSEAI_API_IMAGE)" = "$A1" ]'

echo "4. web nova passa no pré-teste e não responde no ar"
prepara; anterior; echo "$W2" > "$T/sem_resposta"; roda "$A2" "$W2"
confere "sai com 1" '[ "$(cat $T/codigo)" = 1 ]'
confere "web de volta na anterior" '[ "$(img fuseai-web)" = "$W1" ]'
confere "API de volta na anterior" '[ "$(img fuseai-api)" = "$A1" ]'
confere "avisa que a anterior voltou" 'grep -q "Versão anterior restaurada e saudável" "$T/saida"'

echo "5. a anterior também não responde"
prepara; anterior; printf '%s\n%s\n' "$A1" "$A2" > "$T/sem_resposta"; roda "$A2" "$W2"
confere "sai com 1" '[ "$(cat $T/codigo)" = 1 ]'
confere "avisa que a anterior também falhou" 'grep -q "a versão anterior também não respondeu" "$T/saida"'

echo "6. pull falha"
prepara; anterior; echo "$A2" > "$T/pull_falha"; roda "$A2" "$W2"
confere "sai com erro" '[ "$(cat $T/codigo)" != 0 ]'
confere "nada foi trocado" '! grep -q "^up " "$T/log"'

echo "$((TOTAL - FALHAS))/$TOTAL conferências passaram"
[ "$FALHAS" = 0 ]
