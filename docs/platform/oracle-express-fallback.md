# Oracle Express fallback (architecture B) — runbook

**Role:** preferred hosting fallback. Architecture **C** (existing hosting +
Cloudflare Durable Objects for quota only) is the decision; this is what happens
if Cloudflare cannot host the quota service, or if the app has to move off its
current host first.

**What it preserves:** the Express server as it is. No rewrite, no Workers port,
no new paid service. The app keeps serving picks, calibration and the data-engine
routes; only the quota backend changes from "Cloudflare object over HTTPS" to
"SQLite on the box".

**What is not done here:** nothing on the Oracle host has been read or changed
from this environment. Every command below is for OracleStebs to run, and every
number must be pasted back before anything is installed.

## 1. Capacity first — the condition on using this fallback

Run [`ops/oracle/capacity-check.sh`](../../ops/oracle/capacity-check.sh) on the
target instance. It is read-only: it prints CPU, memory, disk, load, listening
ports and the running services so ApexVoice and the existing sports apps are
visible in the same picture.

The fallback is approved to proceed only when **all** of these hold:

| Requirement | Why | If it fails |
| --- | --- | --- |
| ≥ 1 free OCPU (or ≥ 2 vCPU with < 0.7 load average) | Node serves the API; SQLite writes are cheap but not free | Stop. Resizing is a paid change and needs separate approval |
| ≥ 2 GB free RAM after current usage | `MemoryMax=1G` for SportsEdge plus page cache for SQLite | Stop |
| ≥ 20 GB free on the data volume | SQLite + WAL + 14 daily backups + release tarballs | Stop |
| ApexVoice's and the sports apps' headroom unchanged after reserving the above | This fallback must not disturb them | Stop |
| Node ≥ 20 available (or installable from the distro) | `engines` in `server/package.json` | Plan the install; no source change |

If the instance is already at its limits, the honest answer is that architecture
B does not fit on this instance without a resize, and a resize is a cost decision
for Josh — not something to absorb quietly.

Do not stop, restart, or reconfigure ApexVoice or any sports application as part
of this work. SportsEdge gets its own user, its own unit and its own directory.

## 2. Layout

```
/srv/sportsedge/
  releases/<git-sha>/          # immutable build, one directory per deploy
  current -> releases/<sha>    # symlink the service runs from
  shared/
    sportsedge.env             # 0600, secrets, never in git
    data/quota.db              # SQLite, on the persistent volume
    backups/                   # nightly dumps, 14 kept
```

`/srv` must be on the **persistent block volume**, not the boot volume: boot
volumes are replaced on some maintenance operations. Confirm with `df /srv`
before the first deploy and record the device in the capacity table.

## 3. Persistent storage and the quota

SQLite is the quota's home in this architecture. Two rules make it correct:

1. **One writer, real transactions.** `BEGIN IMMEDIATE`, then read → decide →
   write with the same `applyReservation` function the Cloudflare object uses.
   Never a read-then-write outside a transaction: that is the race the durable
   store exists to remove.
2. **`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;`** on open. A crash must
   not lose a committed charge; the cost is one fsync per reservation, which at
   ≤ 200 reservations/day is nothing.

The same request-id ledger table applies: `(account_id, request_id) PRIMARY KEY`,
10-minute TTL, prune on write. It is what makes a retried reservation free.

**Not written yet.** `server/src/lib/dataEngine/sqliteQuotaStore.ts` (≈ 80 lines
implementing the existing `QuotaStore` interface) plus one migration and a
port of the 18 acceptance checks. That is deliberately out of scope here: the
fallback is prepared, not built, because architecture C is the decision and
building a second backend now would be a rewrite in search of a reason.
Estimate: one day plus review, reusing every test that already exists.

## 4. Resource limits

[`ops/oracle/sportsedge.service`](../../ops/oracle/sportsedge.service) pins the
app so it cannot starve its neighbours:

| Limit | Value | Effect |
| --- | --- | --- |
| `MemoryMax` / `MemoryHigh` | 1G / 800M | the kernel kills and restarts this unit, not ApexVoice |
| `CPUQuota` | 150% | 1.5 cores worst case |
| `TasksMax` | 256 | a runaway loop cannot exhaust the process table |
| `Restart=on-failure`, `RestartSec=5` | — | crash loop is visible in `systemctl status` |
| `ProtectSystem=strict`, `ReadWritePaths=/srv/sportsedge/shared` | — | the app cannot write its own code or the rest of the disk |
| `NoNewPrivileges`, `PrivateTmp`, `ProtectHome` | — | standard hardening, no cost |

Also cap what the app can write outside its directory:

```sh
sudo journalctl --vacuum-size=200M
# /etc/systemd/journald.conf → SystemMaxUse=500M
```

A full disk is the most likely way one app takes down the others, so it gets a
limit in both directions: the app's writes and the journal's.

## 5. Backups and a restore that has been tried

[`ops/oracle/sportsedge-backup.sh`](../../ops/oracle/sportsedge-backup.sh) runs
nightly from a systemd timer (or cron) as the `sportsedge` user:

- `sqlite3 "$DB" ".backup ..."` (a consistent copy while the app runs — copying
  the file with `cp` is not safe with WAL),
- `PRAGMA integrity_check` on the copy, refusing to keep a dump that fails,
- gzip + sha256, 14 daily copies retained,
- optional offsite copy with `rclone` if a remote is configured — the free tier
  of an existing account, no new spend.

[`ops/oracle/sportsedge-restore.sh`](../../ops/oracle/sportsedge-restore.sh)
requires `--confirm`, stops the unit, restores a chosen dump, checks integrity,
starts the unit and prints the first `/api/data-engine` result. A backup that has
never been restored is a hope; run this drill once before the first real incident
and record the date.

## 6. Authentication and networking

- **TLS and ingress through Cloudflare Tunnel** (`cloudflared`). No inbound port
  is opened, so the instance's public IP exposes nothing new and the app is
  reachable only through the tunnel's hostname. This also keeps the fallback
  inside the existing Cloudflare account instead of adding a certificate process.
- **Firewall:** `ufw default deny incoming`, allow SSH only from the bastion or
  through the tunnel. If OracleStebs's policy is already stricter, keep it.
- **App auth:** the existing SportsEdge session auth stays as it is. The quota
  service's shared secret is a *server-to-server* credential and is not user
  auth; it lives in `sportsedge.env` (0600, `sportsedge` only) and is never sent
  to a browser.
- **`SPORTSEDGE_SHARED_ENV=true`** must be set on this host. Without it, an unset
  `QUOTA_STORE` would fall back to the in-process counter — the exact bug the
  durable work removed. With it, a missing durable backend resolves to a
  refusing store and provider reads fail closed.

## 7. Rollback

Two independent rollbacks, because they fail for different reasons:

| Failure | Rollback | Time |
| --- | --- | --- |
| Bad release | `ln -sfn releases/<previous-sha> /srv/sportsedge/current && sudo systemctl restart sportsedge` | ~10 s |
| Corrupt or wrong data | `ops/oracle/sportsedge-restore.sh --confirm backups/<file>.gz` | ~1 min |
| Quota store misbehaving | unset `QUOTA_STORE` → refusing store → provider reads refused with `degraded: true`; the rest of the API keeps serving | instant |

The third row is deliberate: there is no "run without quota" mode in a shared
environment, because that is how a provider account gets spent.

## 8. Migration path (only if B is chosen)

1. OracleStebs confirms capacity (§1) and the volume path.
2. Build once on the host: `npm ci && npm run build:server` in the release
   directory; the fixed Node version is recorded in the release README.
3. Write and review the SQLite store (§3); it must pass the same 18 acceptance
   checks, run against the local service.
4. Point the app at it with `QUOTA_STORE=durable` and the new local backend behind
   the same interface, so the switch is one variable and the rollback is one
   variable. There is no `QUOTA_STORE` value that means "run without quota": in a
   shared environment an unset or unknown value resolves to a refusing store, and
   provider reads fail closed.
5. Keep the Cloudflare Worker deployed but unused for 30 days. If B is reverted,
   the object still holds the day's counters and the app can be pointed back.

## 9. What this costs

Zero additional monthly cost **if** the instance already has the capacity in §1
and the block volume already exists. A resize, a new block volume, a second
instance or a paid Node host is a new charge and is out of scope without
approval.
