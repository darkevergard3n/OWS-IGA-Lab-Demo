// BeyondTrust Password Safe Public API v3 client (Pathfinder cloud or on-prem).
//
// Auth modes
//  - oauth : API Access Policy registration + application user (client_id/secret).
//            Impersonation = "RunAs" header. Only users in the SAME GROUP as the application user can be impersonated.
//  - pskey : API Key Policy registration. Authorization: PS-Auth key=..; runas=..; pwd=[..];
//            Impersonation = runas in the header. "User override" must be allowed on the registration.
//
// Each identity (service account or impersonated user) gets its own SignAppIn session (cookie jar).
const config = require('../config');
const graph = require('./graph');
const mock = require('./mockStore');

const cfg = config.bt;
const isTelco = (title) => String(title || '').toLowerCase().includes(cfg.smartGroupFilter);
const RULE_TYPES = ['Asset', 'ManagedSystem', 'ManagedAccount'];
const TYPE_LABEL = { Asset: 'Asset', ManagedSystem: 'Managed System', ManagedAccount: 'Managed Account' };
function normType(v) {
  const s = String(v || '').toLowerCase().replace(/\s/g, '');
  if (s.includes('account')) return 'ManagedAccount';
  if (s.includes('system')) return 'ManagedSystem';
  if (s.includes('asset')) return 'Asset';
  return 'Unknown';
}
let ruleCache = null;

// ================================================================ real client
let oauth = { token: null, exp: 0 };
const sessions = new Map(); // key: runas ('' = service identity) -> cookie string

