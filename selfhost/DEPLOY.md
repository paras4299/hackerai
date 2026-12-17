# Self-hosted deploy (personal install)

This repo is HackerAI (Apache-2.0) with self-host changes: DeepSeek direct provider,
local sign-in, self-hosted sandbox and Agent runner. Secrets are NOT in git.

## Fresh server

Needs: Ubuntu, Docker + compose plugin, Node (see `.nvmrc`), pnpm.

```bash
sudo useradd -r -s /usr/sbin/nologin hackerai
sudo install -d -o hackerai -g hackerai /var/lib/hackerai
sudo git clone https://github.com/paras4299/hackerai.git /opt/hackerai
cd /opt/hackerai

# 1. Secrets: fill both files (copy from the old server, or generate new values)
sudo cp selfhost/env.local.example .env.local      # app settings, DeepSeek key, sign-in password
sudo cp selfhost/env.example selfhost/.env         # docker-compose secrets, PUBLIC_DOMAIN
sudo chown root:hackerai .env.local && sudo chmod 640 .env.local

# 2. Services
sudo cp selfhost/systemd/*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable hackerai-auth hackerai-runner hackerai

# 3. Build and start everything
sudo bash selfhost/rebuild.sh
```

Change only the DeepSeek key later: `selfhost/set-key.sh`.
After any code change: `sudo bash selfhost/rebuild.sh`.

Moving servers: copy the old `.env.local`, `selfhost/.env` and `/var/lib/hackerai`
(sign-in data) to keep the same accounts and keys. Database and file storage live in
Docker volumes of the compose project; back them up with `docker volume` if needed.
