# Run CricStudio on your own server

One Linux server, one domain, HTTPS included. Studios, accounts, clips and stream keys live in one Docker volume.

## You need

- A Linux server with a public IP address. Start with 4 CPU cores and 8 GB of memory; `APP_CPUS` and `APP_MEMORY` in `.env` set how much of it the app may use.
- A domain or subdomain whose DNS **A record** points to that IP address.
- Ports **80** and **443** open in the provider's firewall (TCP, plus UDP 443 for HTTP/3).
- [Docker Engine with the Compose plugin](https://docs.docker.com/engine/install/).

## Start it

```sh
git clone https://github.com/Yash-Kavaiya/cricstudio && cd cricstudio
cp .env.example .env
nano .env        # set DOMAIN=studio.example.com, and APP_CPUS if the server has fewer than 4 cores
docker compose --env-file .env -f deploy/docker-compose.server.yml up -d --build
```

Open `https://<your domain>`. If it does not load, check the logs; a certificate error usually means the DNS record or port 80/443 is not ready:

```sh
docker compose --env-file .env -f deploy/docker-compose.server.yml logs -f
```

## Update it

Streams stop briefly while the app restarts, so do this between shows.

```sh
git pull
docker compose --env-file .env -f deploy/docker-compose.server.yml up -d --build
```

## Back it up

The app is stopped for a moment so the copy is consistent. The backup contains the key that decrypts your stream keys, so store it privately. If you set `STREAM_KEY_SECRET`, keep a copy of `.env` too.

```sh
C="docker compose --env-file .env -f deploy/docker-compose.server.yml"
$C stop app
docker run --rm -v cricstudio-server_appdata:/data:ro -v "$PWD":/out alpine tar czf /out/cricstudio-backup.tgz -C /data .
$C start app
```

`down` keeps your data. `down -v` deletes it.

## Good to know

- **Guests who cannot connect:** some mobile and office networks block direct video. Set `TURN_URL`, `TURN_USERNAME` and `TURN_CREDENTIAL` in `.env` from a TURN provider.
- **Moving from another install:** stream keys saved elsewhere can only be read with that install's `STREAM_KEY_SECRET` (or its `secret.key` file).