async function oauthToken() {
  if (oauth.token && Date.now() < oauth.exp - 60_000) return oauth.token;
  const res = await fetch(`${cfg.baseUrl}/Auth/connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: cfg.clientId, client_secret: cfg.clientSecret }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`BeyondTrust OAuth token failed (${res.status}): ${JSON.stringify(j)}`);
  oauth = { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return oauth.token;
}

async function authHeaders(runas) {
  if (cfg.authMode === 'oauth') {
    const h = { Authorization: `Bearer ${await oauthToken()}` };
    if (runas) h.RunAs = runas;
    return h;
  }
  const who = runas || cfg.serviceRunAs;
  const pwd = !runas && cfg.serviceRunAsPwd ? ` pwd=[${cfg.serviceRunAsPwd}];` : '';
  return { Authorization: `PS-Auth key=${cfg.apiKey}; runas=${who};${pwd}` };
}

function cookieFrom(res) {
  const set = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  return set.map((c) => c.split(';')[0]).join('; ');
}

async function signIn(runas) {
  const res = await fetch(`${cfg.baseUrl}/Auth/SignAppin`, { method: 'POST', headers: { ...(await authHeaders(runas)), 'Content-Type': 'application/json' } });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`BeyondTrust SignAppIn failed for "${runas || 'service'}" (${res.status}): ${t}`);
  }
  sessions.set(runas || '', cookieFrom(res));
}

async function call(method, path, body, { runas = '', retry = true } = {}) {
  if (!sessions.has(runas)) await signIn(runas);
  const res = await fetch(cfg.baseUrl + path, {
    method,
    headers: { ...(await authHeaders(runas)), Cookie: sessions.get(runas), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401 && retry) { sessions.delete(runas); return call(method, path, body, { runas, retry: false }); }
  const text = await res.text();
  let j = null;
  try { j = text ? JSON.parse(text) : null; } catch { j = text; }
  if (!res.ok) {
    const err = new Error(`BeyondTrust ${method} ${path} -> ${res.status}: ${typeof j === 'string' ? j : JSON.stringify(j)}`);
    err.status = res.status;
    throw err;
  }
  return j;
}
const soft = (p) => p.catch(() => []);

const real = {
  async signOutAll() {
    for (const runas of sessions.keys()) {
      await fetch(`${cfg.baseUrl}/Auth/Signout`, { method: 'POST', headers: { ...(await authHeaders(runas)), Cookie: sessions.get(runas) } }).catch(() => {});
    }
    sessions.clear();
  },

  // ---------- Smart groups (smart rules)
  // Asset, Managed System and Managed Account smart rules are INDEPENDENT: each one is read only through
  // its own endpoint. Nothing is derived from parent objects, so the scope is exactly what the rule holds.
  async listTelcoSmartRules(type) {
    if (ruleCache && Date.now() - ruleCache.at < 60_000) return ruleCache.list.filter((r) => !type || r._type === type);
    const list = [];
    for (const t of RULE_TYPES) {
      const rows = await call('GET', `/SmartRules?type=${t}`).catch(() => null);
      (rows || []).filter((r) => isTelco(r.Title)).forEach((r) => list.push({ ...r, _type: t }));
    }
    if (!list.length) { // older API without ?type: fall back to RuleType on the model
      ((await call('GET', '/SmartRules')) || []).filter((r) => isTelco(r.Title)).forEach((r) => list.push({ ...r, _type: normType(r.RuleType || r.Category) }));
    }
    const seen = new Set();
    ruleCache = { at: Date.now(), list: list.filter((r) => !seen.has(r.SmartRuleID) && seen.add(r.SmartRuleID)) };
    return ruleCache.list.filter((r) => !type || r._type === type);
  },
  async getSmartRule(id) {
    const r = (await this.listTelcoSmartRules()).find((x) => x.SmartRuleID === Number(id));
    if (!r) { const e = new Error('Smart group not found or outside the allowed (telco) scope'); e.status = 403; throw e; }
    return r;
  },
  async smartRuleEntries(id) {
    const rule = await this.getSmartRule(id);
    if (rule._type === 'Asset') return { type: 'Asset', items: (await call('GET', `/SmartRules/${id}/Assets`)) || [] };
    if (rule._type === 'ManagedSystem') return { type: 'ManagedSystem', items: (await call('GET', `/SmartRules/${id}/ManagedSystems`)) || [] };
    if (rule._type === 'ManagedAccount') {
      const items = (await call('GET', `/SmartRules/${id}/ManagedAccounts`)) || [];
      const names = new Map(); // ManagedAccountModel has no system name: resolve it for display only
      for (const sid of [...new Set(items.map((a) => a.ManagedSystemID))].slice(0, 200)) {
        const s = await call('GET', `/ManagedSystems/${sid}`).catch(() => null);
        names.set(sid, s?.SystemName || `System #${sid}`);
      }
      return { type: 'ManagedAccount', items: items.map((a) => ({ ...a, SystemName: names.get(a.ManagedSystemID) })) };
    }
    return { type: rule._type || 'Unknown', items: [] };
  },
  clearRuleCache() { ruleCache = null; },
  processSmartRule: (id) => call('POST', `/SmartRules/${id}/Process`),

  // ---------- Lookups needed to build a managed system
  workgroups: () => call('GET', '/Workgroups'),
  platforms: () => call('GET', '/Platforms'),
  functionalAccounts: () => call('GET', '/FunctionalAccounts'),
  passwordRules: () => call('GET', '/PasswordRules'),

  // ---------- Assets / managed systems / managed accounts
  createAsset: (workgroupId, body) => call('POST', `/Workgroups/${workgroupId}/Assets`, body),
  getAsset: (id) => call('GET', `/Assets/${id}`),
  updateAsset: (id, body) => call('PUT', `/Assets/${id}`, body),
  deleteAsset: (id) => call('DELETE', `/Assets/${id}`),
  setAssetAttribute: (assetId, attributeId) => call('POST', `/Assets/${assetId}/Attributes/${attributeId}`),
  createManagedSystem: (assetId, body) => call('POST', `/Assets/${assetId}/ManagedSystems`, body),
  deleteManagedSystem: (id) => call('DELETE', `/ManagedSystems/${id}`),
  createManagedAccount: (systemId, body) => call('POST', `/ManagedSystems/${systemId}/ManagedAccounts`, body),
  deleteManagedAccount: (id) => call('DELETE', `/ManagedAccounts/${id}`),
  rotate: (accountId) => call('POST', `/ManagedAccounts/${accountId}/Credentials/Change`, { Queue: false }),

  // ---------- Access requests (always executed AS the end user / approver through RunAs)
  createRequest: (runas, body) => call('POST', '/Requests', body, { runas }),
  listRequests: (runas, { status = 'all', queue = 'req' } = {}) => call('GET', `/Requests?status=${status}&queue=${queue}`, undefined, { runas }),
  approve: (runas, id, reason) => call('PUT', `/Requests/${id}/Approve`, { Reason: reason || 'Approved via IGA' }, { runas }),
  deny: (runas, id, reason) => call('PUT', `/Requests/${id}/Deny`, { Reason: reason || 'Denied via IGA' }, { runas }),
  checkin: (runas, id, reason) => call('PUT', `/Requests/${id}/Checkin`, { Reason: reason || 'Checked in via IGA' }, { runas }),
};

