# API Guide: IGA Bridge (Entra ID → BeyondTrust Pathfinder)

This guide lists every external API call the IGA Bridge makes, grouped by module and function. For each call it gives:

- the HTTP method and endpoint,
- the permission or role it needs,
- whether that permission is **READ-ONLY** or **READ-WRITE**,
- a link to the official Microsoft or BeyondTrust documentation the call is based on.

Use it when you register the app in Entra ID, set up the BeyondTrust API registration, or review the permissions with a security team.

**Legend**

| Mark | Meaning |
|---|---|
| 🟢 **READ** | The call only reads data. A read-only permission is enough. |
| 🔴 **WRITE** | The call creates, changes or deletes data. It needs a read-write (Full Control) permission or a role that allows the action. |
| 🟡 **ROLE** | BeyondTrust checks a Password Safe role (Requestor, Approver) on the smart group, not a feature permission. The call still changes state. |

> **Mock mode needs no permissions.** With `MOCK_ENTRA=true` and `MOCK_BT=true` (the default), no external API is called. Everything below applies only when you set them to `false`.

---

## Contents

1. [Permission summary (read this first)](#1-permission-summary-read-this-first)
2. [Architecture and code map](#2-architecture-and-code-map)
3. [Microsoft Graph module: `src/services/graph.js`](#3-microsoft-graph-module-srcservicesgraphjs)
4. [BeyondTrust module: `src/services/beyondtrust.js`](#4-beyondtrust-module-srcservicesbeyondtrustjs)
5. [Webapp modules (routes) and the APIs behind them](#5-webapp-modules-routes-and-the-apis-behind-them)
6. [JIT scheduler: `src/services/scheduler.js`](#6-jit-scheduler-srcservicesschedulerjs)
7. [Preflight check: `scripts/preflight.js`](#7-preflight-check-scriptspreflightjs)
8. [Configuration reference (`.env`)](#8-configuration-reference-env)
9. [Official documentation index](#9-official-documentation-index)

---

## 1. Permission summary (read this first)

### 1.1 Microsoft Entra ID: Microsoft Graph application permissions

The app signs in with **client credentials** (app-only). Every permission below is an **Application** permission and needs **admin consent**.

| Permission | Type | Used by | Needed for |
|---|---|---|---|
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
|---|---|---|
| Smart Rule access on the **telco** smart groups | 🔴 **Read/Write** (🟢 Read if you never call `Process`) | List smart groups and their members; reprocess a rule after a create. |
| Asset Management | 🔴 **Full Control** (🟢 Read for browse only) | Create, edit and delete assets; set asset attributes. |
| Password Safe System Management | 🔴 **Full Control** (🟢 Read for browse only) | Create and delete managed systems; read platforms. |
| Password Safe Account Management | 🔴 **Full Control** (🟢 Read for browse only) | Create and delete managed accounts; read functional accounts; rotate passwords. |
| Credentials Manager role on Managed Account smart groups | 🔴 **WRITE** | Rotate (change) credentials on demand. |

#### Password Safe roles for impersonated (RunAs) users

| Role on the telco Managed Account smart group | Type | Who | Needed for |
|---|---|---|---|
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
|---|---|---|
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

---

## 3. Microsoft Graph module: `src/services/graph.js`

**Base URL:** `https://graph.microsoft.com/v1.0`
**Common behaviour**

- `g(method, path, body)` adds the bearer token, parses JSON, and throws `Graph <METHOD> <path> -> <status>: <message>` on errors.
- `pageAll(path)` follows `@odata.nextLink` and stops at 2,000 items (demo safety cap).
- Search calls send `ConsistencyLevel: eventual` with `$count=true`, which Graph requires for `$search` on directory objects.

Docs: [Paging](https://learn.microsoft.com/en-us/graph/paging) · [Advanced queries on directory objects (`ConsistencyLevel`, `$search`, `$count`)](https://learn.microsoft.com/en-us/graph/aad-advanced-queries) · [Throttling](https://learn.microsoft.com/en-us/graph/throttling)

### 3.1 Authentication: `getToken()`

| Item | Value |
|---|---|
| Endpoint | `POST https://login.microsoftonline.com/{ENTRA_TENANT_ID}/oauth2/v2.0/token` |
| Body | `grant_type=client_credentials`, `client_id`, `client_secret`, `scope=https://graph.microsoft.com/.default` |
| Permission | None (returns a token carrying the admin-consented app permissions) |
| Caching | Token reused until 60 seconds before expiry |

Docs: [OAuth 2.0 client credentials flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow)

### 3.2 Users

| Function | Method + endpoint | Permission (least → used) | R/W | Official doc |
|---|---|---|---|---|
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
|---|---|---|---|---|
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
|---|---|---|---|---|
| `listBtAppAssignments()` | `GET /servicePrincipals/{ENTRA_BT_SP_ID}/appRoleAssignedTo?$top=999` | `Application.Read.All` | 🟢 READ | [List appRoleAssignedTo](https://learn.microsoft.com/en-us/graph/api/serviceprincipal-list-approleassignedto?view=graph-rest-1.0) |
| `resolveAppRoleId()` | `GET /servicePrincipals/{ENTRA_BT_SP_ID}?$select=appRoles`. Picks the first enabled user role that is not `msiam_access`, unless `ENTRA_BT_APP_ROLE_ID` is set. | `Application.Read.All` | 🟢 READ | [Get servicePrincipal](https://learn.microsoft.com/en-us/graph/api/serviceprincipal-get?view=graph-rest-1.0) |
| `assignToBtApp(principalId)` | `POST /servicePrincipals/{ENTRA_BT_SP_ID}/appRoleAssignedTo` with `{principalId, resourceId, appRoleId}` | `AppRoleAssignment.ReadWrite.All` + `Application.Read.All` | 🔴 WRITE | [Grant appRoleAssignment](https://learn.microsoft.com/en-us/graph/api/serviceprincipal-post-approleassignedto?view=graph-rest-1.0) |
| `unassignFromBtApp(principalId)` | `GET` assignments, then `DELETE /servicePrincipals/{ENTRA_BT_SP_ID}/appRoleAssignedTo/{assignmentId}` | `AppRoleAssignment.ReadWrite.All` | 🔴 WRITE | [Delete appRoleAssignedTo](https://learn.microsoft.com/en-us/graph/api/serviceprincipal-delete-approleassignedto?view=graph-rest-1.0) |
| `btProvisionedUserIds()` *(helper)* | Builds the set of users in BeyondTrust scope: direct user assignments plus members of assigned groups. Uses `listBtAppAssignments` and `listGroupMembers`. | `Application.Read.All` + `GroupMember.Read.All` | 🟢 READ | (see the two calls above) |
| `listBtAssignedGroups()` *(helper)* | Groups assigned to the BeyondTrust app, regardless of the `BT-` prefix | `Application.Read.All` (+ `Group.Read.All`) | 🟢 READ | (see above) |

Background: [Assign users and groups to an application](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/assign-user-or-group-access-portal) · [Scoping users or groups to be provisioned](https://learn.microsoft.com/en-us/entra/identity/app-provisioning/define-conditional-rules-for-provisioning-user-accounts)

### 3.5 Provision on demand

| Function | Method + endpoint | Permission | R/W | Official doc |
|---|---|---|---|---|
| `provisionOnDemand({userId, groupId, memberIds})` | `POST /servicePrincipals/{ENTRA_BT_SP_ID}/synchronization/jobs/{ENTRA_BT_SYNC_JOB_ID}/provisionOnDemand` with `parameters[{ruleId, subjects}]` | `Synchronization.ReadWrite.All` | 🔴 WRITE | [synchronizationJob: provisionOnDemand](https://learn.microsoft.com/en-us/graph/api/synchronization-synchronizationjob-provisionondemand?view=graph-rest-1.0) |

- It is skipped (`{skipped: …}`) if the job ID or rule ID is not set.
- Microsoft limits: **5 calls per 10 seconds**, and a group call handles **at most 5 members**. The code sends only the first 5 `memberIds`.
- Why it matters: Entra provisions to BeyondTrust about every 40 minutes. A short JIT grant could start and end without BeyondTrust seeing it. See [How provisioning works](https://learn.microsoft.com/en-us/entra/identity/app-provisioning/how-provisioning-works) and [Provision on demand](https://learn.microsoft.com/en-us/entra/identity/app-provisioning/provision-on-demand).

**One-time lookups for the `.env` values** (run once by an admin, for example in Graph Explorer; not called by the app):

| Lookup | Endpoint | Permission | R/W | Official doc |
|---|---|---|---|---|
| Job ID → `ENTRA_BT_SYNC_JOB_ID` | `GET /servicePrincipals/{ENTRA_BT_SP_ID}/synchronization/jobs` | `Synchronization.Read.All` | 🟢 READ | [List synchronization jobs](https://learn.microsoft.com/en-us/graph/api/synchronization-synchronization-list-jobs?view=graph-rest-1.0) |
| Rule ID → `ENTRA_BT_SYNC_RULE_ID` | `GET /servicePrincipals/{ENTRA_BT_SP_ID}/synchronization/jobs/{jobId}/schema` → `synchronizationRules[].id` | `Synchronization.Read.All` | 🟢 READ | [Get synchronizationSchema](https://learn.microsoft.com/en-us/graph/api/synchronization-synchronizationschema-get?view=graph-rest-1.0) |

---

## 4. BeyondTrust module: `src/services/beyondtrust.js`

**Base URL:** `BT_BASE_URL`, for example `https://<tenant>.ps.beyondtrustcloud.com/BeyondTrust/api/public/v3`
**Common behaviour**

- `call(method, path, body, {runas})` signs in on first use **per identity** (service identity or one RunAs user), keeps that identity's session cookie, and retries once after a `401` by signing in again.
- Errors are thrown as `BeyondTrust <METHOD> <path> -> <status>: <body>`. BeyondTrust adds sub-codes such as `4031` (no access or API not enabled), `4033` (approver cannot act on own request) and `4034` (request not yet approved).

General docs: [BeyondInsight and Password Safe API usage](https://docs.beyondtrust.com/bips/reference/beyondinsight-and-password-safe-api-usage) · [REST API guide (v25.2)](https://docs.beyondtrust.com/bips/v25.2/docs/api) · [BeyondInsight APIs](https://docs.beyondtrust.com/bips/v25.2/docs/beyondinsight-apis)

> **Version note:** BeyondTrust's docs are versioned (v24.3, v25.1, v25.2, v25.3, and the unversioned "current" reference). Endpoint pages linked below use the current reference or v25.3. Check the page for the version your Pathfinder tenant runs. Links marked † follow the docs site's URL pattern for that endpoint; if one does not open, search its title in the [API reference](https://docs.beyondtrust.com/bips/reference/beyondinsight-and-password-safe-api-usage).

### 4.1 Authentication and sessions

| Function | Method + endpoint | Permission | R/W | Official doc |
|---|---|---|---|---|
| `oauthToken()` (`BT_AUTH_MODE=oauth`) | `POST /Auth/connect/token` with `grant_type=client_credentials`, `client_id`, `client_secret` | API Access Policy registration + application user | n/a | [API usage: authentication](https://docs.beyondtrust.com/bips/reference/beyondinsight-and-password-safe-api-usage) · [API registration (Pathfinder)](https://docs.beyondtrust.com/bips/v25.3/docs/pathfinder-api-registration) |
| `authHeaders(runas)` | OAuth: `Authorization: Bearer <token>` plus `RunAs: <user>` when impersonating. PS-Auth: `Authorization: PS-Auth key=<BT_API_KEY>; runas=<user>; [pwd=[…];]` | OAuth: RunAs user must be in the **same group** as the application user. PS-Auth: **User override** allowed on the API Key Policy. | n/a | [API usage: authentication](https://docs.beyondtrust.com/bips/reference/beyondinsight-and-password-safe-api-usage) · [Configure API registration](https://docs.beyondtrust.com/bips/docs/ps-configure-api-registration) |
| `signIn(runas)` | `POST /Auth/SignAppIn` → session cookie stored per identity | Valid registration | n/a | [API usage: authentication](https://docs.beyondtrust.com/bips/reference/beyondinsight-and-password-safe-api-usage) |
| `signOutAll()` | `POST /Auth/Signout` for every open session | none | n/a | [API usage: authentication](https://docs.beyondtrust.com/bips/reference/beyondinsight-and-password-safe-api-usage) |

### 4.2 Smart groups (smart rules)

Only smart groups whose title contains `BT_SMARTGROUP_FILTER` (default `telco`) are visible. Asset, Managed System and Managed Account smart rules are **independent**; each is read only through its own endpoint.

| Function | Method + endpoint | Permission (service identity) | R/W | Official doc |
|---|---|---|---|---|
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
|---|---|---|---|---|
| `workgroups()` | `GET /Workgroups` | Authenticated user (workgroup read) | 🟢 READ | [Get Workgroups](https://docs.beyondtrust.com/bips/reference/get-api-public-v3-workgroups) † |
| `platforms()` | `GET /Platforms` | PS System Management **Read** | 🟢 READ | [Get all platforms](https://docs.beyondtrust.com/bips/v25.3/reference/get-api-public-v3-platforms) |
| `functionalAccounts()` | `GET /FunctionalAccounts` | PS Account Management **Read** | 🟢 READ | [Get Functional Accounts](https://docs.beyondtrust.com/bips/reference/get-api-public-v3-functionalaccounts) † |
| `passwordRules()` | `GET /PasswordRules` | PS System Management **Read** (password policy read) | 🟢 READ | [Get all password rules](https://docs.beyondtrust.com/bips/reference/get-api-public-v3-passwordrules) |

### 4.4 Assets

| Function | Method + endpoint | Permission | R/W | Official doc |
|---|---|---|---|---|
| `createAsset(workgroupId, body)` | `POST /Workgroups/{workgroupId}/Assets` (`AssetName`, `IPAddress` required) | Asset Management **Full Control** | 🔴 WRITE | [Create asset by workgroup ID](https://docs.beyondtrust.com/bips/v25.3/reference/post-api-public-v3-workgroups-workgroupid-assets) |
| `getAsset(id)` | `GET /Assets/{id}` | Asset Management **Read** | 🟢 READ | [Get Asset by ID](https://docs.beyondtrust.com/bips/reference/get-api-public-v3-assets-id) † |
| `updateAsset(id, body)` | `PUT /Assets/{id}` | Asset Management **Full Control** | 🔴 WRITE | [Update Asset](https://docs.beyondtrust.com/bips/reference/put-api-public-v3-assets-id) † |
| `deleteAsset(id)` | `DELETE /Assets/{id}` | Asset Management **Full Control** | 🔴 WRITE | [Delete Asset](https://docs.beyondtrust.com/bips/reference/delete-api-public-v3-assets-id) † |
| `setAssetAttribute(assetId, attributeId)` | `POST /Assets/{assetId}/Attributes/{attributeId}` (only if `BT_TELCO_ATTRIBUTE_ID` is set) | Asset Management **Full Control** | 🔴 WRITE | [Assign attribute to asset](https://docs.beyondtrust.com/bips/reference/post-api-public-v3-assets-assetid-attributes-attributeid) † |

### 4.5 Managed systems

| Function | Method + endpoint | Permission | R/W | Official doc |
|---|---|---|---|---|
| `createManagedSystem(assetId, body)` | `POST /Assets/{assetId}/ManagedSystems`. Body includes `PlatformID`, `PasswordRuleID`, `FunctionalAccountID` (required when `AutoManagementFlag=true`), change schedule and release durations. | PS System Management **Full Control** | 🔴 WRITE | [Create asset-based managed system](https://docs.beyondtrust.com/bips/reference/post-api-public-v3-assets-assetid-managedsystems) |
| `deleteManagedSystem(id)` | `DELETE /ManagedSystems/{id}` | PS System Management **Full Control** | 🔴 WRITE | [Delete Managed System](https://docs.beyondtrust.com/bips/reference/delete-api-public-v3-managedsystems-id) † |

Related: [Create managed system in workgroup](https://docs.beyondtrust.com/bips/reference/post-api-public-v3-workgroups-workgroupid-managedsystems) (not used by the app; shows the `AutoManagementFlag` / `FunctionalAccountID` rule).

### 4.6 Managed accounts and rotation

| Function | Method + endpoint | Permission | R/W | Official doc |
|---|---|---|---|---|
| `createManagedAccount(systemId, body)` | `POST /ManagedSystems/{systemId}/ManagedAccounts`. The app always sends `ApiEnabled: true`. | PS Account Management **Full Control** | 🔴 WRITE | [Create managed account in managed system](https://docs.beyondtrust.com/bips/v25.3/reference/post-api-public-v3-managedsystems-managedsystemid-managedaccounts) |
| `deleteManagedAccount(id)` | `DELETE /ManagedAccounts/{id}` | PS Account Management **Full Control** | 🔴 WRITE | [Delete Managed Account](https://docs.beyondtrust.com/bips/reference/delete-api-public-v3-managedaccounts-id) † |
| `rotate(accountId)` | `POST /ManagedAccounts/{accountId}/Credentials/Change` with `{"Queue": false}` (change now) | PS Account Management **Full Control** / Credentials Manager role on the smart group | 🔴 WRITE | [Change managed account credentials](https://docs.beyondtrust.com/bips/reference/post-api-public-v3-managedaccounts-managedaccountid-credentials-change) † |

> The app **never retrieves passwords** (`GET Credentials/{requestId}` is not used). Users open approved requests in the BeyondTrust portal.

### 4.7 Access requests (always run as a real user via RunAs)

| Function | Method + endpoint | Runs as | Role needed | R/W | Official doc |
|---|---|---|---|---|---|
| `createRequest(runas, body)` | `POST /Requests` with `SystemID`, `AccountID`, `DurationMinutes`, `AccessType`, `Reason`, `TicketNumber`, `ConflictOption: "reuse"` | Requester | **Requestor** (or Requestor/Approver) on the account's smart group; account must be API-enabled | 🟡 ROLE / WRITE | [Create release request](https://docs.beyondtrust.com/bips/v25.3/reference/post-api-public-v3-requests) |
| `listRequests(runas, {status, queue})` | `GET /Requests?status=all\|pending\|active&queue=req\|app` (`req` = my requests, `app` = my approver queue) | Requester or approver | Requestor / Approver | 🟢 READ | [Get Requests](https://docs.beyondtrust.com/bips/reference/get-api-public-v3-requests) † |
| `approve(runas, id, reason)` | `PUT /Requests/{id}/Approve` with `{Reason}` | Approver | **Approver**; cannot approve own request | 🟡 ROLE / WRITE | [Approve pending request](https://docs.beyondtrust.com/bips/reference/put-api-public-v3-requests-id-approve) † |
| `deny(runas, id, reason)` | `PUT /Requests/{id}/Deny` with `{Reason}` | Approver | **Approver** (error `4033` on own request) | 🟡 ROLE / WRITE | [Deny/cancel pending request](https://docs.beyondtrust.com/bips/reference/put-api-public-v3-requests-id-deny) |
| `checkin(runas, id, reason)` | `PUT /Requests/{id}/Checkin` with `{Reason}` | Requester | **Requestor** (error `4034` if not yet approved) | 🟡 ROLE / WRITE | [Check-in/release request](https://docs.beyondtrust.com/bips/reference/put-api-public-v3-requests-id-checkin) |

Background: [Approvals](https://docs.beyondtrust.com/bips/v24.3/docs/ps-approvals) · [Role-based access](https://docs.beyondtrust.com/bips/v24.3/docs/ps-configure-role-based-access)

---

## 5. Webapp modules (routes) and the APIs behind them

Webapp roles: **admin**, **operator**, **approver** (local accounts, `src/routes/auth.js`).

### 5.1 Users: `src/routes/users.js`

| Route | Webapp role | Calls | Entra permission | R/W |
|---|---|---|---|---|
| `GET /users` | any signed-in | `listUsers`, `btProvisionedUserIds`, `getUserGroups` | `User.Read.All`, `GroupMember.Read.All`, `Application.Read.All` | 🟢 READ |
| `GET /users/new` | admin/operator | `listGroups` | `Group.Read.All` | 🟢 READ |
| `POST /users` | admin/operator | `createUser`, `addMember`, `getGroup`, `provisionOnDemand` | `User.ReadWrite.All`, `GroupMember.ReadWrite.All`, `Synchronization.ReadWrite.All` | 🔴 WRITE |
| `GET /users/:id` | any signed-in | `getUser`, `getUserGroups`, `listGroups` | read permissions | 🟢 READ |
| `POST /users/:id` | admin/operator | `updateUser` (edit, enable/disable) | `User.ReadWrite.All` | 🔴 WRITE |
| `POST /users/:id/delete` | admin/operator | `getUser`, `deleteUser` | `User.ReadWrite.All` | 🔴 WRITE |
| `POST /users/:id/groups` | admin/operator | `addMember`, `provisionOnDemand` | `GroupMember.ReadWrite.All`, `Synchronization.ReadWrite.All` | 🔴 WRITE |
| `POST /users/:id/groups/:gid/remove` | admin/operator | `removeMember`, `provisionOnDemand` | `GroupMember.ReadWrite.All`, `Synchronization.ReadWrite.All` | 🔴 WRITE |

### 5.2 Groups: `src/routes/groups.js`

| Route | Calls | Entra permission | R/W |
|---|---|---|---|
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
|---|---|---|---|---|
| `GET /jit` | admin/operator | `listUsers`, `btProvisionedUserIds`, `listBtAssignedGroups` | `User.Read.All`, `GroupMember.Read.All`, `Application.Read.All` | 🟢 READ |
| `POST /jit` | admin/operator | `getUser`, `getGroup`; if the start is now, `scheduler.activate` → `addMember` + `provisionOnDemand` | `GroupMember.ReadWrite.All`, `Synchronization.ReadWrite.All` | 🔴 WRITE |
| `POST /jit/:id/cancel` | admin/operator | Scheduled grant: local only. Active grant: `scheduler.deactivate` → `removeMember` + `provisionOnDemand` | `GroupMember.ReadWrite.All`, `Synchronization.ReadWrite.All` | 🔴 WRITE |

The user picker shows only users already in BeyondTrust scope. The group picker shows every group assigned to the BeyondTrust app.

### 5.4 Assets & accounts: `src/routes/pam.js`

Every write is checked against the smart group the user opened (`inScope`: the rule type must match and the object must be a member). After a create, the app calls `processSmartRule` and warns if the new object did not land in the group.

| Route | Webapp role | BeyondTrust calls | BT permission | R/W |
|---|---|---|---|---|
| `GET /pam` | any signed-in | `GET SmartRules?type=…` | Smart Rule **Read** | 🟢 READ |
| `GET /pam/sg/:id` | any signed-in | `GET SmartRules/{id}/Assets\|ManagedSystems\|ManagedAccounts`, lookups (`Workgroups`, `Platforms`, `FunctionalAccounts`, `PasswordRules`) | Read on Smart Rule, Asset, System, Account Management | 🟢 READ |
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
|---|---|---|---|---|---|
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
|---|---|---|
| `GET /` (dashboard) | Graph `listUsers` (counts) | 🟢 READ |
| `/login`, `/register`, `/logout`, `/settings/accounts` | none (local bcrypt accounts) | n/a |
| `GET /audit`, `GET /audit.csv` | none (local append-only log) | n/a |

---

## 6. JIT scheduler: `src/services/scheduler.js`

Runs every `JIT_SCHEDULER_INTERVAL_SEC` (default 30 seconds). States: `scheduled → active → expired`, with `cancelled` and `revoked` for early ends.

| Function | Calls | Entra permission | R/W |
|---|---|---|---|
| `activate(j)` | `graph.addMember` → `provisionOnDemand({groupId, memberIds:[userId]})` | `GroupMember.ReadWrite.All`, `Synchronization.ReadWrite.All` | 🔴 WRITE |
| `deactivate(j)` | Skipped if another active grant covers the same user and group. Otherwise `graph.removeMember` → `provisionOnDemand` | `GroupMember.ReadWrite.All`, `Synchronization.ReadWrite.All` | 🔴 WRITE |
| `tick()` | Activates due grants; expires finished ones. A grant whose whole window passed before activation is marked expired without calling Graph. | as above | 🔴 WRITE |

A failed removal keeps the grant `active` and retries on the next tick.

---

## 7. Preflight check: `scripts/preflight.js`

`npm run preflight [-- user@domain]` runs **read-only** calls against the live tenants and changes nothing.

| Check | Calls | Permission | R/W |
|---|---|---|---|
| Entra users / groups | `GET /users`, `GET /groups` | `User.Read.All`, `Group.Read.All` | 🟢 READ |
| BeyondTrust app assignments + app role | `GET /servicePrincipals/{id}/appRoleAssignedTo`, `GET /servicePrincipals/{id}` | `Application.Read.All` | 🟢 READ |
| BeyondTrust sign-in + smart groups + members | `Auth/connect/token`, `Auth/SignAppIn`, `GET SmartRules?type=…`, `GET SmartRules/{id}/…` | Smart Rule **Read** etc. | 🟢 READ |
| Lookups | `GET Platforms`, `FunctionalAccounts`, `PasswordRules`, `Workgroups` | Read | 🟢 READ |
| RunAs test (optional argument) | `GET Requests` as the given user | Requestor or Approver | 🟢 READ |

Preflight proves read access only. Write permissions are confirmed by the first real create; check admin consent in the Entra portal and Full Control in BeyondInsight.

---

## 8. Configuration reference (`.env`)

| Variable | Used by | Notes |
|---|---|---|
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
