#!/usr/bin/env bash
# arD ClikList na VPS (a mesma do MeuMix e do ArdBoost), sem mexer nos outros sites.
#
# O app é estático (Vite): aqui só compila e o Caddy entrega os arquivos. Não cria processo
# Node nem usa porta nova. A configuração fica só em /etc/caddy/sites/ardclicklist.caddy
# (o Caddyfile principal já tem "import sites/*.caddy", criado pelo MeuMix).
#
# Instalar e atualizar (o mesmo comando, como o usuário diogo, não root):
#   CLICKLIST_HOST=compras.meumix.app.br bash /opt/ardclicklist/deploy/vps/setup.sh
# Primeira vez (a pasta ainda não existe):
#   sudo mkdir -p /opt/ardclicklist && sudo chown $USER: /opt/ardclicklist
#   git clone https://github.com/ardDiogo/arD-Clicklist.git /opt/ardclicklist
set -euo pipefail
APP=/opt/ardclicklist
BRANCH="claude/youthful-bohr-39vhkx"
SITES=/etc/caddy/sites
SITE="$SITES/ardclicklist.caddy"
HOST="${CLICKLIST_HOST:-$(sed -n 's/^\([^#[:space:]][^[:space:]]*\)[[:space:]]*{.*/\1/p' "$SITE" 2>/dev/null | head -1)}"
[[ -n "$HOST" ]] || { echo "Informe o endereço: CLICKLIST_HOST=compras.meumix.app.br bash $0"; exit 1; }
[[ "$(id -u)" != 0 ]] || { echo "Rode como o seu usuário (ex.: su - diogo), não como root."; exit 1; }
say() { printf '\n\033[1;33m==> %s\033[0m\n' "$*"; }

say "1/5 Código"
if [[ ! -d "$APP/.git" ]]; then
  sudo mkdir -p "$APP" && sudo chown "$USER": "$APP"
  git clone -b "$BRANCH" https://github.com/ardDiogo/arD-Clicklist.git "$APP"
fi
cd "$APP"
git fetch -q origin "$BRANCH" && git checkout -q "$BRANCH" && git pull -q --ff-only origin "$BRANCH"
echo "Versão: $(git log --oneline -1)"

say "2/5 Dependências e build"
command -v node >/dev/null || { echo "Falta o Node.js (o setup do MeuMix instala)."; exit 1; }
if [[ "$(sha256sum package-lock.json)" != "$(cat .deps-hash 2>/dev/null)" || ! -d node_modules ]]; then
  npm ci --no-audit --no-fund
  sha256sum package-lock.json > .deps-hash
fi
# Compila numa pasta nova e troca no fim: quem está usando não vê o site pela metade.
rm -rf dist.new
VERCEL_GIT_COMMIT_SHA="$(git rev-parse HEAD)" npm run build -- --outDir dist.new --emptyOutDir
[[ -f dist.new/index.html ]] || { echo "Build sem index.html; nada foi trocado."; exit 1; }
# Arquivos da versão anterior (nomes com hash) ficam mais 7 dias para quem estava com o app aberto.
if [[ -d dist/assets ]]; then
  cp -rn --preserve=timestamps dist/assets/. dist.new/assets/ 2>/dev/null || true
  find dist.new/assets -type f -mtime +7 -delete 2>/dev/null || true
fi
rm -rf dist.old; [[ -d dist ]] && mv dist dist.old; mv dist.new dist; rm -rf dist.old
chmod -R o+rX "$APP/dist"

say "3/5 Caddy (só o arquivo do ClikList)"
grep -qxF "import sites/*.caddy" /etc/caddy/Caddyfile ||
  { echo "O Caddyfile não tem 'import sites/*.caddy'. Rode antes: MEUMIX_HOST=meumix.app.br bash /opt/meumix/deploy/vps/caddy.sh"; exit 1; }
