# Deployment

![The user's machine holds the EVM wallet, the page and the user's proof server; the page host, the relay and UmbraDB sit behind a TLS reverse proxy; UmbraDB and the relay reach the Midnight network's node](architecture.svg)

- The proof server sees each of the page's transactions with the user's private inputs: the page sends it the
  transaction with the circuit's keys and gets the proof back. The site's setting names the one the page uses until
  the user changes it in the Settings card; a user who runs their own keeps those inputs on their machine. The hosted
  page below uses Midnight's public preview proof server, which suits trying the page out, not private funds.
- The relay is midnight-relay, its own repository and deployment, shared with other projects; its README describes
  its settings. It includes its own proof server, which proves the DUST spend that pays the fee. The relay adds that
  fee from its wallet, signs, binds and submits the transaction. The page calls it at the URL the page host gives.
- Each hosted service listens on loopback only, enforced by its configuration (`PAGE_HOST_ADDRESS`, and the relay's
  `RELAY_HOST`); on a server a TLS reverse proxy gives each its public address.
- The page host accepts only a `Host` header that names its loopback address or `localhost` with its port, or the
  host of `PAGE_HOST_PUBLIC_ORIGIN`. Its UmbraDB and TEE routes take only requests with no `Origin` or the
  page's own: `http://<that Host>`, or on the public name exactly `PAGE_HOST_PUBLIC_ORIGIN`. A reverse proxy in front
  of it passes the public `Host` (nginx: `proxy_set_header Host $host`) and the browser's `Origin` unchanged. The relay answers the origins in its `RELAY_CORS_ORIGINS`, which must list the
  page's public origin.
- The page host serves the circuit files of the Passport build (`PASSPORT_DIR`) and of the UmbraCft build
  (`CFT_DIR`, from `umbra-cft/`). The page deploys no token: it uses the network's standard UmbraCft tokens, already
  deployed (`umbra-cft/README.md`).
- The page and its host use no indexer and no node, and the host holds no key. The relay submits through the node its
  operator configures, and reads UmbraDB itself.
- The page host gives the page the site's settings at `GET /host/config`: the user's proof server
  (`PAGE_HOST_PROOF_SERVER`), the relay (`PAGE_HOST_RELAY`) and the Midnight network (`PAGE_HOST_NETWORK`). The page
  uses them unless the user changes one in its Settings card, which keeps only the changed values in the browser.
  `scripts/stack-start.sh` sets them to the stack's own proof server, the running relay at `RELAY_URL` and
  `NETWORK_ID`.
- The page sends the relay no token, so the relay it uses must run without `RELAY_TOKEN`. On a test network its DUST
  regenerates, so it pays the fee for anyone who reaches it.
- UmbraDB is required: the page host does not start without one. It either forwards UmbraDB's holdings, wallet and
  chain routes to `PAGE_HOST_UMBRADB_URL`, which nothing attests, or relays to an UmbraDB in a Veritee TEE named by
  `PAGE_HOST_TEE_*`, whose attestation the page verifies before it sends a key; the stack sets these from
  `UMBRADB_URL`, or `UMBRADB_TEE_*` and `UMBRADB_PATHS_URL`. UmbraDB reads the chain itself: the page sends it viewing keys, never amounts.
  MetaMask calls UmbraDB's RPC URL directly, so UmbraDB's public address must be one the browser reaches.
- The page reads the chain from UmbraDB alone: whether a contract exists and where it was deployed
  (`/contracts/deploy`), contract states (`/contracts/state`, `/contracts/states`), the coins the Passport account
  holds (`/chain/blocks`), and the head, the ledger parameters and the page's own transactions (`/chain/head`,
  `/chain/block`, `/chain/parameters`, `/chain/transaction`). An UmbraDB in a TEE must admit these in its proxy
  allowlist (`proxy_allowed_paths`).
