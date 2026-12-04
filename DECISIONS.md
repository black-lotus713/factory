# Decisions

## D1: Lease ledger lock = O_EXCL lock file + serialized stale break
`tools/lib/lock.mjs`: `<home>/machine/leases.lock` created with 'wx' holding {pid, at, token}, jittered retry (60s timeout). Stale = pid dead or >30s old; breaking goes through a second 'wx' file (`leases.lock.break`) and re-checks the token, so a fresh lock is never stolen.

## D2: Ledger writes are temp + fsync + rename, retried on EPERM/EBUSY/EACCES
ESET causes transient EPERM on Windows; renames, reads and log appends retry with backoff. The log is appended under the same lock.

## D3: Only new requests are logged; re-requests and conflicts write nothing
A holder's or queued session's re-request returns its current status without touching the ledger or log, so each session has exactly one 'grant' entry (queue promotions log 'grant' with from:'queue'). RESOURCE_CONFLICT is thrown before any write.

## D4: Reconcile also revokes stale queued requests; dead statuses widened
Queued entries whose session is gone are revoked (logged with was:'queued') so they can't be promoted later. Dead statuses: stopped, exited, killed, dead, failed, terminated, completed. Defaults: heavy counted/2/60 min, e2e-stack exclusive/90 min; other counted resources must declare slots.
