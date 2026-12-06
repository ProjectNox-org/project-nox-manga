#!/usr/bin/env bash
set -euo pipefail
REL=/srv/project-nox/releases/api-01
install -d -o noxapp -g noxapp -m 750 "$REL"
cd "$REL"
sudo -u noxapp npm install --omit=dev --no-audit --no-fund >/tmp/nox-api-npm.log 2>&1
# conf de runtime: credenciais lidas de /etc/nox/postgres-roles.conf, nunca impressas
PW=$(awk -F= '/^nox_app=/{print $2}' /etc/nox/postgres-roles.conf)
[ -n "$PW" ] || { echo "FALHA: senha nox_app nao encontrada"; exit 1; }
SECRET=$(openssl rand -base64 32)
umask 077
cat > /etc/nox/api.conf <<EOF
DATABASE_URL=postgresql://nox_app:$PW@127.0.0.1:5432/nox
COOKIE_SECRET=$SECRET
PORT=3000
LOG_LEVEL=info
EOF
chmod 600 /etc/nox/api.conf
chown root:root /etc/nox/api.conf
install -m 644 "$REL/nox-api.service" /etc/systemd/system/nox-api.service
systemctl daemon-reload
systemctl enable --now nox-api.service
sleep 2
systemctl --no-pager --full status nox-api.service | head -12
curl -s -m 5 http://127.0.0.1:3000/health; echo
