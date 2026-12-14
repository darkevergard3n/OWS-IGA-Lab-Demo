# IGA Bridge: Entra ID → BeyondTrust Pathfinder governance demo

A Node.js web app that acts the way Huawei OWS (or any IGA) has to act to govern BeyondTrust Password Safe on Pathfinder.

```
                         Microsoft Graph                 SCIM (users, groups, membership)
 OWS / IGA Bridge  ───────────────────────────►  Entra ID  ─────────────────────────────►  BeyondTrust Pathfinder
   (this app)        create user / group,                   SAML (sign-in)                (Password Safe users/groups)
        │            membership, JIT add/remove,
        │            app assignment, provision-on-demand
        │
        └──── Password Safe API v3 (direct) ─────────────────────────────────────────────►  smart groups, assets,
              runs AS the real user via RunAs                                               managed systems/accounts,
                                                                                            rotation, requests, approvals
```

**Rule of the design:** identities never get created in BeyondTrust directly. Pathfinder cannot bulk-create local users through the API, so every user, group and membership is written to Entra ID and reaches BeyondTrust over SCIM. Only privileged objects (assets, systems, accounts) and access requests use the BeyondTrust API.

## Run it

Requires Node.js 20 or later.

```bash
npm install
cp .env.example .env      # MOCK_ENTRA=true and MOCK_BT=true by default
npm start                 # http://localhost:3000
```

1. Open `/register`. The first account becomes **admin**. Put `dewi.lestari@telco.co.id` as its BeyondTrust RunAs identity so it can approve in the demo.
2. Register a second account. It gets the **operator** role. Use it to raise requests, because segregation of duties stops you approving your own request.

Mock mode seeds four Entra users, three `BT-Telco-*` groups, five smart rules (one is "Finance Servers", which the app must hide), assets, systems and accounts. A user counts as "provisioned in BeyondTrust" only if they are in a group assigned to the BeyondTrust enterprise app, the same as real SCIM. Data lives in `data/`; delete that folder to reset.

## Modules

| Page | What it does | API used |
|---|---|---|
| Login / Register | Local admin accounts (bcrypt). Roles: admin, operator, approver | – |
| Users | List, create (first name, last name, email, groups), edit, disable, delete; temporary password shown once | Graph `/users`, `/groups/{id}/members/$ref` |
| Groups | List with members and BeyondTrust scope, create (name, members, assign to BT app), edit, delete | Graph `/groups`, `/servicePrincipals/{id}/appRoleAssignedTo` |
| JIT assignment | Start now or at a set time, duration in days/hours/minutes, removed automatically at expiry; cancel/revoke early | Graph membership + `provisionOnDemand` |
| Assets & accounts | Only smart groups whose title contains `telco`, listed by type (Asset / Managed System / Managed Account). Each smart group shows only its own members. Create, edit, delete; rotate passwords from Managed Account smart groups | `SmartRules?type=`, `SmartRules/{id}/Assets|ManagedSystems|ManagedAccounts`, `Workgroups/{id}/Assets`, `Assets/{id}/ManagedSystems`, `ManagedSystems/{id}/ManagedAccounts`, `ManagedAccounts/{id}/Credentials/Change` |
| Session requests | Raise a request on behalf of an Entra user; check in | `POST/GET Requests`, `PUT Requests/{id}/Checkin` (RunAs requester) |
| Approvals | IGA-stage approval and BeyondTrust approval; also the approver's native BeyondTrust queue | `PUT Requests/{id}/Approve|Deny` (RunAs approver), `GET Requests?queue=app` |
| Audit trail | Every create/edit/delete, membership, JIT, rotation, request, approval and login, filterable, with CSV export | local append-only log |

## Answers to the design questions

**Can the webapp create assets, managed systems and managed accounts? Yes.** It is three dependent calls, and the form collects what each one needs:
- Asset: `POST Workgroups/{id}/Assets` (name and IP required).
- Managed system: `POST Assets/{assetId}/ManagedSystems` needs a **platform**, a **password policy**, and a **functional account** when auto-management is on (BeyondTrust rejects it without one), plus the change schedule. The dropdowns come from `GET Platforms`, `GET FunctionalAccounts` and `GET PasswordRules`.
- Managed account: `POST ManagedSystems/{id}/ManagedAccounts`. The app always sets **ApiEnabled = true**. Without it the account cannot be requested or rotated through the API.

There is one catch you should say out loud in the demo. **You cannot put an asset "into" a smart group.** Smart groups are rule-based. The new asset appears only if it matches the rule, for example its name starts with `TLC-` or it carries a "Telco" attribute. After creating the asset, the app calls `POST SmartRules/{id}/Process` and tells you if the asset did not land in the group. Set `BT_TELCO_ASSET_PREFIX` or `BT_TELCO_ATTRIBUTE_ID` to match your rule.

**Smart groups are independent by type.** BeyondTrust has separate Asset, Managed System and Managed Account smart rules. The app reads each one only through its own endpoint (`SmartRules/{id}/Assets`, `/ManagedSystems`, `/ManagedAccounts`) and never derives children from parents, because an asset smart group says nothing about which systems or accounts are governed. In practice:
- Every write is checked against the smart group it was started from (type and membership).
- A new managed system picks its asset from the telco Asset smart groups. A new managed account picks its system from the telco Managed System smart groups. The new object only appears in the smart group if the rule matches it; the app reprocesses the rule and warns you if it didn't.
- Session requests and rotation only use Managed Account smart groups, which is also where Requestor and Approver roles are normally granted.

