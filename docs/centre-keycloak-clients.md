# eagle-centre Keycloak clients

The three service accounts the `/centre/*` slice uses on the `eao-epic` realm: what each is granted,
why, and how its secret is handled. The grants are made in the Keycloak console, so nothing in this
repo creates them — this file is the declaration of what they are agreed to be, and
`src/centre/keycloak-grants.js` is the same set in code.

It is here because every authorization check in the slice sits in front of these accounts. Writing
the grant down is what makes that privilege reviewable: a change to it has to show up here and in
`src/centre/keycloak-grants.js`, which a test holds to the same set.

## The clients

| Client id | Used for | Service-account roles |
|---|---|---|
| `demi-centre-read` | Admin API reads: users, groups, group members, group attributes | `realm-management:view-users` |
| `demi-centre-manage` | Admin API writes: group membership and the user `enabled` flag | `realm-management:manage-users` |
| `demi-centre-submit` | A token for EPIC.submit's own API | none — never calls the Admin API |

`view-users` carries `query-users` and `query-groups`, so it does not need either separately.

### Why `manage-users` is realm-wide

Settled on 2026-12-22. `manage-users` is a realm-wide role, and Keycloak-side fine-grained admin
permissions are **not** being pursued:

- eagle-centre is the intended control surface for access administration.
- The per-application rules — who may administer which app, which levels are grantable, the DST admin
  guards — are enforced in this codebase, not in Keycloak.
- Scoping the role in Keycloak would only constrain someone working around Centre in the console, and
  anyone who can do that can change the scoping too.

The decision moves the weight onto two other things, which is why they are treated the way they are:

- **the audit trail**, which is the record of what the account did. Refused actions are recorded as
  well as successful ones (`src/centre/refusal.js`), and the slice will not start without somewhere
  to put the rows (`src/centre/audit-guard.js`).
- **the secrets**, below.

Do not re-open this as "the manage client is over-granted". If the grant itself needs revisiting, it
is a decision to take again, not a defect to fix.

### Checking a client's grant

The console shows it under the client → **Service accounts roles**. A missing role shows up at
runtime as a bare 403 from the Admin API with nothing to say which role is wanted, so `adminCall`
turns a 403 into a line naming the expected grant and pointing back here
(`src/centre/keycloak-admin.js`). The caller still sees a flat 502: a Keycloak status never reaches
a response.

## Secrets

| Secret | Key Vault name |
|---|---|
| `demi-centre-read` client secret | `centre-kc-read-secret` |
| `demi-centre-manage` client secret | `centre-kc-manage-secret` |

Both are named in `optionalSecretNames` in the environment's param file, which is the list
`scripts/infra-preflight.sh` checks the live vault against. A name missing from that list is a secret
nothing verifies exists, and a Key Vault reference to a missing secret leaves the app setting
unresolved — which `secretFromEnv` reads as an empty string, not as an error, so the client id stays
set, every write mints a token with an empty secret, and the route 502s.

Neither is rotatable by `src/secret-rotator`: only a new value minted at Keycloak replaces one. Both
therefore carry the vault tag **`rotation: manual`**, which keeps `renew()` away from them
(`src/secret-rotator/rotate.js`). Without the tag, `renew()` would rewrite the same value with the
expiry pushed out 89 days on an hourly pass, permanently ahead of the vault's 30-day
`SecretNearExpiry` alert, and the alert would never fire.

### Replacing one by hand

1. In the Keycloak console, client → **Credentials** → **Regenerate**.
2. Set the new value in the vault, keeping the tag and setting a real expiry:
   `az keyvault secret set --vault-name demi-kv-<env> --name centre-kc-manage-secret --value <new> --expires <date> --tags rotation=manual`
3. Restart the Function app. `src/centre/settings.js` reads these straight from `process.env`, which
   the Functions platform resolves once at start, so centre writes keep using the old value until it
   restarts.