TMP="$(mktemp)"
cat >"$TMP" <<CADDY
# arD ClikList — gerado por $APP/deploy/vps/setup.sh (não edite: rode o script de novo).
$HOST {
  encode zstd gzip
  root * $APP/dist

  # Mesmos cabeçalhos da Vercel (vercel.json).
  header {
    X-Content-Type-Options nosniff
    Referrer-Policy strict-origin-when-cross-origin
    X-Frame-Options DENY
    Permissions-Policy "camera=(self), microphone=(), geolocation=()"
    -Server
  }

  # Arquivos do app: só o que existe (o que não existe dá 404, como na Vercel).
  @static path /assets/* /sw.js /workbox-* /manifest.webmanifest *.png *.svg *.ico *.woff2
  handle @static {
    # Nomes com hash: cache de 1 ano. Service worker e manifesto: sempre conferem a versão.
    @hashed {
      path /assets/*
      file
    }
    header @hashed Cache-Control "public, max-age=31536000, immutable"
    @fresh path /sw.js /manifest.webmanifest
    header @fresh Cache-Control "no-cache"
    file_server
  }
  # Rotas do app (/lista, /compras, /convite/...): abrem o index.html, sempre na versão nova.
  handle {
    header Cache-Control "no-cache"
    try_files {path} /index.html
    file_server
  }
}
CADDY
sudo mkdir -p "$SITES"
[[ -f "$SITE" ]] && sudo cp -p "$SITE" "$SITE.bak.old"
sudo install -m 644 "$TMP" "$SITE"; rm -f "$TMP"
if ! caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile >/dev/null 2>/tmp/clicklist-caddy.err; then
  echo "Configuração inválida; voltando ao que estava:"; cat /tmp/clicklist-caddy.err
  if [[ -f "$SITE.bak.old" ]]; then sudo cp -p "$SITE.bak.old" "$SITE"; else sudo rm -f "$SITE"; fi
  exit 1
fi
sudo systemctl reload caddy

say "4/5 Rotina diária (o Supabase gratuito pausa o projeto depois de ~7 dias sem uso)"
# Uma consulta leve por dia ao banco do app, com a chave pública (a mesma do navegador;
# o RLS não deixa ler nada sem login, mas a consulta conta como uso e o projeto não pausa).
SB_URL="$(sed -n "s/^const DEFAULT_SUPABASE_URL = '\(.*\)'$/\1/p" src/lib/env.ts)"
SB_KEY="$(sed -n "s/^const DEFAULT_SUPABASE_PUBLISHABLE_KEY = '\(.*\)'$/\1/p" src/lib/env.ts)"
if [[ -n "$SB_URL" && -n "$SB_KEY" ]]; then
  PING="curl -s -o /dev/null -m 30 -H 'apikey: $SB_KEY' '$SB_URL/rest/v1/categories?select=id&limit=1'"
  ( { crontab -l 2>/dev/null || true; } | { grep -v '# clicklist-ativo' || true; }
    echo "43 10 * * * $PING # clicklist-ativo"
  ) | crontab -
  echo "Agendado: todo dia às 10:43 (horário da VPS)."
  eval "curl -s -o /dev/null -w 'Teste agora: HTTP %{http_code}\n' -m 30 -H 'apikey: $SB_KEY' '$SB_URL/rest/v1/categories?select=id&limit=1'" || true
else
  echo "Não achei a URL/chave do Supabase em src/lib/env.ts; rotina não agendada."
fi

say "5/5 Conferindo"
sleep 2
if curl -fsS -o /dev/null --resolve "$HOST:443:127.0.0.1" "https://$HOST/" 2>/dev/null; then
  echo "Pronto: https://$HOST"
else
  echo "O Caddy ainda está pegando o certificado (precisa do DNS de $HOST apontando para esta VPS)."
  echo "Acompanhe: sudo journalctl -u caddy -n 30 --no-pager"
fi
echo "Supabase do ClikList → Authentication → URL Configuration: Site URL = https://$HOST"
echo "e https://$HOST/** em Redirect URLs."