// ================================================================ mock client
const B = () => mock.bt();
const next = () => ++B().seq;
const err = (status, msg) => Object.assign(new Error(msg), { status });
const inRule = (rule, assetName) => assetName.startsWith(rule._prefix || '');

async function mockProvisioned(upn) {
  // Simulates SCIM: a user exists in BeyondTrust only if they are in a group assigned to the BT enterprise app
  const users = await graph.listUsers();
  const u = users.find((x) => x.userPrincipalName.toLowerCase() === String(upn).toLowerCase());
  if (!u) return false;
  const assigned = (await graph.listBtAppAssignments()).map((a) => a.principalId);
  const groups = await graph.getUserGroups(u.id);
  return groups.some((gr) => assigned.includes(gr.id));
}

const fake = {
  async signOutAll() {},
  async listTelcoSmartRules(type) { return B().smartRules.filter((r) => isTelco(r.Title) && (!type || r._type === type)); },
  async getSmartRule(id) {
    const r = B().smartRules.find((x) => x.SmartRuleID === Number(id));
    if (!r || !isTelco(r.Title)) throw err(403, 'Smart group not found or outside the allowed (telco) scope');
    return r;
  },
  // Each rule type evaluates its own criteria against its own object type, like BeyondTrust does
  async smartRuleEntries(id) {
    const rule = await fake.getSmartRule(id);
    const d = B();
    if (rule._type === 'Asset') return { type: 'Asset', items: d.assets.filter((a) => inRule(rule, a.AssetName)) };
    if (rule._type === 'ManagedSystem') return { type: 'ManagedSystem', items: d.managedSystems.filter((s) => inRule(rule, s.SystemName)) };
    const items = d.managedAccounts
      .map((a) => ({ ...a, SystemName: (d.managedSystems.find((s) => s.ManagedSystemID === a.ManagedSystemID) || {}).SystemName || '' }))
      .filter((a) => inRule(rule, a.SystemName) && (!rule._accounts || rule._accounts.includes(a.AccountName)));
    return { type: 'ManagedAccount', items };
  },
  clearRuleCache() {},
  async processSmartRule() { return null; },
  async workgroups() { return B().workgroups; },
  async platforms() { return B().platforms; },
  async functionalAccounts() { return B().functionalAccounts; },
  async passwordRules() { return B().passwordRules; },
  async createAsset(workgroupId, body) {
    if (B().assets.some((a) => a.AssetName.toLowerCase() === body.AssetName.toLowerCase())) throw err(409, 'Asset name already exists');
    const a = { AssetID: next(), WorkgroupID: Number(workgroupId), AssetType: 'Server', CreateDate: new Date().toISOString(), LastUpdateDate: new Date().toISOString(), ...body };
    B().assets.push(a); mock.save(); return a;
  },
  async getAsset(id) { const a = B().assets.find((x) => x.AssetID === Number(id)); if (!a) throw err(404, 'Asset not found'); return a; },
  async updateAsset(id, body) { const a = await fake.getAsset(id); Object.assign(a, body, { LastUpdateDate: new Date().toISOString() }); mock.save(); return a; },
  async deleteAsset(id) {
    const d = B(); const sys = d.managedSystems.filter((s) => s.AssetID === Number(id)).map((s) => s.ManagedSystemID);
    d.managedAccounts = d.managedAccounts.filter((a) => !sys.includes(a.ManagedSystemID));
    d.managedSystems = d.managedSystems.filter((s) => s.AssetID !== Number(id));
    d.assets = d.assets.filter((a) => a.AssetID !== Number(id)); mock.save();
  },
  async setAssetAttribute() {},
  async createManagedSystem(assetId, body) {
    const a = await fake.getAsset(assetId);
    if (B().managedSystems.some((s) => s.AssetID === a.AssetID)) throw err(409, 'Asset is already a managed system');
    if (body.AutoManagementFlag && !body.FunctionalAccountID) throw err(400, 'FunctionalAccountID is required when AutoManagementFlag is true');
    const s = { ManagedSystemID: next(), AssetID: a.AssetID, SystemName: a.AssetName, ...body }; B().managedSystems.push(s); mock.save(); return s;
  },
  async deleteManagedSystem(id) { const d = B(); d.managedAccounts = d.managedAccounts.filter((a) => a.ManagedSystemID !== Number(id)); d.managedSystems = d.managedSystems.filter((s) => s.ManagedSystemID !== Number(id)); mock.save(); },
  async createManagedAccount(systemId, body) {
    if (!B().managedSystems.find((s) => s.ManagedSystemID === Number(systemId))) throw err(404, 'Managed system not found');
    const { Password, ...rest } = body; // never stored in mock
    const a = { ManagedAccountID: next(), ManagedSystemID: Number(systemId), LastChangeDate: null, ChangeState: 0, ...rest }; B().managedAccounts.push(a); mock.save(); return a;
  },
  async deleteManagedAccount(id) { B().managedAccounts = B().managedAccounts.filter((a) => a.ManagedAccountID !== Number(id)); mock.save(); },
  async rotate(accountId) { const a = B().managedAccounts.find((x) => x.ManagedAccountID === Number(accountId)); if (!a) throw err(404, 'Managed account not found'); a.LastChangeDate = new Date().toISOString(); mock.save(); return null; },

  async createRequest(runas, body) {
    if (!(await mockProvisioned(runas))) throw err(403, `User "${runas}" is not provisioned in BeyondTrust (not in a group assigned to the BeyondTrust enterprise app) - 4031`);
    const acc = B().managedAccounts.find((a) => a.ManagedAccountID === Number(body.AccountID));
    const sys = B().managedSystems.find((s) => s.ManagedSystemID === Number(body.SystemID));
    if (!acc || !sys) throw err(404, 'Account or system not found');
    if (!acc.ApiEnabled) throw err(403, 'Managed account is not enabled for API access - 4031');
    const clash = B().requests.find((r) => r.AccountID === acc.ManagedAccountID && ['Pending', 'Approved', 'Active'].includes(r.Status));
    if (clash && body.ConflictOption === 'reuse' && clash.RequestorName === runas) return clash.RequestID;
    if (clash) throw err(409, `Conflicting request ${clash.RequestID} already exists for this account`);
    const r = { RequestID: next(), RequestorName: runas, SystemID: sys.ManagedSystemID, SystemName: sys.SystemName, AccountID: acc.ManagedAccountID, AccountName: acc.AccountName, DurationMinutes: Number(body.DurationMinutes), AccessType: body.AccessType, Reason: body.Reason, TicketNumber: body.TicketNumber, Status: 'Pending', RequestReleaseDate: new Date().toISOString() };
    B().requests.push(r); mock.save(); return r.RequestID;
  },
  async listRequests(runas, { status = 'all', queue = 'req' } = {}) {
    let list = B().requests.filter((r) => (queue === 'app' ? r.RequestorName !== runas : r.RequestorName === runas));
    if (status === 'pending') list = list.filter((r) => r.Status === 'Pending');
    if (status === 'active') list = list.filter((r) => ['Approved', 'Active'].includes(r.Status));
    return list;
  },
  async approve(runas, id, reason) {
    const r = B().requests.find((x) => x.RequestID === Number(id));
    if (!r) throw err(404, 'Request not found');
    if (r.RequestorName === runas) throw err(403, 'Requestor cannot approve own request');
    if (!(await mockProvisioned(runas))) throw err(403, `Approver "${runas}" is not provisioned in BeyondTrust`);
    Object.assign(r, { Status: 'Approved', ApproverName: runas, ApproveReason: reason, ApprovedDate: new Date().toISOString(), ExpiresDate: new Date(Date.now() + r.DurationMinutes * 60000).toISOString() });
    mock.save();
  },
  async deny(runas, id, reason) { const r = B().requests.find((x) => x.RequestID === Number(id)); if (!r) throw err(404, 'Request not found'); Object.assign(r, { Status: 'Denied', ApproverName: runas, DenyReason: reason }); mock.save(); },
  async checkin(runas, id) { const r = B().requests.find((x) => x.RequestID === Number(id)); if (!r) throw err(404, 'Request not found'); r.Status = 'Expired'; mock.save(); },
};

module.exports = cfg.mock ? fake : real;
module.exports.isMock = cfg.mock;
module.exports.isTelco = isTelco;
module.exports.TYPE_LABEL = TYPE_LABEL;
