# IGA Bridge: Entra ID → BeyondTrust Pathfinder governance demo

> **USE THIS GUIDE AT YOUR OWN RISK.**
>
> This guide is based on personal experimentation, practical implementation, and trial-and-error testing. It is **not an official implementation guide, nor is it reviewed, validated, certified, or endorsed by Microsoft or BeyondTrust.**
>
> I do not recommend treating this guide as your primary technical reference. Do not blindly copy and paste the examples (*pek-ketiplek*) into a production environment.
>
> Every environment has its own configuration, security policies, permissions, API versions, and operational constraints. You are responsible for understanding what each API endpoint does, what permissions it requires, and the potential risks and consequences of executing it.
>
> Before implementing anything:
>
> - Understand the purpose and behavior of every API endpoint.
>
> - Verify the required permissions, authentication methods, and authorization scopes.
>
> - Understand the potential impact of each HTTP method, particularly POST, PUT, PATCH, and DELETE.
>
> - Test in a controlled, non-production environment whenever possible.
>
> - Protect API credentials, access tokens, and sensitive responses.
>
> - Validate the implementation against your actual BeyondTrust and Microsoft environments. \*\***Official Documentation & References**
>
> For accurate technical specifications and implementation guidance, always refer to the official documentation: \*\***1. BeyondTrust Password Safe / BeyondInsight API**
>
> - [BeyondTrust – Password Safe API Documentation](https://docs.beyondtrust.com/bips/reference/beyondinsight-and-password-safe-api-usage)
>
> - [BeyondTrust – Password Safe API Reference](https://docs.beyondtrust.com/bips/v26.1/docs/password-safe-apis)\*\***2. Microsoft Graph API**
>
> - [Microsoft Learn – Use the Microsoft Graph API](https://learn.microsoft.com/en-us/graph/use-the-api)
>
> - [Microsoft Learn – Authentication and Authorization](https://learn.microsoft.com/en-us/graph/auth/)
>
> - [Microsoft Learn – Permissions Reference](https://learn.microsoft.com/en-us/graph/permissions-reference)
>
> - [Microsoft Learn – Permissions Overview and Best Practices](https://learn.microsoft.com/en-us/graph/permissions-overview)\*\***Final Note**
>
> Use this guide as a learning resource and implementation reference, not as a substitute for official documentation, security assessment, or technical judgment. \*\***Understand what you execute. Never execute an API call simply because it works in someone else's environment.**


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

## Here we go dude!

This guide lists every external API call the IGA Bridge makes, grouped by module and function. For each call it gives:

- the HTTP method and endpoint,
- the permission or role it needs,
- whether that permission is **READ-ONLY** or **READ-WRITE**,
- a link to the official Microsoft or BeyondTrust documentation the call is based on.

Use it when you register the app in Entra ID, set up the BeyondTrust API registration, or review the permissions with a security team.

**Legend**

| Mark | Meaning |
| --- | --- |
| 🟢 **READ** | The call only reads data. A read-only permission is enough. |
| 🔴 **WRITE** | The call creates, changes or deletes data. It needs a read-write (Full Control) permission or a role that allows the action. |
| 🟡 **ROLE** | BeyondTrust checks a Password Safe role (Requestor, Approver) on the smart group, not a feature permission. The call still changes state. |

> **Mock mode needs no permissions.** With `MOCK_ENTRA=true` and `MOCK_BT=true` (the default), no external API is called. Everything below applies only when you set them to `false`.
>
> This application has been test run and well using `MOCK_ENTRA=false `and in actual live entra ID and live beyondtrust Lab (My own lab)

---

## Contents

 1. [Permission summary (read this first)](#1-permission-summary-read-this-first)
 2. [Architecture and code map](#2-architecture-and-code-map)
 3. [Microsoft Graph module: ](#3-microsoft-graph-module-srcservicesgraphjs)`src/services/graph.js`
 4. [BeyondTrust module: ](#4-beyondtrust-module-srcservicesbeyondtrustjs)`src/services/beyondtrust.js`
 5. [Webapp modules (routes) and the APIs behind them](#5-webapp-modules-routes-and-the-apis-behind-them)
 6. [JIT scheduler: ](#6-jit-scheduler-srcservicesschedulerjs)`src/services/scheduler.js`
 7. [Preflight check: ](#7-preflight-check-scriptspreflightjs)`scripts/preflight.js`
 8. [Configuration reference (](#8-configuration-reference-env)`.env`[)](#8-configuration-reference-env)
 9. [Official documentation index](#9-official-documentation-index)
10. [Logical map: how each module behaves](#10-logical-map-how-each-module-behaves)

---

## 1. Permission summary (read this first)

### 1.1 Microsoft Entra ID: Microsoft Graph application permissions

The app signs in with **client credentials** (app-only). Every permission below is an **Application** permission and needs **admin consent**.

| Permission | Type | Used by | Needed for |
| --- | --- | --- | --- |
| `User.ReadWrite.All` | 🔴 **WRITE** | Users module | Create, update, disable and delete users. Also covers reading users. |
| `Group.ReadWrite.All` | 🔴 **WRITE** | Groups module | Create, rename and delete security groups. Also covers reading groups. |
| `GroupMember.ReadWrite.All` | 🔴 **WRITE** | Users, Groups, JIT | Add and remove group members, including JIT grants and expiry. |
| `AppRoleAssignment.ReadWrite.All` | 🔴 **WRITE** | Groups module | Assign or unassign a group to the BeyondTrust enterprise app (SCIM scope). |
| `Application.Read.All` | 🟢 **READ** | Groups, Users, JIT | Read the BeyondTrust service principal's app roles and its assignments. |
| `Synchronization.ReadWrite.All` | 🔴 **WRITE** | JIT, Users, Groups | `provisionOnDemand`: push a change to BeyondTrust now instead of waiting about 40 minutes. Optional. Without it, JIT still works, but BeyondTrust sees the change only on the next SCIM cycle. |

**Is Entra access read-only or read-write?** It is **read-write**. The app's purpose is to manage identities, groups, membership and app assignment in Entra ID. Only `Application.Read.All` is read-only.

**Least-privilege notes**

- `Group.ReadWrite.All` already allows membership changes. If you only need JIT and membership (no group create, rename or delete), replace it with `Group.Read.All` + `GroupMember.ReadWrite.All`.
- If you never create, edit or delete users from the app, replace `User.ReadWrite.All` with `User.Read.All`.
- If you do not use provision-on-demand, leave out `Synchronization.ReadWrite.All` and leave `ENTRA_BT_SYNC_JOB_ID` / `ENTRA_BT_SYNC_RULE_ID` empty.
- **Read-only set** (enough for `npm run preflight` and browsing users, groups and assignments): `User.Read.All`, `Group.Read.All`, `GroupMember.Read.All`, `Application.Read.All`.
- **Limits of application permissions:** `User.ReadWrite.All` cannot update or delete users who hold privileged admin roles. `Group.ReadWrite.All` cannot change role-assignable groups. This is by design in Entra ID. Keep the `BT-*` groups non-role-assignable.

Docs: [Microsoft Graph permissions reference](https://learn.microsoft.com/en-us/graph/permissions-reference) · [Grant admin consent](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/grant-admin-consent)

### 1.2 BeyondTrust Password Safe: API registration, feature permissions and roles

There are two kinds of BeyondTrust identity:

1. **Service identity**: the API application user (OAuth) or the `BT_SERVICE_RUNAS` user (PS-Auth). It runs the admin calls (smart groups, assets, systems, accounts, rotation). Its **group** holds the feature permissions below.
2. **Impersonated users (RunAs)**: the real requester or approver, provisioned from Entra by SCIM. Requests are created, approved, denied and checked in **as them**. They need **Password Safe roles** on the telco smart groups.

#### Feature permissions for the service identity's group

| BeyondInsight feature permission | Level needed | Why |
| --- | --- | --- |
| Smart Rule access on the **telco** smart groups | 🔴 **Read/Write** (🟢 Read if you never call `Process`) | List smart groups and their members; reprocess a rule after a create. |
| Asset Management | 🔴 **Full Control** (🟢 Read for browse only) | Create, edit and delete assets; set asset attributes. |
| Password Safe System Management | 🔴 **Full Control** (🟢 Read for browse only) | Create and delete managed systems; read platforms. |
| Password Safe Account Management | 🔴 **Full Control** (🟢 Read for browse only) | Create and delete managed accounts; read functional accounts; rotate passwords. |
| Credentials Manager role on Managed Account smart groups | 🔴 **WRITE** | Rotate (change) credentials on demand. |

#### Password Safe roles for impersonated (RunAs) users

| Role on the telco Managed Account smart group | Type | Who | Needed for |
| --- | --- | --- | --- |
| **Requestor** | 🟡 **ROLE** (creates/changes requests) | End users (requesters) | `POST Requests`, `GET Requests` (own queue), `PUT Requests/{id}/Checkin` |
| **Approver** | 🟡 **ROLE** (changes requests) | Approvers | `GET Requests?queue=app`, `PUT Requests/{id}/Approve`, `PUT Requests/{id}/Deny` |

**Is BeyondTrust access read-only or read-write?** It is **read-write** for the full app: assets, managed systems, managed accounts, rotation and requests are all writes. A **read-only** setup (Read on Smart Rules, Asset Management, System Management and Account Management) is enough for `npm run preflight` and for browsing the Assets & accounts pages.

**Other BeyondTrust requirements**

- **API registration**: an **API Access Policy** (OAuth, `BT_AUTH_MODE=oauth`) with an application user, or an **API Key Policy** (`BT_AUTH_MODE=pskey`) with **User override** allowed so that `runas` can change per call.
- **Impersonation rule (OAuth)**: the application user can only impersonate users **in the same BeyondTrust group** as itself.
- **Managed accounts must be API-enabled** (`ApiEnabled = true`). The app sets this on every account it creates.
- **Role mapping is a one-time manual step.** SCIM carries users, groups and membership, not role assignments. Give each SCIM-provisioned `BT-Telco-*` group its Requestor or Approver role on the telco smart groups in BeyondInsight.

Docs: [API registration (Pathfinder)](https://docs.beyondtrust.com/bips/v25.3/docs/pathfinder-api-registration) · [Configure API registration](https://docs.beyondtrust.com/bips/docs/ps-configure-api-registration) · [Role-based access](https://docs.beyondtrust.com/bips/v24.3/docs/ps-configure-role-based-access) · [Configuration: Groups](https://docs.beyondtrust.com/bips/v25.3/docs/bi-cloud-configure-groups)

---

## 2. Architecture and code map

```
                         Microsoft Graph                 SCIM (users, groups, membership)
 OWS / IGA Bridge  ───────────────────────────►  Entra ID  ─────────────────────────────►  BeyondTrust Pathfinder
   (this app)        users, groups, membership,              SAML (sign-in)
        │            app assignment, provisionOnDemand
        │
        └──── Password Safe Public API v3 (direct) ──────────────────────────────────────►  smart groups, assets,
              admin calls as service identity; requests as the real user (RunAs)             systems, accounts, requests
```

| File | Role | External API |
| --- | --- | --- |
| `src/services/graph.js` | Entra ID client (live + mock) | Microsoft Graph v1.0 |
| `src/services/beyondtrust.js` | Password Safe client (OAuth or PS-Auth; one session per RunAs identity; live + mock) | BeyondTrust Public API v3 |
| `src/services/scheduler.js` | JIT engine (activate and expire grants) | via `graph.js` |
| `src/routes/users.js` | Users module | via `graph.js` |
| `src/routes/groups.js` | Groups module | via `graph.js` |
| `src/routes/jit.js` | JIT assignment module | via `graph.js` + scheduler |
| `src/routes/pam.js` | Assets & accounts module | via `beyondtrust.js` |
| `src/routes/requests.js` | Session requests + approvals | via `beyondtrust.js` + `graph.js` |
| `src/routes/auth.js`, `audit.js` | Login, dashboard, audit trail | none (local only) |
| `scripts/preflight.js` | Live connectivity and permission check | both (read-only) |

For the step-by-step behaviour of each module (flows, decisions, states and error handling), see [section 10](#10-logical-map-how-each-module-behaves).

---

## 3. Microsoft Graph module: `src/services/graph.js`

**Base URL:** `https://graph.microsoft.com/v1.0`**Common behaviour**

- `g(method, path, body)` adds the bearer token, parses JSON, and throws `Graph <METHOD> <path> -> <status>: <message>` on errors.
- `pageAll(path)` follows `@odata.nextLink` and stops at 2,000 items (demo safety cap).
- Search calls send `ConsistencyLevel: eventual` with `$count=true`, which Graph requires for `$search` on directory objects.

Docs: [Paging](https://learn.microsoft.com/en-us/graph/paging) · [Advanced queries on directory objects (](https://learn.microsoft.com/en-us/graph/aad-advanced-queries)`ConsistencyLevel`[, ](https://learn.microsoft.com/en-us/graph/aad-advanced-queries)`$search`[, ](https://learn.microsoft.com/en-us/graph/aad-advanced-queries)`$count`[)](https://learn.microsoft.com/en-us/graph/aad-advanced-queries) · [Throttling](https://learn.microsoft.com/en-us/graph/throttling)

### 3.1 Authentication: `getToken()`

| Item | Value |
| --- | --- |
| Endpoint | `POST https://login.microsoftonline.com/{ENTRA_TENANT_ID}/oauth2/v2.0/token` |
| Body | `grant_type=client_credentials`, `client_id`, `client_secret`, `scope=https://graph.microsoft.com/.default` |
| Permission | None (returns a token carrying the admin-consented app permissions) |
| Caching | Token reused until 60 seconds before expiry |

Docs: [OAuth 2.0 client credentials flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow)

### 3.2 Users

| Function | Method + endpoint | Permission (least → used) | R/W | Official doc |
| --- | --- | --- | --- | --- |
| `listUsers(search)` | `GET /users?$select=…&$top=200[&$search="displayName:x" OR "userPrincipalName:x"&$count=true]` | `User.Read.All` | 🟢 READ | [List users](https://learn.microsoft.com/en-us/graph/api/user-list?view=graph-rest-1.0) |
| `getUser(id)` | `GET /users/{id}?$select=…` | `User.Read.All` | 🟢 READ | [Get user](https://learn.microsoft.com/en-us/graph/api/user-get?view=graph-rest-1.0) |
| `getUserGroups(id)` | `GET /users/{id}/memberOf/microsoft.graph.group?$select=id,displayName` | `User.Read.All` + `GroupMember.Read.All` | 🟢 READ | [List memberOf](https://learn.microsoft.com/en-us/graph/api/user-list-memberof?view=graph-rest-1.0) |
| `createUser({givenName, surname, email, upn})` | `POST /users` with `passwordProfile.forceChangePasswordNextSignIn=true` and a generated 16-character password | `User.ReadWrite.All` | 🔴 WRITE | [Create user](https://learn.microsoft.com/en-us/graph/api/user-post-users?view=graph-rest-1.0) |
| `updateUser(id, patch)` | `PATCH /users/{id}` (name, department, `accountEnabled` to disable) | `User.ReadWrite.All` | 🔴 WRITE | [Update user](https://learn.microsoft.com/en-us/graph/api/user-update?view=graph-rest-1.0) |
| `deleteUser(id)` | `DELETE /users/{id}` (soft delete; restorable for 30 days) | `User.ReadWrite.All` | 🔴 WRITE | [Delete user](https://learn.microsoft.com/en-us/graph/api/user-delete?view=graph-rest-1.0) |

Notes:

- The UPN defaults to `<local-part>@ENTRA_UPN_DOMAIN`. That domain must be a verified domain in the tenant.
- The temporary password is returned to the UI once and never stored.

### 3.3 Groups and membership

| Function | Method + endpoint | Permission | R/W | Official doc |
| --- | --- | --- | --- | --- |
| `listGroups(search)` | `GET /groups?$filter=securityEnabled eq true and startswith(displayName,'BT-')&$count=true&$top=200[&$search=…]` | `Group.Read.All` (or `GroupMember.Read.All`) | 🟢 READ | [List groups](https://learn.microsoft.com/en-us/graph/api/group-list?view=graph-rest-1.0) |
| `getGroup(id)` | `GET /groups/{id}?$select=…` | `Group.Read.All` | 🟢 READ | [Get group](https://learn.microsoft.com/en-us/graph/api/group-get?view=graph-rest-1.0) |
| `listGroupMembers(id)` | `GET /groups/{id}/members/microsoft.graph.user?$select=…` | `GroupMember.Read.All` | 🟢 READ | [List group members](https://learn.microsoft.com/en-us/graph/api/group-list-members?view=graph-rest-1.0) |
| `createGroup({displayName, description})` | `POST /groups` (`securityEnabled=true`, `mailEnabled=false`) | `Group.ReadWrite.All` (or `Group.Create`) | 🔴 WRITE | [Create group](https://learn.microsoft.com/en-us/graph/api/group-post-groups?view=graph-rest-1.0) |
| `updateGroup(id, patch)` | `PATCH /groups/{id}` | `Group.ReadWrite.All` | 🔴 WRITE | [Update group](https://learn.microsoft.com/en-us/graph/api/group-update?view=graph-rest-1.0) |
| `deleteGroup(id)` | `DELETE /groups/{id}` | `Group.ReadWrite.All` | 🔴 WRITE | [Delete group](https://learn.microsoft.com/en-us/graph/api/group-delete?view=graph-rest-1.0) |
| `addMember(groupId, userId)` | `POST /groups/{id}/members/$ref` with `{"@odata.id": ".../directoryObjects/{userId}"}`. Idempotent: "already exists" is ignored. | `GroupMember.ReadWrite.All` | 🔴 WRITE | [Add member](https://learn.microsoft.com/en-us/graph/api/group-post-members?view=graph-rest-1.0) |
| `removeMember(groupId, userId)` | `DELETE /groups/{id}/members/{userId}/$ref`. Idempotent: 404 is ignored. | `GroupMember.ReadWrite.All` | 🔴 WRITE | [Remove member](https://learn.microsoft.com/en-us/graph/api/group-delete-members?view=graph-rest-1.0) |

### 3.4 BeyondTrust enterprise app assignment (SCIM scope)

The BeyondTrust enterprise app provisions **"assigned users and groups"**. Assigning a group to the app is what puts its members into BeyondTrust.

| Function | Method + endpoint | Permission | R/W | Official doc |
| --- | --- | --- | --- | --- |
| `listBtAppAssignments()` | `GET /servicePrincipals/{ENTRA_BT_SP_ID}/appRoleAssignedTo?$top=999` | `Application.Read.All` | 🟢 READ | [List appRoleAssignedTo](https://learn.microsoft.com/en-us/graph/api/serviceprincipal-list-approleassignedto?view=graph-rest-1.0) |
| `resolveAppRoleId()` | `GET /servicePrincipals/{ENTRA_BT_SP_ID}?$select=appRoles`. Picks the first enabled user role that is not `msiam_access`, unless `ENTRA_BT_APP_ROLE_ID` is set. | `Application.Read.All` | 🟢 READ | [Get servicePrincipal](https://learn.microsoft.com/en-us/graph/api/serviceprincipal-get?view=graph-rest-1.0) |
| `assignToBtApp(principalId)` | `POST /servicePrincipals/{ENTRA_BT_SP_ID}/appRoleAssignedTo` with `{principalId, resourceId, appRoleId}` | `AppRoleAssignment.ReadWrite.All` + `Application.Read.All` | 🔴 WRITE | [Grant appRoleAssignment](https://learn.microsoft.com/en-us/graph/api/serviceprincipal-post-approleassignedto?view=graph-rest-1.0) |
| `unassignFromBtApp(principalId)` | `GET` assignments, then `DELETE /servicePrincipals/{ENTRA_BT_SP_ID}/appRoleAssignedTo/{assignmentId}` | `AppRoleAssignment.ReadWrite.All` | 🔴 WRITE | [Delete appRoleAssignedTo](https://learn.microsoft.com/en-us/graph/api/serviceprincipal-delete-approleassignedto?view=graph-rest-1.0) |
| `btProvisionedUserIds()` *(helper)* | Builds the set of users in BeyondTrust scope: direct user assignments plus members of assigned groups. Uses `listBtAppAssignments` and `listGroupMembers`. | `Application.Read.All` + `GroupMember.Read.All` | 🟢 READ | (see the two calls above) |
| `listBtAssignedGroups()` *(helper)* | Groups assigned to the BeyondTrust app, regardless of the `BT-` prefix | `Application.Read.All` (+ `Group.Read.All`) | 🟢 READ | (see above) |

Background: [Assign users and groups to an application](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/assign-user-or-group-access-portal) · [Scoping users or groups to be provisioned](https://learn.microsoft.com/en-us/entra/identity/app-provisioning/define-conditional-rules-for-provisioning-user-accounts)

### 3.5 Provision on demand

| Function | Method + endpoint | Permission | R/W | Official doc |
| --- | --- | --- | --- | --- |
| `provisionOnDemand({userId, groupId, memberIds})` | `POST /servicePrincipals/{ENTRA_BT_SP_ID}/synchronization/jobs/{ENTRA_BT_SYNC_JOB_ID}/provisionOnDemand` with `parameters[{ruleId, subjects}]` | `Synchronization.ReadWrite.All` | 🔴 WRITE | [synchronizationJob: provisionOnDemand](https://learn.microsoft.com/en-us/graph/api/synchronization-synchronizationjob-provisionondemand?view=graph-rest-1.0) |

- It is skipped (`{skipped: …}`) if the job ID or rule ID is not set.
- Microsoft limits: **5 calls per 10 seconds**, and a group call handles **at most 5 members**. The code sends only the first 5 `memberIds`.
- Why it matters: Entra provisions to BeyondTrust about every 40 minutes. A short JIT grant could start and end without BeyondTrust seeing it. See [How provisioning works](https://learn.microsoft.com/en-us/entra/identity/app-provisioning/how-provisioning-works) and [Provision on demand](https://learn.microsoft.com/en-us/entra/identity/app-provisioning/provision-on-demand).

**One-time lookups for the** `.env` **values** (run once by an admin, for example in Graph Explorer; not called by the app):

| Lookup | Endpoint | Permission | R/W | Official doc |
| --- | --- | --- | --- | --- |
| Job ID → `ENTRA_BT_SYNC_JOB_ID` | `GET /servicePrincipals/{ENTRA_BT_SP_ID}/synchronization/jobs` | `Synchronization.Read.All` | 🟢 READ | [List synchronization jobs](https://learn.microsoft.com/en-us/graph/api/synchronization-synchronization-list-jobs?view=graph-rest-1.0) |
| Rule ID → `ENTRA_BT_SYNC_RULE_ID` | `GET /servicePrincipals/{ENTRA_BT_SP_ID}/synchronization/jobs/{jobId}/schema` → `synchronizationRules[].id` | `Synchronization.Read.All` | 🟢 READ | [Get synchronizationSchema](https://learn.microsoft.com/en-us/graph/api/synchronization-synchronizationschema-get?view=graph-rest-1.0) |

---

## 4. BeyondTrust module: `src/services/beyondtrust.js`

**Base URL:** `BT_BASE_URL`, for example `https://<tenant>.ps.beyondtrustcloud.com/BeyondTrust/api/public/v3`**Common behaviour**

- `call(method, path, body, {runas})` signs in on first use **per identity** (service identity or one RunAs user), keeps that identity's session cookie, and retries once after a `401` by signing in again.
- Errors are thrown as `BeyondTrust <METHOD> <path> -> <status>: <body>`. BeyondTrust adds sub-codes such as `4031` (no access or API not enabled), `4033` (approver cannot act on own request) and `4034` (request not yet approved).

General docs: [BeyondInsight and Password Safe API usage](https://docs.beyondtrust.com/bips/reference/beyondinsight-and-password-safe-api-usage) · [REST API guide (v25.2)](https://docs.beyondtrust.com/bips/v25.2/docs/api) · [BeyondInsight APIs](https://docs.beyondtrust.com/bips/v25.2/docs/beyondinsight-apis)

> **Version note:** BeyondTrust's docs are versioned (v24.3, v25.1, v25.2, v25.3, and the unversioned "current" reference). Endpoint pages linked below use the current reference or v25.3. Check the page for the version your Pathfinder tenant runs. Links marked † follow the docs site's URL pattern for that endpoint; if one does not open, search its title in the [API reference](https://docs.beyondtrust.com/bips/reference/beyondinsight-and-password-safe-api-usage).

### 4.1 Authentication and sessions

| Function | Method + endpoint | Permission | R/W | Official doc |
| --- | --- | --- | --- | --- |
| `oauthToken()` (`BT_AUTH_MODE=oauth`) | `POST /Auth/connect/token` with `grant_type=client_credentials`, `client_id`, `client_secret` | API Access Policy registration + application user | n/a | [API usage: authentication](https://docs.beyondtrust.com/bips/reference/beyondinsight-and-password-safe-api-usage) · [API registration (Pathfinder)](https://docs.beyondtrust.com/bips/v25.3/docs/pathfinder-api-registration) |
| `authHeaders(runas)` | OAuth: `Authorization: Bearer <token>` plus `RunAs: <user>` when impersonating. PS-Auth: `Authorization: PS-Auth key=<BT_API_KEY>; runas=<user>; [pwd=[…];]` | OAuth: RunAs user must be in the **same group** as the application user. PS-Auth: **User override** allowed on the API Key Policy. | n/a | [API usage: authentication](https://docs.beyondtrust.com/bips/reference/beyondinsight-and-password-safe-api-usage) · [Configure API registration](https://docs.beyondtrust.com/bips/docs/ps-configure-api-registration) |
| `signIn(runas)` | `POST /Auth/SignAppIn` → session cookie stored per identity | Valid registration | n/a | [API usage: authentication](https://docs.beyondtrust.com/bips/reference/beyondinsight-and-password-safe-api-usage) |
| `signOutAll()` | `POST /Auth/Signout` for every open session | none | n/a | [API usage: authentication](https://docs.beyondtrust.com/bips/reference/beyondinsight-and-password-safe-api-usage) |

### 4.2 Smart groups (smart rules)

Only smart groups whose title contains `BT_SMARTGROUP_FILTER` (default `telco`) are visible. Asset, Managed System and Managed Account smart rules are **independent**; each is read only through its own endpoint.

| Function | Method + endpoint | Permission (service identity) | R/W | Official doc |
| --- | --- | --- | --- | --- |
| `listTelcoSmartRules(type)` | `GET /SmartRules?type=Asset`, `?type=ManagedSystem`, `?type=ManagedAccount`. Falls back to `GET /SmartRules` on older versions. Cached for 60 seconds. | Smart Rule access **Read** | 🟢 READ | [Get Smart Rules](https://docs.beyondtrust.com/bips/reference/get-api-public-v3-smartrules) |
| `getSmartRule(id)` | From the cached list. Returns `403` if the rule is not a telco rule (scope guard, enforced in the app). | Smart Rule access **Read** | 🟢 READ | [Get Smart Rules](https://docs.beyondtrust.com/bips/reference/get-api-public-v3-smartrules) |
| `smartRuleEntries(id)`: Asset rule | `GET /SmartRules/{id}/Assets` | Smart Rule access **Read** + Asset Management **Read** | 🟢 READ | [Get Assets by Smart Rule](https://docs.beyondtrust.com/bips/reference/get-api-public-v3-smartrules-smartruleid-assets) † |
| `smartRuleEntries(id)`: Managed System rule | `GET /SmartRules/{id}/ManagedSystems` | Smart Rule access **Read** + PS System Management **Read** | 🟢 READ | [Get Managed Systems by Smart Rule](https://docs.beyondtrust.com/bips/reference/get-api-public-v3-smartrules-smartruleid-managedsystems) † |
| `smartRuleEntries(id)`: Managed Account rule | `GET /SmartRules/{id}/ManagedAccounts`, then `GET /ManagedSystems/{id}` per system to show its name | Smart Rule access **Read** + PS Account/System Management **Read** | 🟢 READ | [Get Managed Accounts by Smart Rule](https://docs.beyondtrust.com/bips/v25.3/reference/get-api-public-v3-smartrules-smartruleid-managedaccounts) · [Get Managed System by ID](https://docs.beyondtrust.com/bips/reference/get-api-public-v3-managedsystems-id) † |
| `processSmartRule(id)` | `POST /SmartRules/{id}/Process`. Re-evaluates the rule after a create so the new object can appear. | Smart Rule access **Read/Write** | 🔴 WRITE | [Process Smart Rule](https://docs.beyondtrust.com/bips/reference/post-api-public-v3-smartrules-id-process) † |
| `clearRuleCache()` | Local only | none | n/a | n/a |

Background: [Smart Rules in Password Safe Cloud](https://docs.beyondtrust.com/bips/v25.3/docs/ps-cloud-smart-rules) · [Smart Rules in Password Safe](https://docs.beyondtrust.com/bips/v25.1/docs/ps-smart-rules)

> You cannot put an object "into" a smart group through the API. Membership comes only from the rule criteria. Set `BT_TELCO_ASSET_PREFIX` or `BT_TELCO_ATTRIBUTE_ID` so new assets match your telco rule.

### 4.3 Lookups for building a managed system

| Function | Method + endpoint | Permission | R/W | Official doc |
| --- | --- | --- | --- | --- |
| `workgroups()` | `GET /Workgroups` | Authenticated user (workgroup read) | 🟢 READ | [Get Workgroups](https://docs.beyondtrust.com/bips/reference/get-api-public-v3-workgroups) † |
| `platforms()` | `GET /Platforms` | PS System Management **Read** | 🟢 READ | [Get all platforms](https://docs.beyondtrust.com/bips/v25.3/reference/get-api-public-v3-platforms) |
| `functionalAccounts()` | `GET /FunctionalAccounts` | PS Account Management **Read** | 🟢 READ | [Get Functional Accounts](https://docs.beyondtrust.com/bips/reference/get-api-public-v3-functionalaccounts) † |
| `passwordRules()` | `GET /PasswordRules` | PS System Management **Read** (password policy read) | 🟢 READ | [Get all password rules](https://docs.beyondtrust.com/bips/reference/get-api-public-v3-passwordrules) |

### 4.4 Assets

| Function | Method + endpoint | Permission | R/W | Official doc |
| --- | --- | --- | --- | --- |
| `createAsset(workgroupId, body)` | `POST /Workgroups/{workgroupId}/Assets` (`AssetName`, `IPAddress` required) | Asset Management **Full Control** | 🔴 WRITE | [Create asset by workgroup ID](https://docs.beyondtrust.com/bips/v25.3/reference/post-api-public-v3-workgroups-workgroupid-assets) |
| `getAsset(id)` | `GET /Assets/{id}` | Asset Management **Read** | 🟢 READ | [Get Asset by ID](https://docs.beyondtrust.com/bips/reference/get-api-public-v3-assets-id) † |
| `updateAsset(id, body)` | `PUT /Assets/{id}` | Asset Management **Full Control** | 🔴 WRITE | [Update Asset](https://docs.beyondtrust.com/bips/reference/put-api-public-v3-assets-id) † |
| `deleteAsset(id)` | `DELETE /Assets/{id}` | Asset Management **Full Control** | 🔴 WRITE | [Delete Asset](https://docs.beyondtrust.com/bips/reference/delete-api-public-v3-assets-id) † |
| `setAssetAttribute(assetId, attributeId)` | `POST /Assets/{assetId}/Attributes/{attributeId}` (only if `BT_TELCO_ATTRIBUTE_ID` is set) | Asset Management **Full Control** | 🔴 WRITE | [Assign attribute to asset](https://docs.beyondtrust.com/bips/reference/post-api-public-v3-assets-assetid-attributes-attributeid) † |

### 4.5 Managed systems

| Function | Method + endpoint | Permission | R/W | Official doc |
| --- | --- | --- | --- | --- |
| `createManagedSystem(assetId, body)` | `POST /Assets/{assetId}/ManagedSystems`. Body includes `PlatformID`, `PasswordRuleID`, `FunctionalAccountID` (required when `AutoManagementFlag=true`), change schedule and release durations. | PS System Management **Full Control** | 🔴 WRITE | [Create asset-based managed system](https://docs.beyondtrust.com/bips/reference/post-api-public-v3-assets-assetid-managedsystems) |
| `deleteManagedSystem(id)` | `DELETE /ManagedSystems/{id}` | PS System Management **Full Control** | 🔴 WRITE | [Delete Managed System](https://docs.beyondtrust.com/bips/reference/delete-api-public-v3-managedsystems-id) † |

Related: [Create managed system in workgroup](https://docs.beyondtrust.com/bips/reference/post-api-public-v3-workgroups-workgroupid-managedsystems) (not used by the app; shows the `AutoManagementFlag` / `FunctionalAccountID` rule).

### 4.6 Managed accounts and rotation

| Function | Method + endpoint | Permission | R/W | Official doc |
| --- | --- | --- | --- | --- |
| `createManagedAccount(systemId, body)` | `POST /ManagedSystems/{systemId}/ManagedAccounts`. The app always sends `ApiEnabled: true`. | PS Account Management **Full Control** | 🔴 WRITE | [Create managed account in managed system](https://docs.beyondtrust.com/bips/v25.3/reference/post-api-public-v3-managedsystems-managedsystemid-managedaccounts) |
| `deleteManagedAccount(id)` | `DELETE /ManagedAccounts/{id}` | PS Account Management **Full Control** | 🔴 WRITE | [Delete Managed Account](https://docs.beyondtrust.com/bips/reference/delete-api-public-v3-managedaccounts-id) † |
| `rotate(accountId)` | `POST /ManagedAccounts/{accountId}/Credentials/Change` with `{"Queue": false}` (change now) | PS Account Management **Full Control** / Credentials Manager role on the smart group | 🔴 WRITE | [Change managed account credentials](https://docs.beyondtrust.com/bips/reference/post-api-public-v3-managedaccounts-managedaccountid-credentials-change) † |

> The app **never retrieves passwords** (`GET Credentials/{requestId}` is not used). Users open approved requests in the BeyondTrust portal.

### 4.7 Access requests (always run as a real user via RunAs)

| Function | Method + endpoint | Runs as | Role needed | R/W | Official doc |
| --- | --- | --- | --- | --- | --- |
| `createRequest(runas, body)` | `POST /Requests` with `SystemID`, `AccountID`, `DurationMinutes`, `AccessType`, `Reason`, `TicketNumber`, `ConflictOption: "reuse"` | Requester | **Requestor** (or Requestor/Approver) on the account's smart group; account must be API-enabled | 🟡 ROLE / WRITE | [Create release request](https://docs.beyondtrust.com/bips/v25.3/reference/post-api-public-v3-requests) |
| `listRequests(runas, {status, queue})` | \`GET /Requests?status=all | pending | active&queue=req | app` (`req`= my requests,`app\` = my approver queue) | Requester or approver |
| `approve(runas, id, reason)` | `PUT /Requests/{id}/Approve` with `{Reason}` | Approver | **Approver**; cannot approve own request | 🟡 ROLE / WRITE | [Approve pending request](https://docs.beyondtrust.com/bips/reference/put-api-public-v3-requests-id-approve) † |
| `deny(runas, id, reason)` | `PUT /Requests/{id}/Deny` with `{Reason}` | Approver | **Approver** (error `4033` on own request) | 🟡 ROLE / WRITE | [Deny/cancel pending request](https://docs.beyondtrust.com/bips/reference/put-api-public-v3-requests-id-deny) |
| `checkin(runas, id, reason)` | `PUT /Requests/{id}/Checkin` with `{Reason}` | Requester | **Requestor** (error `4034` if not yet approved) | 🟡 ROLE / WRITE | [Check-in/release request](https://docs.beyondtrust.com/bips/reference/put-api-public-v3-requests-id-checkin) |

Background: [Approvals](https://docs.beyondtrust.com/bips/v24.3/docs/ps-approvals) · [Role-based access](https://docs.beyondtrust.com/bips/v24.3/docs/ps-configure-role-based-access)

---

## 5. Webapp modules (routes) and the APIs behind them

Webapp roles: **admin**, **operator**, **approver** (local accounts, `src/routes/auth.js`).

### 5.1 Users: `src/routes/users.js`

| Route | Webapp role | Calls | Entra permission | R/W |
| --- | --- | --- | --- | --- |
| `GET /users` | admin/operator | `listUsers`, `btProvisionedUserIds`, `getUserGroups` | `User.Read.All`, `GroupMember.Read.All`, `Application.Read.All` | 🟢 READ |
| `GET /users/new` | admin/operator | `listGroups` | `Group.Read.All` | 🟢 READ |
| `POST /users` | admin/operator | `createUser`, `addMember`, `getGroup`, `provisionOnDemand` | `User.ReadWrite.All`, `GroupMember.ReadWrite.All`, `Synchronization.ReadWrite.All` | 🔴 WRITE |
| `GET /users/:id` | admin/operator | `getUser`, `getUserGroups`, `listGroups` | read permissions | 🟢 READ |
| `POST /users/:id` | admin/operator | `updateUser` (edit, enable/disable) | `User.ReadWrite.All` | 🔴 WRITE |
| `POST /users/:id/delete` | admin/operator | `getUser`, `deleteUser` | `User.ReadWrite.All` | 🔴 WRITE |
| `POST /users/:id/groups` | admin/operator | `addMember`, `provisionOnDemand` | `GroupMember.ReadWrite.All`, `Synchronization.ReadWrite.All` | 🔴 WRITE |
| `POST /users/:id/groups/:gid/remove` | admin/operator | `removeMember`, `provisionOnDemand` | `GroupMember.ReadWrite.All`, `Synchronization.ReadWrite.All` | 🔴 WRITE |

### 5.2 Groups: `src/routes/groups.js`

| Route | Calls | Entra permission | R/W |
| --- | --- | --- | --- |
| `GET /groups` | `listGroups`, `listBtAppAssignments`, `listGroupMembers` | `Group.Read.All`, `GroupMember.Read.All`, `Application.Read.All` | 🟢 READ |
| `GET /groups/new` | `listUsers` | `User.Read.All` | 🟢 READ |
| `POST /groups` | `createGroup`, `assignToBtApp`, `addMember`, `provisionOnDemand` | `Group.ReadWrite.All`, `AppRoleAssignment.ReadWrite.All`, `GroupMember.ReadWrite.All`, `Synchronization.ReadWrite.All` | 🔴 WRITE |
| `GET /groups/:id` | `getGroup`, `listGroupMembers`, `listUsers`, `listBtAppAssignments` | read permissions | 🟢 READ |
| `POST /groups/:id` | `updateGroup` | `Group.ReadWrite.All` | 🔴 WRITE |
| `POST /groups/:id/delete` | `getGroup`, `deleteGroup` | `Group.ReadWrite.All` | 🔴 WRITE |
| `POST /groups/:id/members` | `addMember`, `getUser`, `provisionOnDemand` | `GroupMember.ReadWrite.All`, `Synchronization.ReadWrite.All` | 🔴 WRITE |
| `POST /groups/:id/members/:uid/remove` | `removeMember`, `provisionOnDemand` | `GroupMember.ReadWrite.All`, `Synchronization.ReadWrite.All` | 🔴 WRITE |
| `POST /groups/:id/btapp` (`op=assign` / `unassign`) | `assignToBtApp` / `unassignFromBtApp` | `AppRoleAssignment.ReadWrite.All`, `Application.Read.All` | 🔴 WRITE |

### 5.3 JIT assignment: `src/routes/jit.js`

| Route | Webapp role | Calls | Entra permission | R/W |
| --- | --- | --- | --- | --- |
| `GET /jit` | admin/operator | `listUsers`, `btProvisionedUserIds`, `listBtAssignedGroups` | `User.Read.All`, `GroupMember.Read.All`, `Application.Read.All` | 🟢 READ |
| `POST /jit` | admin/operator | `getUser`, `getGroup`; if the start is now, `scheduler.activate` → `addMember` + `provisionOnDemand` | `GroupMember.ReadWrite.All`, `Synchronization.ReadWrite.All` | 🔴 WRITE |
| `POST /jit/:id/cancel` | admin/operator | Scheduled grant: local only. Active grant: `scheduler.deactivate` → `removeMember` + `provisionOnDemand` | `GroupMember.ReadWrite.All`, `Synchronization.ReadWrite.All` | 🔴 WRITE |

The user picker shows only users already in BeyondTrust scope. The group picker shows every group assigned to the BeyondTrust app.

### 5.4 Assets & accounts: `src/routes/pam.js`

Every write is checked against the smart group the user opened (`inScope`: the rule type must match and the object must be a member). After a create, the app calls `processSmartRule` and warns if the new object did not land in the group.

| Route | Webapp role | BeyondTrust calls | BT permission | R/W |
| --- | --- | --- | --- | --- |
| `GET /pam` | any signed-in | `GET SmartRules?type=…` | Smart Rule **Read** | 🟢 READ |
| `GET /pam/sg/:id` | any signed-in | \`GET SmartRules/{id}/Assets | ManagedSystems | ManagedAccounts`, lookups (`Workgroups`, `Platforms`, `FunctionalAccounts`, `PasswordRules\`) |
| `GET /pam/sg/:id/assets/new` | admin/operator | `getSmartRule`, lookups | Read | 🟢 READ |
| `POST /pam/sg/:id/assets` | admin/operator | `POST Workgroups/{id}/Assets`, optional `POST Assets/{id}/Attributes/{attr}`, optional `POST Assets/{id}/ManagedSystems`, `POST SmartRules/{id}/Process` | Asset + System Mgmt **Full Control**, Smart Rule **Read/Write** | 🔴 WRITE |
| `GET /pam/sg/:id/assets/:aid/edit` | admin/operator | `GET Assets/{id}` | Asset Mgmt **Read** | 🟢 READ |
| `POST /pam/sg/:id/assets/:aid` | admin/operator | `GET` + `PUT Assets/{id}` | Asset Mgmt **Full Control** | 🔴 WRITE |
| `POST /pam/sg/:id/assets/:aid/delete` | admin/operator | `DELETE Assets/{id}` | Asset Mgmt **Full Control** | 🔴 WRITE |
| `GET /pam/sg/:id/systems/new` | admin/operator | Asset smart groups (parent picker), lookups | Read | 🟢 READ |
| `POST /pam/sg/:id/systems` | admin/operator | `POST Assets/{id}/ManagedSystems`, `POST SmartRules/{id}/Process` | System Mgmt **Full Control**, Smart Rule **Read/Write** | 🔴 WRITE |
| `POST /pam/sg/:id/systems/:sid/delete` | admin/operator | `DELETE ManagedSystems/{id}` | System Mgmt **Full Control** | 🔴 WRITE |
| `GET /pam/sg/:id/accounts/new` | admin/operator | Managed System smart groups (parent picker) | Read | 🟢 READ |
| `POST /pam/sg/:id/accounts` | admin/operator | `POST ManagedSystems/{id}/ManagedAccounts`, `POST SmartRules/{id}/Process` | Account Mgmt **Full Control**, Smart Rule **Read/Write** | 🔴 WRITE |
| `POST /pam/sg/:id/accounts/:acc/delete` | admin/operator | `DELETE ManagedAccounts/{id}` | Account Mgmt **Full Control** | 🔴 WRITE |
| `POST /pam/sg/:id/accounts/:acc/rotate` | admin/operator | `POST ManagedAccounts/{id}/Credentials/Change` | Account Mgmt **Full Control** / Credentials Manager | 🔴 WRITE |

### 5.5 Session requests and approvals: `src/routes/requests.js`

`APPROVAL_MODE=iga` (default): the request waits in the webapp; on approval it is submitted to BeyondTrust **as the requester**, then approved in BeyondTrust **as the approver** (their "BT RunAs"). `APPROVAL_MODE=beyondtrust`: the request goes straight to BeyondTrust.

| Route | Webapp role | Calls | RunAs | BT role | R/W |
| --- | --- | --- | --- | --- | --- |
| `GET /requests` | any signed-in | `GET SmartRules?type=ManagedAccount`, `GET SmartRules/{id}/ManagedAccounts`, Graph `listUsers`, `GET Requests` (status refresh) | service; requester | Smart Rule **Read**; Requestor | 🟢 READ |
| `POST /requests` | admin/operator | Scope check; in `beyondtrust` mode also `POST Requests` | requester | **Requestor** | 🟡 WRITE |
| `POST /requests/:id/checkin` | admin/operator | `PUT Requests/{id}/Checkin` | requester | **Requestor** | 🟡 WRITE |
| `GET /approvals` | admin/approver | `GET Requests?status=pending&queue=app` | approver | **Approver** | 🟢 READ |
| `POST /approvals/:id/approve` | admin/approver | `POST Requests` (if still in IGA stage, as requester), then `PUT Requests/{id}/Approve` | requester, then approver | **Requestor**, **Approver** | 🟡 WRITE |
| `POST /approvals/:id/deny` | admin/approver | `PUT Requests/{id}/Deny` (only if already in BeyondTrust) | approver | **Approver** | 🟡 WRITE |
| `POST /approvals/native/:rid/:op` | admin/approver | `PUT Requests/{rid}/Approve` or `/Deny` for requests raised directly in BeyondTrust | approver | **Approver** | 🟡 WRITE |

Segregation of duties is enforced twice: in the webapp (`sodCheck`: the creator or the requester cannot approve) and in BeyondTrust (an approver cannot approve their own request).

### 5.6 Login, dashboard and audit: `src/routes/auth.js`, `src/routes/audit.js`

| Route | External API | R/W |
| --- | --- | --- |
| `GET /` (dashboard) | Graph `listUsers` (counts) | 🟢 READ |
| `/login`, `/register`, `/logout`, `/settings/accounts` | none (local bcrypt accounts) | n/a |
| `GET /audit`, `GET /audit.csv` | none (local append-only log) | n/a |

---

## 6. JIT scheduler: `src/services/scheduler.js`

Runs every `JIT_SCHEDULER_INTERVAL_SEC` (default 30 seconds). States: `scheduled → active → expired`, with `cancelled` and `revoked` for early ends.

| Function | Calls | Entra permission | R/W |
| --- | --- | --- | --- |
| `activate(j)` | `graph.addMember` → `provisionOnDemand({groupId, memberIds:[userId]})` | `GroupMember.ReadWrite.All`, `Synchronization.ReadWrite.All` | 🔴 WRITE |
| `deactivate(j)` | Skipped if another active grant covers the same user and group. Otherwise `graph.removeMember` → `provisionOnDemand` | `GroupMember.ReadWrite.All`, `Synchronization.ReadWrite.All` | 🔴 WRITE |
| `tick()` | Activates due grants; expires finished ones. A grant whose whole window passed before activation is marked expired without calling Graph. | as above | 🔴 WRITE |

A failed removal keeps the grant `active` and retries on the next tick.

---

## 7. Preflight check: `scripts/preflight.js`

`npm run preflight [-- user@domain]` runs **read-only** calls against the live tenants and changes nothing.

| Check | Calls | Permission | R/W |
| --- | --- | --- | --- |
| Entra users / groups | `GET /users`, `GET /groups` | `User.Read.All`, `Group.Read.All` | 🟢 READ |
| BeyondTrust app assignments + app role | `GET /servicePrincipals/{id}/appRoleAssignedTo`, `GET /servicePrincipals/{id}` | `Application.Read.All` | 🟢 READ |
| BeyondTrust sign-in + smart groups + members | `Auth/connect/token`, `Auth/SignAppIn`, `GET SmartRules?type=…`, `GET SmartRules/{id}/…` | Smart Rule **Read** etc. | 🟢 READ |
| Lookups | `GET Platforms`, `FunctionalAccounts`, `PasswordRules`, `Workgroups` | Read | 🟢 READ |
| RunAs test (optional argument) | `GET Requests` as the given user | Requestor or Approver | 🟢 READ |

Preflight proves read access only. Write permissions are confirmed by the first real create; check admin consent in the Entra portal and Full Control in BeyondInsight.

---

## 8. Configuration reference (`.env`)

| Variable | Used by | Notes |
| --- | --- | --- |
| `MOCK_ENTRA`, `MOCK_BT` | both | `true` = no external calls |
| `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET` | `getToken` | App registration (client credentials) |
| `ENTRA_UPN_DOMAIN` | `createUser` | Must be a verified domain |
| `ENTRA_GROUP_PREFIX` | `listGroups` | e.g. `BT-`; blank = all security groups |
| `ENTRA_BT_SP_ID` | app assignment, provisioning | Object ID of the BeyondTrust **enterprise application** (service principal) |
| `ENTRA_BT_APP_ROLE_ID` | `assignToBtApp` | Optional; auto-detected if blank |
| `ENTRA_BT_SYNC_JOB_ID`, `ENTRA_BT_SYNC_RULE_ID` | `provisionOnDemand` | Optional but recommended for JIT |
| `BT_BASE_URL` | all BeyondTrust calls | `https://<tenant>.ps.beyondtrustcloud.com/BeyondTrust/api/public/v3` |
| `BT_AUTH_MODE` | `authHeaders` | `oauth` (API Access Policy) or `pskey` (API Key Policy) |
| `BT_CLIENT_ID`, `BT_CLIENT_SECRET` | `oauthToken` | OAuth application user |
| `BT_API_KEY`, `BT_SERVICE_RUNAS`, `BT_SERVICE_RUNAS_PWD` | `authHeaders` | PS-Auth only |
| `BT_SMARTGROUP_FILTER` | `listTelcoSmartRules` | Title substring, default `telco` |
| `BT_TELCO_ASSET_PREFIX`, `BT_TELCO_ATTRIBUTE_ID` | asset create | Make new assets match the telco rule |
| `APPROVAL_MODE` | requests | `iga` or `beyondtrust` |
| `JIT_SCHEDULER_INTERVAL_SEC` | scheduler | Default 30 |

---

## 9. Official documentation index

### Microsoft Entra ID / Microsoft Graph

- [Microsoft Graph permissions reference](https://learn.microsoft.com/en-us/graph/permissions-reference)
- [OAuth 2.0 client credentials flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow)
- [Grant tenant-wide admin consent](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/grant-admin-consent)
- [Paging](https://learn.microsoft.com/en-us/graph/paging) · [Advanced queries](https://learn.microsoft.com/en-us/graph/aad-advanced-queries) · [Throttling](https://learn.microsoft.com/en-us/graph/throttling)
- Users: [List](https://learn.microsoft.com/en-us/graph/api/user-list?view=graph-rest-1.0) · [Get](https://learn.microsoft.com/en-us/graph/api/user-get?view=graph-rest-1.0) · [Create](https://learn.microsoft.com/en-us/graph/api/user-post-users?view=graph-rest-1.0) · [Update](https://learn.microsoft.com/en-us/graph/api/user-update?view=graph-rest-1.0) · [Delete](https://learn.microsoft.com/en-us/graph/api/user-delete?view=graph-rest-1.0) · [memberOf](https://learn.microsoft.com/en-us/graph/api/user-list-memberof?view=graph-rest-1.0)
- Groups: [List](https://learn.microsoft.com/en-us/graph/api/group-list?view=graph-rest-1.0) · [Get](https://learn.microsoft.com/en-us/graph/api/group-get?view=graph-rest-1.0) · [Create](https://learn.microsoft.com/en-us/graph/api/group-post-groups?view=graph-rest-1.0) · [Update](https://learn.microsoft.com/en-us/graph/api/group-update?view=graph-rest-1.0) · [Delete](https://learn.microsoft.com/en-us/graph/api/group-delete?view=graph-rest-1.0) · [List members](https://learn.microsoft.com/en-us/graph/api/group-list-members?view=graph-rest-1.0) · [Add member](https://learn.microsoft.com/en-us/graph/api/group-post-members?view=graph-rest-1.0) · [Remove member](https://learn.microsoft.com/en-us/graph/api/group-delete-members?view=graph-rest-1.0)
- Service principal: [Get](https://learn.microsoft.com/en-us/graph/api/serviceprincipal-get?view=graph-rest-1.0) · [List appRoleAssignedTo](https://learn.microsoft.com/en-us/graph/api/serviceprincipal-list-approleassignedto?view=graph-rest-1.0) · [Grant appRoleAssignment](https://learn.microsoft.com/en-us/graph/api/serviceprincipal-post-approleassignedto?view=graph-rest-1.0) · [Delete appRoleAssignment](https://learn.microsoft.com/en-us/graph/api/serviceprincipal-delete-approleassignedto?view=graph-rest-1.0)
- Provisioning: [provisionOnDemand](https://learn.microsoft.com/en-us/graph/api/synchronization-synchronizationjob-provisionondemand?view=graph-rest-1.0) · [List jobs](https://learn.microsoft.com/en-us/graph/api/synchronization-synchronization-list-jobs?view=graph-rest-1.0) · [Get schema](https://learn.microsoft.com/en-us/graph/api/synchronization-synchronizationschema-get?view=graph-rest-1.0) · [How provisioning works](https://learn.microsoft.com/en-us/entra/identity/app-provisioning/how-provisioning-works) · [Provision on demand](https://learn.microsoft.com/en-us/entra/identity/app-provisioning/provision-on-demand)

### BeyondTrust Password Safe / BeyondInsight

- [BeyondInsight and Password Safe API usage](https://docs.beyondtrust.com/bips/reference/beyondinsight-and-password-safe-api-usage) (authentication, SignAppIn, RunAs, OAuth)
- [REST API guide (v25.2)](https://docs.beyondtrust.com/bips/v25.2/docs/api) · [BeyondInsight APIs](https://docs.beyondtrust.com/bips/v25.2/docs/beyondinsight-apis)
- [API registration (Pathfinder)](https://docs.beyondtrust.com/bips/v25.3/docs/pathfinder-api-registration) · [Configure API registration](https://docs.beyondtrust.com/bips/docs/ps-configure-api-registration)
- [Role-based access](https://docs.beyondtrust.com/bips/v24.3/docs/ps-configure-role-based-access) · [Configuration: Groups](https://docs.beyondtrust.com/bips/v25.3/docs/bi-cloud-configure-groups) · [Approvals](https://docs.beyondtrust.com/bips/v24.3/docs/ps-approvals)
- [Smart Rules in Password Safe Cloud](https://docs.beyondtrust.com/bips/v25.3/docs/ps-cloud-smart-rules) · [Smart Rules in Password Safe](https://docs.beyondtrust.com/bips/v25.1/docs/ps-smart-rules)
- Smart rules: [Get Smart Rules](https://docs.beyondtrust.com/bips/reference/get-api-public-v3-smartrules) · [Get Managed Accounts by Smart Rule](https://docs.beyondtrust.com/bips/v25.3/reference/get-api-public-v3-smartrules-smartruleid-managedaccounts)
- Assets and systems: [Create asset by workgroup ID](https://docs.beyondtrust.com/bips/v25.3/reference/post-api-public-v3-workgroups-workgroupid-assets) · [Create asset-based managed system](https://docs.beyondtrust.com/bips/reference/post-api-public-v3-assets-assetid-managedsystems) · [Create managed system in workgroup](https://docs.beyondtrust.com/bips/reference/post-api-public-v3-workgroups-workgroupid-managedsystems) · [Get all platforms](https://docs.beyondtrust.com/bips/v25.3/reference/get-api-public-v3-platforms) · [Get all password rules](https://docs.beyondtrust.com/bips/reference/get-api-public-v3-passwordrules)
- Accounts: [Create managed account](https://docs.beyondtrust.com/bips/v25.3/reference/post-api-public-v3-managedsystems-managedsystemid-managedaccounts) · [Get requestable managed accounts](https://docs.beyondtrust.com/bips/v25.3/reference/get-api-public-v3-managedaccounts) · [Create functional account](https://docs.beyondtrust.com/bips/reference/post-api-public-v3-functionalaccounts)
- Requests: [Create release request](https://docs.beyondtrust.com/bips/v25.3/reference/post-api-public-v3-requests) · [Deny/cancel pending request](https://docs.beyondtrust.com/bips/reference/put-api-public-v3-requests-id-deny) · [Check-in/release request](https://docs.beyondtrust.com/bips/reference/put-api-public-v3-requests-id-checkin)

---

## 10. Logical map: how each module behaves

Sections 3 to 7 say **which API** each function calls. This section says **how each feature behaves**: the order of steps, the checks it makes, the states it moves through, and what happens when a step fails.

> **Diagrams** use [Mermaid](https://mermaid.js.org/). GitHub and GitLab render them automatically. In VS Code, install the **Markdown Preview Mermaid Support** extension (`bierner.markdown-mermaid`) to see them in the preview (`Ctrl+Shift+V`). Each diagram also has numbered steps, so the section reads without rendering.

### 10.1 The big picture: how a person gets privileged access

Two planes work together:

- **Identity plane (Entra ID → BeyondTrust over SCIM):** who exists in BeyondTrust and which groups they are in. The app **never creates users in BeyondTrust directly**.
- **Privilege plane (BeyondTrust API, direct):** what can be accessed (assets, systems, accounts) and who requested or approved it.

```mermaid
flowchart LR
    A[Create user in Entra<br/>Users module] --> B[Add user to a BT- group<br/>Users / Groups / JIT]
    B --> C{Is the group assigned to the<br/>BeyondTrust enterprise app?}
    C -- No --> X[User stays out of BeyondTrust]
    C -- Yes --> D[SCIM provisions user + membership<br/>~40 min cycle, or now via provisionOnDemand]
    D --> E{Does the group have a role on the<br/>telco smart group in BeyondInsight?<br/>manual one-time step}
    E -- No --> Y[User exists in BeyondTrust<br/>but cannot request]
    E -- Yes --> F[Session request<br/>RunAs requester]
    F --> G[Approval<br/>IGA and/or BeyondTrust, RunAs approver]
    G --> H[User opens the approved request<br/>in the BeyondTrust portal]
```

1. An operator creates the user in Entra ID.
2. The user is added to a `BT-` security group, either permanently (Users or Groups module) or for a limited time (JIT module).
3. That group must be assigned to the BeyondTrust enterprise app. Only assigned users and groups are in SCIM scope.
4. SCIM creates the user and membership in BeyondTrust, either on the next cycle (about 40 minutes) or immediately through `provisionOnDemand`.
5. In BeyondInsight, the group must hold the Requestor or Approver role on the telco smart group. This is a manual one-time step, because SCIM does not carry role mappings.
6. The user can now be the requester of a session request. An approver approves it. The user opens the approved request in BeyondTrust. **The app never shows passwords.**

### 10.2 Login, webapp roles and the BT RunAs link (`auth.js`)

```mermaid
flowchart TD
    R[POST /register] --> F{First account?}
    F -- Yes --> AD[role = admin]
    F -- No --> RG{ALLOW_REGISTRATION?}
    RG -- No --> L[redirect to /login]
    RG -- Yes --> OP[role = operator]
    AD --> S[Admin can change role, btRunAs,<br/>disabled in /settings/accounts]
    OP --> S
```

1. The **first** registered account becomes `admin`. Later accounts become `operator`, and only if `ALLOW_REGISTRATION=true`.
2. Passwords are stored as bcrypt hashes. A disabled account cannot sign in. Every login, failed login, logout and registration is audited.
3. In **Settings → Accounts**, an admin sets each account's **role** and **BT RunAs** (the BeyondTrust username, normally the UPN, that this person acts as when approving).
4. Role matrix used by the routes:

| Module | admin | operator | approver |
| --- | --- | --- | --- |
| Dashboard, Assets & accounts (view), Session requests (view), Audit | ✅ | ✅ | ✅ |
| Users, Groups, JIT | ✅ | ✅ | ❌ |
| Assets & accounts (create, edit, delete, rotate) | ✅ | ✅ | ❌ |
| Raise request, check in | ✅ | ✅ | ❌ |
| Approvals (approve, deny, native queue) | ✅ | ❌ | ✅ |
| Settings → Accounts | ✅ | ❌ | ❌ |

### 10.3 Users module (`users.js`)

**List (**`GET /users`**)**

1. Read all users from Entra (with optional search).
2. Work out who is "provisioned in BeyondTrust": users assigned directly to the BeyondTrust app, plus members of groups assigned to it (`btProvisionedUserIds`).
3. By default, show **only provisioned users**. `?scope=all` shows everyone.
4. If 50 or fewer users are shown, also load each user's groups. Above 50, groups are skipped to keep the page fast.

**Create (**`POST /users`**)**

```mermaid
flowchart TD
    A[Form: first name, last name, email, optional UPN, groups] --> B{Required fields filled?}
    B -- No --> E[Error, back to form]
    B -- Yes --> C[Graph: create user<br/>random 16-char temp password,<br/>change at next sign-in]
    C --> D[For each selected group:<br/>add member → provisionOnDemand]
    D --> F[Show temp password ONCE<br/>audit USER CREATE + MEMBERSHIP ASSIGN]
```

1. First name, last name and email are required. The UPN defaults to `<email local part>@ENTRA_UPN_DOMAIN`.
2. The user is created with a random temporary password and must change it at first sign-in.
3. For each selected group, the user is added and `provisionOnDemand` pushes the change to BeyondTrust. A provisioning failure is ignored; SCIM catches up on its next cycle.
4. The temporary password is shown once in the confirmation message. It is never stored or logged.

**Edit (**`POST /users/:id`**)**: updates name, job title and department. Unticking "enabled" sets `accountEnabled=false`, which blocks sign-in. SCIM then disables the user in BeyondTrust.

**Delete (**`POST /users/:id/delete`**)**: deletes the user in Entra (soft delete, restorable for 30 days). SCIM deprovisions the user in BeyondTrust on the next cycle.

**Add or remove groups**: add or remove membership, then call `provisionOnDemand` for that group and user.

### 10.4 Groups module (`groups.js`)

**List (**`GET /groups`**)**

1. Read security groups whose name starts with `ENTRA_GROUP_PREFIX` (for example `BT-`).
2. Mark each group **In BeyondTrust scope** if it is assigned to the BeyondTrust enterprise app.
3. Load members only when there are 50 or fewer groups.

**Create (**`POST /groups`**)**

```mermaid
flowchart TD
    A[Form: name, description,<br/>members, 'assign to BeyondTrust app'] --> B[Graph: create security group]
    B --> C{Assign to BT app ticked?}
    C -- Yes --> D[Graph: appRoleAssignedTo<br/>→ group enters SCIM scope]
    D -- fails --> W[Warn: created but not assigned]
    C -- No --> M
    D --> M[Add each selected member]
    W --> M
    M --> P[provisionOnDemand for the group + members<br/>max 5 members per call]
```

1. The group is created as a security group (not mail-enabled).
2. If "assign to BeyondTrust app" is ticked, the group is assigned to the enterprise app, which puts it in SCIM scope. If that fails, the group still exists and a warning is shown.
3. Selected members are added. Then one `provisionOnDemand` call pushes the group and up to 5 members to BeyondTrust; the rest follow on the next SCIM cycle.

**Assign or unassign the BeyondTrust app (**`POST /groups/:id/btapp`**)**

- **Assign:** the group and all its members enter BeyondTrust provisioning scope.
- **Unassign:** the assignment is deleted. SCIM then removes the group from BeyondTrust and deprovisions members who are not in scope through another group.

**Rename, delete, add or remove members**: same pattern as Users. Each change is audited, and membership changes call `provisionOnDemand`.

### 10.5 JIT assignment module (`jit.js` + `scheduler.js`)

JIT gives a user **temporary membership** of a group that is assigned to the BeyondTrust app. Through SCIM, the user gets the BeyondTrust rights of that group for the time window only.

**Who and what can be picked**

- **Users:** only users already provisioned in BeyondTrust.
- **Groups:** every group assigned to the BeyondTrust app, whatever its name prefix.

**States**

```mermaid
stateDiagram-v2
    [*] --> scheduled: POST /jit
    scheduled --> active: start time reached<br/>addMember + provisionOnDemand
    scheduled --> cancelled: Cancel before start
    scheduled --> expired: whole window passed before activation
    scheduled --> failed: addMember failed
    active --> expired: end time reached<br/>removeMember + provisionOnDemand
    active --> revoked: Revoke early
    expired --> [*]
    revoked --> [*]
    cancelled --> [*]
    failed --> [*]
```

**Create (**`POST /jit`**)**

1. Check that a user and group were picked and that the duration (days + hours + minutes) is at least 1 minute.
2. Start = now, or the chosen time if "start later". End = start + duration.
3. Save the grant as `scheduled` and audit `JIT SCHEDULE`.
4. If the start time is now or in the past, activate it immediately. Otherwise, the scheduler activates it.

**Scheduler tick** (every `JIT_SCHEDULER_INTERVAL_SEC`, default 30 seconds; the first run is 2 seconds after start-up; a tick never overlaps the previous one)

1. For each `scheduled` grant whose start time has passed:
   - if its end time has also passed, mark it `expired` ("window passed before activation") without calling Graph;
   - otherwise **activate**: add the member in Entra, then `provisionOnDemand`. Success → `active`. If adding the member fails → `failed`. A provisioning failure is only recorded in `lastError`; the grant is still active.
2. For each `active` grant whose end time has passed, **deactivate**:
   - If **another active grant** covers the same user and group, the membership is **kept** and the grant is closed with the note "overlapping active grant".
   - Otherwise remove the member in Entra, then `provisionOnDemand`.
   - If the removal fails, the grant **stays** `active` and is retried on the next tick, so access is never silently left behind.

**Cancel / revoke (**`POST /jit/:id/cancel`**)**: a `scheduled` grant becomes `cancelled` with no Graph call. An `active` grant is deactivated at once and becomes `revoked`.

> **Timing caveat:** without `provisionOnDemand` configured (`ENTRA_BT_SYNC_JOB_ID` / `ENTRA_BT_SYNC_RULE_ID`), BeyondTrust only sees changes on the \~40-minute SCIM cycle. A short JIT window could start and end before BeyondTrust notices.

### 10.6 Assets & accounts module (`pam.js`)

**Scope rules (applied to every page and action)**

1. Only smart groups whose title contains `BT_SMARTGROUP_FILTER` (default `telco`) are visible. Opening any other smart group ID returns **403**.
2. Smart groups have three **independent** types: Asset, Managed System and Managed Account. Each smart group shows only its own object type, read through its own endpoint. Children are never derived from parents.
3. **Type guard:** an action must start from a smart group of the matching type. For example, assets are created only from an Asset smart group. A mismatch returns **400**.
4. **Membership guard (**`inScope`**):** edit, delete and rotate check that the object is currently a member of the smart group it was opened from. If not, the app returns **403**.
5. **Parent guard:** a new managed system's asset must be in **some** telco Asset smart group. A new managed account's system must be in **some** telco Managed System smart group.
6. **Landing check (**`landed`**):** after a create or edit, the app reprocesses the smart group (`POST SmartRules/{id}/Process`) and re-reads its members. If the object did not appear, it shows a warning: the object exists in BeyondTrust but does not match the rule, so it is not visible in that smart group.

```mermaid
flowchart TD
    O[Open smart group /pam/sg/:id] --> T{Title contains telco?}
    T -- No --> F403[403 outside telco scope]
    T -- Yes --> TY{Smart group type}
    TY -- Asset --> A1[Create / edit / delete asset]
    TY -- Managed System --> S1[Create / delete managed system]
    TY -- Managed Account --> M1[Create / delete account, rotate,<br/>raise session request]
    A1 --> G{Edit/delete: object is a member?}
    S1 --> G
    M1 --> G
    G -- No --> F403b[403 not a member]
    G -- Yes --> W[Call BeyondTrust → audit]
    W --> P[Create/edit: reprocess rule,<br/>warn if object did not land]
```

**Create asset (from an Asset smart group)**

1. Asset name and IP address are required. The name is pre-filled with `BT_TELCO_ASSET_PREFIX` (for example `TLC-`) so it matches the telco rule.
2. `POST Workgroups/{id}/Assets` creates the asset (workgroup 1 if none is chosen).
3. If `BT_TELCO_ATTRIBUTE_ID` is set, the asset gets that attribute (for rules that match on an attribute).
4. If "also create managed system" is ticked, `POST Assets/{id}/ManagedSystems` runs. If it fails, the asset is kept and the error is shown. The new system appears in Managed System smart groups that match it, **not** in this Asset smart group.
5. Landing check, then audit.

**Create managed system (from a Managed System smart group)**

1. Pick an asset from the union of all telco Asset smart groups.
2. Choose a platform, a password policy and the change schedule. A **functional account is required when auto-management is on**; BeyondTrust rejects the call without it.
3. `POST Assets/{assetId}/ManagedSystems`, then the landing check.

**Create managed account (from a Managed Account smart group)**

1. Pick a system from the union of all telco Managed System smart groups.
2. Account name is required; the password is optional. The app **always sets** `ApiEnabled = true`, otherwise the account cannot be requested or rotated through the API.
3. `POST ManagedSystems/{id}/ManagedAccounts`, then the landing check. The password is **never written to the audit log**.

**Delete**: asset, system or account, after the membership guard. Deleting a managed system also removes its managed accounts in BeyondTrust.

**Rotate (**`POST …/accounts/:acc/rotate`**)**: membership guard, then `POST ManagedAccounts/{id}/Credentials/Change` with `Queue: false` (change now). Success and failure are both audited.

### 10.7 Session requests and approvals (`requests.js`)

**Who BeyondTrust sees:** every request call runs **as a real BeyondTrust user** through RunAs, never as the service identity:

| Action | RunAs identity |
| --- | --- |
| Create request, check in, read status | the **requester** (the Entra user's UPN) |
| Approve, deny, read approver queue | the **approver's BT RunAs** from Settings → Accounts |

**Raise a request (**`POST /requests`**)**

1. Requester, managed account and reason are required.
2. The smart group must be a telco **Managed Account** smart group, and the account must be a member of it.
3. The request is saved locally as `pending_iga` with the duration (at least 1 minute, default 60), access type (default `View`) and an optional ticket number.
4. What happens next depends on `APPROVAL_MODE`:
   - `iga` (default): it waits in the webapp for an approver.
   - `beyondtrust`: it is submitted to BeyondTrust at once as the requester (`bt_pending`). If BeyondTrust rejects it, the status becomes `failed`.

**Local request states**

```mermaid
stateDiagram-v2
    [*] --> pending_iga: POST /requests
    pending_iga --> bt_pending: approved in IGA → submitted as requester<br/>(or at once in beyondtrust mode)
    pending_iga --> denied: denied in IGA (no BeyondTrust call)
    pending_iga --> failed: BeyondTrust rejected the submit
    bt_pending --> approved: approved in BeyondTrust as approver<br/>or policy auto-approved
    bt_pending --> denied: denied in BeyondTrust as approver
    approved --> closed: check-in, or expired/cancelled in BeyondTrust
    bt_pending --> closed: expired/cancelled in BeyondTrust
```

**Approve,** `iga` **mode (**`POST /approvals/:id/approve`**)**

```mermaid
sequenceDiagram
    actor Op as Operator
    actor Ap as Approver
    participant IGA as IGA Bridge
    participant BT as BeyondTrust
    Op->>IGA: Raise request (pending_iga)
    Ap->>IGA: Approve
    IGA->>IGA: SoD check (not creator, not requester)
    IGA->>BT: POST /Requests (RunAs = requester)
    BT-->>IGA: RequestID (bt_pending)
    IGA->>BT: PUT /Requests/{id}/Approve (RunAs = approver)
    alt approved
        BT-->>IGA: OK → approved
    else nothing to approve (policy auto-approved) or error
        BT-->>IGA: error → kept in lastError, status refreshed from BeyondTrust
    end
```

1. **Segregation of duties:** the approver cannot be the person who created the request in the webapp, and their BT RunAs cannot be the requester. BeyondTrust also blocks approving your own request.
2. If the request is still `pending_iga`, the IGA approval is recorded (audit `APPROVE`, stage IGA). The request is then submitted to BeyondTrust **as the requester**. If BeyondTrust rejects the submit, the request becomes `failed`.
3. If the approver has a BT RunAs, the app approves in BeyondTrust **as the approver**. Success → `approved`.
4. If that approval fails (most often because the access policy already **auto-approved** the request), the error is kept in `lastError` and the real status is read back from BeyondTrust.
5. If the approver has **no** BT RunAs, the BeyondTrust decision is left to the access policy, and a note is saved on the request.

**Approve,** `beyondtrust` **mode**: the request is already `bt_pending`, so only steps 1, 3 and 4 run.

**Deny (**`POST /approvals/:id/deny`**)**

- Still `pending_iga`: denied locally only. BeyondTrust never sees the request.
- Already `bt_pending`: denied in BeyondTrust as the approver. This requires a BT RunAs.

**Native queue (**`/approvals`**,** `POST /approvals/native/:rid/:op`**)**: the Approvals page also lists pending requests in the approver's own BeyondTrust queue that were **raised outside the webapp**, and lets the approver approve or deny them as themselves.

**Status sync**: when `/requests` loads, up to 20 open requests are refreshed from BeyondTrust (as the requester), using this mapping:

| BeyondTrust status | Local status |
| --- | --- |
| Pending | `bt_pending` |
| Approved, Active | `approved` |
| Denied | `denied` |
| Expired, Canceled, Cancelled | `closed` |

If the refresh fails, the last known status is kept.

**Check in (**`POST /requests/:id/checkin`**)**: `PUT Requests/{id}/Checkin` as the requester. The request becomes `closed`. If the account's policy says so, BeyondTrust rotates the password on check-in.

### 10.8 Audit trail (`services/audit.js`, `routes/audit.js`)

1. Every create, update, delete, membership change, JIT event, rotation, request, approval and login writes one **append-only** record: time, actor, category, action, target, target ID, system (`Entra ID`, `BeyondTrust` or `IGA`), result (`SUCCESS` or `FAILED`) and detail.
2. Failed attempts are logged too, with the error message as the detail.
3. Secrets are never logged: temporary passwords and managed account passwords are left out.
4. `/audit` filters the log; `/audit.csv` exports it.
5. BeyondTrust keeps its **own** audit of the same actions under the real requester and approver, because of RunAs.

### 10.9 Error handling at a glance

| Situation | Behaviour |
| --- | --- |
| `provisionOnDemand` fails or is not configured | Ignored. The Entra change stands; SCIM syncs it on the next cycle. JIT records the error in `lastError`. |
| Group created but app assignment fails | Group kept; warning shown. |
| Asset created but managed system fails | Asset kept; error shown in the message. |
| New object does not match the smart rule | Object kept in BeyondTrust; warning that it is not visible in the smart group. |
| JIT removal fails at expiry | Grant stays `active`; retried every tick. |
| BeyondTrust rejects a request submit | Local request becomes `failed` with the error. |
| BeyondTrust approve fails after IGA approval | Error kept in `lastError`; status re-read from BeyondTrust (usually auto-approved). |
| BeyondTrust session expires (`401`) | The client signs in again once and retries the call. |
| Entra add-member "already exists" / remove-member `404` | Treated as success (idempotent). |
| Smart group outside telco scope, wrong type, or object not a member | Request refused with `403` or `400`. |
