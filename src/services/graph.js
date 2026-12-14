// Microsoft Entra ID via Microsoft Graph (app-only, client credentials).
// Required Graph APPLICATION permissions (admin consent):
//   User.ReadWrite.All, Group.ReadWrite.All, GroupMember.ReadWrite.All,
//   AppRoleAssignment.ReadWrite.All, Application.Read.All,
//   Synchronization.ReadWrite.All (only for provision-on-demand)
const crypto = require('crypto');
const config = require('../config');
const mock = require('./mockStore');

const GRAPH = 'https://graph.microsoft.com/v1.0';
const cfg = config.entra;

// ---------------------------------------------------------------- token
let token = null;
let tokenExp = 0;
async function getToken() {
  if (token && Date.now() < tokenExp - 60_000) return token;
  const res = await fetch(`https://login.microsoftonline.com/${cfg.tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      scope: 'https://graph.microsoft.com/.default',
    }),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`Entra token error: ${j.error_description || j.error}`);
  token = j.access_token;
  tokenExp = Date.now() + j.expires_in * 1000;
  return token;
}

async function g(method, path, body, extraHeaders = {}) {
  const res = await fetch(path.startsWith('http') ? path : GRAPH + path, {
    method,
    headers: {
      Authorization: `Bearer ${await getToken()}`,
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return null;
  const text = await res.text();
  const j = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const msg = j?.error?.message || res.statusText;
    const err = new Error(`Graph ${method} ${path} -> ${res.status}: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return j;
}

async function pageAll(path, headers) {
  let out = [];
  let next = path;
  while (next) {
    const j = await g('GET', next, null, headers);
    out = out.concat(j.value || []);
    next = j['@odata.nextLink'];
    if (out.length > 2000) break; // demo safety cap
  }
  return out;
}

const USER_SELECT = 'id,displayName,givenName,surname,mail,userPrincipalName,accountEnabled,createdDateTime,jobTitle,department';
const GROUP_SELECT = 'id,displayName,description,mailNickname,securityEnabled,mailEnabled,createdDateTime,groupTypes';

function genPassword() {
  // 16 chars, meets Entra complexity
  const base = crypto.randomBytes(12).toString('base64').replace(/[^a-zA-Z0-9]/g, '');
  return `Aa1!${base}`.slice(0, 16);
}
const nick = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 56) || `g${Date.now()}`;