- A withdrawal needs the Merkle path of the coin it spends, which the page reads from `/shielded`. The attested
  channel does not carry those routes, so beside an UmbraDB in a TEE the host forwards them to a plain one of the same
  network (`PAGE_HOST_UMBRADB_PATHS_URL`). Nothing secret goes there: the data is public, the read is private (the
  request does not say which coins' group it asks for), and the page checks the path against the coin.
- `docs/runbook.md` runs every hosted service on one machine on 127.0.0.1, with no reverse proxy: the browser on the
  same machine (layout a) or through `ssh -L` forwards (layout b).

## Hosting the page at preprod.evm-demo.umbradb.com

The page runs on the UmbraDB host (`ssh umbradb`) beside the relay, as the systemd unit `umbra-evm-page`, user
`umbra-evm-page`, on 127.0.0.1:18490 behind nginx. It uses the relay at `https://relay.umbradb.com` (preprod, no
token, and its CORS origins already allow `https://preprod.evm-demo.umbradb.com`), Midnight's public preview
proof server `https://proof-server.preview.midnight.network`, the preprod UmbraDB in a TEE, and
`https://preprod.umbradb.com` for the Merkle paths. A proof does not depend on the network a proof server is named for,
only on the circuit and the proof server's version, and the preview one proves the page's preprod transactions.

The site needs a proof server of version 9.0.2 that takes large bodies. Proof server 9.0.0 panics on every proof that
carries a circuit's keys (`500 task join error`; it still proves one that needs none), which rules out Veritee's
proof servers (`https://api.proofserver.wastedp.io` and its mainnet and preview twins, all 9.0.0 on 12-29). Midnight's
preprod proof server (`https://proof-server.preprod.midnight.network`) is 9.0.2, but its firewall answers any request
body over about 8 KB with a bare 403, so every `/check` and `/prove` that carries a circuit's keys fails. The relay can
use it only because its DUST proof needs no keys sent. `GET /version` gives a proof server's version.

The preview proof server proves account creation and every CFT operation, but not a withdrawal: its request carries a
prover key of about 570 MB, and the gateway in front of the server answers 502 without CORS headers, which the browser
reports as a CORS error. The page says so when a proof fails, and gives the Docker line for a proof server of one's own
(`http://localhost:6300` in Settings), which proves withdrawals. The page waits up to an hour for one proof.

`scripts/page-deploy.sh` ships and restarts it; `status`, `logs` and `rollback` work as the relay's `deploy.sh`'s do.
It builds the page against the linked Passport and UmbraCft builds and ships, under `/mnt/data/umbra-evm-page/app/`,
the built page (`dist/`), the host's code (`host/src/`, which has no dependencies to install) and the two builds'
circuit files (`passport/`, `cft/`):

```sh
PASSPORT_DIR=<PASSPORT_DIR> CFT_DIR=<CFT_DIR> scripts/page-deploy.sh
```

### Once, on the host

The files below are indented here only because they sit in a numbered list: write them without the indent.

1. DNS: an `A` record `preprod.evm-demo.umbradb.com` → `35.246.19.73`, the address `relay.umbradb.com` has (it has no
   `AAAA`).

2. The user and the folders (Node 24 or later is already at `/opt/node/bin/node`, for the relay):

   ```sh
   sudo useradd --system --home-dir /mnt/data/umbra-evm-page --shell /usr/sbin/nologin umbra-evm-page
   sudo install -d -o umbra-evm-page -g umbra-evm-page /mnt/data/umbra-evm-page
   sudo install -d -o "$USER" /mnt/data/umbra-evm-page-stage
   sudo install -d -m 755 /etc/umbra-evm-page
   ```

3. The settings, `/etc/umbra-evm-page/page.env` (mode 644):

   ```sh
   PAGE_HOST_ADDRESS=127.0.0.1
   PAGE_HOST_PORT=18490
   PAGE_HOST_PUBLIC_ORIGIN=https://preprod.evm-demo.umbradb.com
   PASSPORT_DIR=/mnt/data/umbra-evm-page/app/passport
   CFT_DIR=/mnt/data/umbra-evm-page/app/cft
   PAGE_HOST_NETWORK=preprod
   PAGE_HOST_RELAY=https://relay.umbradb.com
   PAGE_HOST_PROOF_SERVER=https://proof-server.preview.midnight.network
   PAGE_HOST_TEE_ATTESTATION_URL=https://attestation.preprod-tee.umbradb.com
   PAGE_HOST_TEE_WARDEN_URL=https://staging.warden.wastedp.io
   PAGE_HOST_TEE_APPLICATION_ID=dc9abfe42f01b35fec8c6ec6a551332553b6fff773f2b97f989d953939fcd5e6
   PAGE_HOST_TEE_REGISTRATION_ID=staging:561743e6484ccd4c8396bf0a212c7af51ce13358da22c9461c1c4ec38280a12e
   PAGE_HOST_UMBRADB_PATHS_URL=https://preprod.umbradb.com
   ```

   The host has no secret. One from before it read UmbraDB alone also has `PAGE_HOST_INDEXER_HTTP` here and a
   Blockfrost project id in `/etc/umbra-evm-page/secrets.env`: remove both, and the unit's second `EnvironmentFile`
   line. The host does not start while one of them is set.

   A new TEE deployment has a new registration id: change it here and restart. It is written as veritee.io keys it
   (`staging:` for the staging registry), and [veritee.io](https://veritee.io/#explorer/reg/staging:561743e6484ccd4c8396bf0a212c7af51ce13358da22c9461c1c4ec38280a12e) shows it.

4. The unit, `/etc/systemd/system/umbra-evm-page.service`:

   ```ini
   [Unit]
   Description=umbra-evm page host (preprod.evm-demo.umbradb.com)
   After=network-online.target
   Wants=network-online.target

   [Service]
   User=umbra-evm-page
   Group=umbra-evm-page
   WorkingDirectory=/mnt/data/umbra-evm-page/app
   EnvironmentFile=/etc/umbra-evm-page/page.env
   ExecStart=/opt/node/bin/node --disable-warning=ExperimentalWarning host/src/main.ts
   Restart=on-failure
   RestartSec=5
   NoNewPrivileges=true
   ProtectSystem=strict
   ProtectHome=true
   PrivateTmp=true

   [Install]
   WantedBy=multi-user.target
   ```

   ```sh
   sudo systemctl daemon-reload && sudo systemctl enable umbra-evm-page
   ```

   The first `scripts/page-deploy.sh` starts it.

5. nginx: `/etc/nginx/sites-available/preprod.evm-demo.umbradb.com`, linked into `sites-enabled/`, hand-made like the
   relay's site, with its certificate from certbot's webroot (`/var/www/certbot`; renewal already reloads nginx). It
   starts as the plain-http server alone, which answers certbot's challenge and sends everything else to https:

   ```nginx
   server {
       listen 80; listen [::]:80;
       server_name preprod.evm-demo.umbradb.com;
       location /.well-known/acme-challenge/ { root /var/www/certbot; }
       location / { return 301 https://$host$request_uri; }
   }
   ```

   Once the DNS record of step 1 resolves, get the certificate, then add the https server to the same file and
   reload (`sudo nginx -t && sudo systemctl reload nginx`):

   ```sh
   sudo certbot certonly --webroot -w /var/www/certbot -d preprod.evm-demo.umbradb.com
   ```

   ```nginx
   server {
       listen 443 ssl; listen [::]:443 ssl; http2 on;
       server_name preprod.evm-demo.umbradb.com;
       ssl_certificate /etc/letsencrypt/live/preprod.evm-demo.umbradb.com/fullchain.pem;
       ssl_certificate_key /etc/letsencrypt/live/preprod.evm-demo.umbradb.com/privkey.pem;

       location / {
           proxy_pass http://127.0.0.1:18490;
           proxy_http_version 1.1;
           proxy_set_header Host $host;                       # the host answers only preprod.evm-demo.umbradb.com
           proxy_max_temp_file_size 0;                        # stream circuit keys (up to 1.2 GB), do not spool them
       }
   }
   ```

Check it: `scripts/page-deploy.sh status` shows the network, relay, proof server and TEE registration the page gets;
open `https://preprod.evm-demo.umbradb.com`, and in the EVM wallet card press Verify UmbraDB before sharing anything.

The page was first served at `evm-demo.umbradb.com`. That name's nginx site now answers every request, on http and
https, with a 301 to the same path on `preprod.evm-demo.umbradb.com`; its certificate stays so that https links still
redirect. A browser keeps the page's accounts per origin, so an account made on the old name is restored on the new
one by its address, with one signature.