**Can the webapp request a session for a user? Yes, through impersonation, which BeyondTrust supports natively.** `POST Requests` always creates the request for the authenticated user, so the app authenticates as the end user:
- OAuth (API Access Policy, the usual choice on Pathfinder): add a `RunAs: <username>` header. BeyondTrust only lets the application user impersonate users **in the same group as the application user**, so plan the group design around that.
- API key (PS-Auth): `runas=<username>` in the Authorization header, with "user override" allowed on the registration.

For this to work, the requester must already exist in BeyondTrust through SCIM, be in a group that has the **Requestor** role on the telco smart group, and the account must be API-enabled. BeyondTrust's own audit then shows the real requester, not a shared service account. That is the main reason to prefer RunAs over a "service account requests everything" design.

The app does **not** retrieve or show passwords. The user opens the approved request in the BeyondTrust portal (or launches the RDP/SSH session there). An IGA that displays privileged passwords would be a weaker control than the PAM it governs.

**Where should approval live? My recommendation: approve in the IGA, enforce and record in BeyondTrust.** Both modes are built in (`APPROVAL_MODE`):

- `iga` (default, recommended for the OWS story): the request waits in the webapp. When an approver approves it, the app submits it to BeyondTrust as the requester, then approves it in BeyondTrust as the approver's own identity (their "BT RunAs"). The business decision sits in OWS. BeyondTrust still enforces the access policy and records who approved. If the BeyondTrust access policy for the telco smart groups auto-approves, the second step simply has nothing to do.
- `beyondtrust`: the request goes straight to BeyondTrust and approvers act on BeyondTrust's approver queue through the webapp. Use this if the client wants BeyondTrust to stay the only approval authority.

In both modes, approvers must be real BeyondTrust users with the Approver role on the smart group, and nobody can approve their own request. Avoid one shared "approver" service identity: it makes BeyondTrust's audit useless.

**JIT timing caveat.** Entra provisions to BeyondTrust on a fixed cycle, about every 40 minutes. A 30-minute JIT grant could therefore start and end without BeyondTrust ever seeing it. The app calls Graph `provisionOnDemand` after every add or remove to push the change immediately. Microsoft limits that call to 5 per 10 seconds and 5 members per group call. Configure `ENTRA_BT_SYNC_JOB_ID` and `ENTRA_BT_SYNC_RULE_ID` to enable it.

## Going live

### Entra ID app registration (client credentials)
Application permissions, admin-consented: `User.ReadWrite.All`, `Group.ReadWrite.All`, `GroupMember.ReadWrite.All`, `AppRoleAssignment.ReadWrite.All`, `Application.Read.All`, `Synchronization.ReadWrite.All`.
Set `MOCK_ENTRA=false`, `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET`, `ENTRA_UPN_DOMAIN` (a verified domain), `ENTRA_BT_SP_ID` (Object ID of the BeyondTrust enterprise app). Find the provisioning IDs with:
```
GET /servicePrincipals/{ENTRA_BT_SP_ID}/synchronization/jobs              -> jobs[].id
GET /servicePrincipals/{ENTRA_BT_SP_ID}/synchronization/jobs/{id}/schema  -> synchronizationRules[].id
```

### BeyondTrust (Pathfinder)
1. Configure the Entra SCIM + SAML integration (already the target design). Set provisioning scope to "assigned users and groups".
2. Create an **API Access Policy** registration and an application user (OAuth client ID and secret). Give its group these permissions: Password Safe System Management, Account Management, Asset Management, Smart Rule read, and Credentials Manager on the telco smart groups.
3. Make sure requesters and approvers can be impersonated (same group rule above).
4. One-time step in BeyondTrust: give each SCIM-provisioned `BT-Telco-*` group its role (Requestor, Approver, ISA) on the telco smart groups, and set up the access policy. SCIM carries membership, not role mappings.
5. Set `MOCK_BT=false`, `BT_BASE_URL=https://<tenant>.ps.beyondtrustcloud.com/BeyondTrust/api/public/v3`, `BT_AUTH_MODE=oauth`, `BT_CLIENT_ID`, `BT_CLIENT_SECRET`.

For an on-prem instance with a private CA, start Node with `NODE_EXTRA_CA_CERTS=/path/ca.pem`. Do not disable TLS checks.

## Things to verify on the live tenant
- The username format that SCIM creates in BeyondTrust (UPN or `domain\user`). RunAs must match it exactly. The app uses the UPN.
- `GET SmartRules/{id}/Assets` and `/ManagedSystems` cover asset- and system-based rules. For managed-account-type smart rules, the app collects accounts through the systems in the rule; check the counts against the BeyondInsight console.
- Response field names of `GET Requests` (Status, RequestorName). The docs don't publish the schema, so the status sync in `routes/requests.js` reads them defensively.

## Production gaps (this is a demo)
JSON file storage (swap `src/db.js` for PostgreSQL), no CSRF tokens, no MFA on webapp login, a single-process scheduler (needs a lock for multiple instances), and secrets in `.env` (move to Vault or Key Vault).

## Project layout
```
src/server.js               Express app, wiring
src/config.js               all settings (.env)
src/db.js                   JSON store (admins, jit, requests, audit)
src/services/graph.js       Entra ID client (live + mock)
src/services/beyondtrust.js Password Safe client (OAuth/PS-Auth, per-RunAs sessions; live + mock)
src/services/scheduler.js   JIT engine
src/services/audit.js       audit log
src/routes/*.js             pages
views/*.ejs                 UI
```