// ---------------------------------------------------------------- real implementation
const real = {
  async listUsers(search) {
    const hdr = { ConsistencyLevel: 'eventual' };
    const s = String(search || '').replace(/"/g, '');
    const q = s ? `&$search=${encodeURIComponent(`"displayName:${s}" OR "userPrincipalName:${s}"`)}&$count=true` : '';
    return pageAll(`/users?$select=${USER_SELECT}&$top=200${q}`, hdr);
  },
  getUser: (id) => g('GET', `/users/${id}?$select=${USER_SELECT}`),
  async getUserGroups(id) {
    const v = await pageAll(`/users/${id}/memberOf/microsoft.graph.group?$select=id,displayName`);
    return v;
  },
  async createUser({ givenName, surname, email, upn }) {
    const password = genPassword();
    const local = (email || `${givenName}.${surname}`).split('@')[0];
    const user = await g('POST', '/users', {
      accountEnabled: true,
      displayName: `${givenName} ${surname}`.trim(),
      givenName,
      surname,
      mail: email || undefined,
      mailNickname: nick(local),
      userPrincipalName: upn || `${local}@${cfg.upnDomain}`,
      passwordProfile: { forceChangePasswordNextSignIn: true, password },
    });
    return { user, tempPassword: password };
  },
  updateUser: (id, patch) => g('PATCH', `/users/${id}`, patch),
  deleteUser: (id) => g('DELETE', `/users/${id}`),

  async listGroups(search) {
    const hdr = { ConsistencyLevel: 'eventual' };
    let filter = 'securityEnabled eq true';
    if (cfg.groupPrefix) filter += ` and startswith(displayName,'${cfg.groupPrefix.replace(/'/g, "''")}')`;
    const s = String(search || '').replace(/"/g, '');
    const q = s ? `&$search=${encodeURIComponent(`"displayName:${s}"`)}` : '';
    return pageAll(`/groups?$select=${GROUP_SELECT}&$filter=${encodeURIComponent(filter)}&$count=true&$top=200${q}`, hdr);
  },
  getGroup: (id) => g('GET', `/groups/${id}?$select=${GROUP_SELECT}`),
  listGroupMembers: (id) => pageAll(`/groups/${id}/members/microsoft.graph.user?$select=id,displayName,userPrincipalName,mail`),
  createGroup: ({ displayName, description }) =>
    g('POST', '/groups', {
      displayName,
      description: description || undefined,
      mailEnabled: false,
      securityEnabled: true,
      mailNickname: nick(displayName),
    }),
  updateGroup: (id, patch) => g('PATCH', `/groups/${id}`, patch),
  deleteGroup: (id) => g('DELETE', `/groups/${id}`),

  async addMember(groupId, userId) {
    try {
      await g('POST', `/groups/${groupId}/members/$ref`, { '@odata.id': `${GRAPH}/directoryObjects/${userId}` });
    } catch (e) {
      if (!/already exist/i.test(e.message)) throw e; // idempotent
    }
  },
  async removeMember(groupId, userId) {
    try {
      await g('DELETE', `/groups/${groupId}/members/${userId}/$ref`);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
  },

  // ---- BeyondTrust enterprise app (SCIM provisioning scope = "assigned users and groups")
  async listBtAppAssignments() {
    if (!cfg.btServicePrincipalId) return [];
    return pageAll(`/servicePrincipals/${cfg.btServicePrincipalId}/appRoleAssignedTo?$top=999`);
  },
  async resolveAppRoleId() {
    if (cfg.btAppRoleId) return cfg.btAppRoleId;
    const sp = await g('GET', `/servicePrincipals/${cfg.btServicePrincipalId}?$select=appRoles`);
    const role = (sp.appRoles || []).find((r) => r.isEnabled && r.allowedMemberTypes.includes('User') && !/msiam_access/i.test(r.value || ''));
    return role ? role.id : '00000000-0000-0000-0000-000000000000';
  },
  async assignToBtApp(principalId) {
    if (!cfg.btServicePrincipalId) throw new Error('ENTRA_BT_SP_ID is not configured');
    return g('POST', `/servicePrincipals/${cfg.btServicePrincipalId}/appRoleAssignedTo`, {
      principalId,
      resourceId: cfg.btServicePrincipalId,
      appRoleId: await this.resolveAppRoleId(),
    });
  },
  async unassignFromBtApp(principalId) {
    const list = await this.listBtAppAssignments();
    const a = list.find((x) => x.principalId === principalId);
    if (a) await g('DELETE', `/servicePrincipals/${cfg.btServicePrincipalId}/appRoleAssignedTo/${a.id}`);
  },

  // ---- Provision on demand: pushes a change to BeyondTrust now instead of waiting for the ~40 min cycle.
  // Limits (Microsoft): 5 calls / 10 s; group on-demand handles max 5 members per call.
  async provisionOnDemand({ userId, groupId, memberIds = [] }) {
    if (!cfg.btSyncJobId || !cfg.btSyncRuleId) return { skipped: 'ENTRA_BT_SYNC_JOB_ID / ENTRA_BT_SYNC_RULE_ID not set' };
    const subjects = groupId
      ? [{ objectId: groupId, objectTypeName: 'Group', links: { members: memberIds.slice(0, 5).map((m) => ({ objectId: m, objectTypeName: 'User' })) } }]
      : [{ objectId: userId, objectTypeName: 'User' }];
    return g('POST', `/servicePrincipals/${cfg.btServicePrincipalId}/synchronization/jobs/${cfg.btSyncJobId}/provisionOnDemand`, {
      parameters: [{ ruleId: cfg.btSyncRuleId, subjects }],
    });
  },
};

// ---------------------------------------------------------------- mock implementation
const M = () => mock.entra();
const fake = {
  async listUsers(search) {
    const s = (search || '').toLowerCase();
    return M().users.filter((u) => !s || u.displayName.toLowerCase().includes(s) || u.userPrincipalName.toLowerCase().includes(s));
  },
  async getUser(id) { const u = M().users.find((x) => x.id === id); if (!u) throw new Error('User not found'); return u; },
  async getUserGroups(id) { return M().groups.filter((gr) => (M().members[gr.id] || []).includes(id)).map(({ id: gid, displayName }) => ({ id: gid, displayName })); },
  async createUser({ givenName, surname, email, upn }) {
    const local = (email || `${givenName}.${surname}`).split('@')[0];
    const u = { id: crypto.randomUUID(), displayName: `${givenName} ${surname}`.trim(), givenName, surname, mail: email, userPrincipalName: upn || `${local}@${cfg.upnDomain}`, accountEnabled: true, createdDateTime: new Date().toISOString() };
    M().users.push(u); mock.save();
    return { user: u, tempPassword: genPassword() };
  },
  async updateUser(id, patch) { Object.assign(await fake.getUser(id), patch); mock.save(); },
  async deleteUser(id) { const d = M(); d.users = d.users.filter((u) => u.id !== id); Object.keys(d.members).forEach((k) => { d.members[k] = d.members[k].filter((m) => m !== id); }); mock.save(); },
  async listGroups(search) {
    const s = (search || '').toLowerCase();
    return M().groups.filter((gr) => (!cfg.groupPrefix || gr.displayName.startsWith(cfg.groupPrefix)) && (!s || gr.displayName.toLowerCase().includes(s)));
  },
  async getGroup(id) { const gr = M().groups.find((x) => x.id === id); if (!gr) throw new Error('Group not found'); return gr; },
  async listGroupMembers(id) { const ids = M().members[id] || []; return M().users.filter((u) => ids.includes(u.id)); },
  async createGroup({ displayName, description }) {
    const gr = { id: crypto.randomUUID(), displayName, description, mailNickname: nick(displayName), securityEnabled: true, mailEnabled: false, createdDateTime: new Date().toISOString() };
    M().groups.push(gr); M().members[gr.id] = []; mock.save(); return gr;
  },
  async updateGroup(id, patch) { Object.assign(await fake.getGroup(id), patch); mock.save(); },
  async deleteGroup(id) { const d = M(); d.groups = d.groups.filter((x) => x.id !== id); delete d.members[id]; d.appAssignments = d.appAssignments.filter((a) => a.principalId !== id); mock.save(); },
  async addMember(groupId, userId) { const m = (M().members[groupId] ||= []); if (!m.includes(userId)) m.push(userId); mock.save(); },
  async removeMember(groupId, userId) { M().members[groupId] = (M().members[groupId] || []).filter((x) => x !== userId); mock.save(); },
  async listBtAppAssignments() { return M().appAssignments; },
  async assignToBtApp(principalId) { if (!M().appAssignments.find((a) => a.principalId === principalId)) M().appAssignments.push({ id: crypto.randomUUID(), principalId }); mock.save(); },
  async unassignFromBtApp(principalId) { M().appAssignments = M().appAssignments.filter((a) => a.principalId !== principalId); mock.save(); },
  async provisionOnDemand() { return { mock: true, note: 'Provision-on-demand simulated' }; },
};

const impl = cfg.mock ? fake : real;

// ---- Shared BeyondTrust-scope helpers (work in both live and mock). ----
// A user is "provisioned in BeyondTrust" when assigned to the enterprise app directly,
// or as a member of a group assigned to it (SCIM scope = "assigned users and groups").
impl.btProvisionedUserIds = async function btProvisionedUserIds() {
  const assignments = await this.listBtAppAssignments().catch(() => []);
  const ids = new Set();
  for (const a of assignments) {
    if (a.principalType === 'User') { ids.add(a.principalId); continue; }
    if (a.principalType === 'ServicePrincipal') continue;
    if (a.principalType === 'Group') { (await this.listGroupMembers(a.principalId).catch(() => [])).forEach((m) => ids.add(m.id)); continue; }
    // mock / unknown type: treat as a group if it resolves to one, otherwise as a direct user
    try { await this.getGroup(a.principalId); (await this.listGroupMembers(a.principalId).catch(() => [])).forEach((m) => ids.add(m.id)); }
    catch { ids.add(a.principalId); }
  }
  return ids;
};

// Groups assigned to the BeyondTrust enterprise app, regardless of naming prefix.
impl.listBtAssignedGroups = async function listBtAssignedGroups() {
  const assignments = await this.listBtAppAssignments().catch(() => []);
  const out = [];
  for (const a of assignments) {
    if (a.principalType === 'User' || a.principalType === 'ServicePrincipal') continue;
    if (a.principalType === 'Group') { out.push({ id: a.principalId, displayName: a.principalDisplayName }); continue; }
    try { const g = await this.getGroup(a.principalId); out.push({ id: g.id, displayName: g.displayName }); } catch { /* not a group */ }
  }
  return out.sort((x, y) => String(x.displayName).localeCompare(String(y.displayName)));
};

module.exports = impl;
module.exports.isMock = cfg.mock;
