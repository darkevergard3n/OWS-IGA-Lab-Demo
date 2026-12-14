// Assets / Managed Systems / Managed Accounts.
//
// BeyondTrust has three INDEPENDENT smart rule types. Each smart group is opened on its own and shows only
// its own object type, read through its own endpoint:
//   Asset smart group           -> GET SmartRules/{id}/Assets
//   Managed System smart group  -> GET SmartRules/{id}/ManagedSystems
//   Managed Account smart group -> GET SmartRules/{id}/ManagedAccounts
// Nothing is derived from parent/child objects. Every write is checked against the smart group the user
// opened (scope guard), and a parent object for a create is picked from telco smart groups of the parent type.
const router = require('express').Router();
const bt = require('../services/beyondtrust');
const audit = require('../services/audit');
const config = require('../config');
const { wrap, requireRole, requireAuth, flash, actor } = require('./_helpers');

const ops = requireRole('admin', 'operator');
const SYS = 'BeyondTrust';
const on = (v) => v === 'on' || v === 'true';
const int = (v, d = null) => (v === undefined || v === '' ? d : parseInt(v, 10));
const ID = { Asset: 'AssetID', ManagedSystem: 'ManagedSystemID', ManagedAccount: 'ManagedAccountID' };

async function lookups() {
  const [workgroups, platforms, functionalAccounts, passwordRules] = await Promise.all([
    bt.workgroups().catch(() => []), bt.platforms().catch(() => []), bt.functionalAccounts().catch(() => []), bt.passwordRules().catch(() => []),
  ]);
  return { workgroups, platforms, functionalAccounts, passwordRules };
}

// The smart group must be of the expected type, and the object must be a member of it
async function inScope(ruleId, type, objId) {
  const rule = await bt.getSmartRule(ruleId);
  if (rule._type !== type) { const e = new Error(`"${rule.Title}" has type ${bt.TYPE_LABEL[rule._type] || rule._type}; this action needs a ${bt.TYPE_LABEL[type]} smart group`); e.status = 400; throw e; }
  const { items } = await bt.smartRuleEntries(ruleId);
  const hit = items.find((x) => Number(x[ID[type]]) === Number(objId));
  if (!hit) { const e = new Error(`This ${bt.TYPE_LABEL[type].toLowerCase()} is not a member of the smart group "${rule.Title}"`); e.status = 403; throw e; }
  return { rule, hit };
}

// Parent candidates for creates: union of all telco smart groups of the parent type
async function unionOf(type) {
  const out = new Map();
  for (const r of await bt.listTelcoSmartRules(type)) {
    for (const x of (await bt.smartRuleEntries(r.SmartRuleID)).items) out.set(x[ID[type]], x);
  }
  return [...out.values()];
}

// After a create: reprocess the smart group and report whether the new object is now a member
async function landed(rule, type, objId) {
  await bt.processSmartRule(rule.SmartRuleID).catch(() => {});
  const { items } = await bt.smartRuleEntries(rule.SmartRuleID);
  return items.some((x) => Number(x[ID[type]]) === Number(objId));
}
const notLandedMsg = (rule) => ` WARNING: it does not match the rule of "${rule.Title}" (${rule.Description || 'see criteria in BeyondInsight'}), so it is created in BeyondTrust but NOT visible in this smart group. Smart group membership comes only from the rule criteria.`;

function systemBody(b) {
  const auto = on(b.AutoManagementFlag);
  return {
    PlatformID: int(b.PlatformID), Port: int(b.Port), Timeout: int(b.Timeout, 30),
    Description: b.Description || null, ContactEmail: b.ContactEmail || null,
    PasswordRuleID: int(b.PasswordRuleID, 0),
    ReleaseDuration: int(b.ReleaseDuration, 120), MaxReleaseDuration: int(b.MaxReleaseDuration, 525600), ISAReleaseDuration: int(b.ISAReleaseDuration, 120),
    AutoManagementFlag: auto, FunctionalAccountID: int(b.FunctionalAccountID), ElevationCommand: b.ElevationCommand || null,
    CheckPasswordFlag: on(b.CheckPasswordFlag), ChangePasswordAfterAnyReleaseFlag: on(b.ChangePasswordAfterAnyReleaseFlag), ResetPasswordOnMismatchFlag: on(b.ResetPasswordOnMismatchFlag),
    ChangeFrequencyType: auto ? (b.ChangeFrequencyType || 'xdays') : null, ChangeFrequencyDays: int(b.ChangeFrequencyDays, 30), ChangeTime: b.ChangeTime || '23:30',
  };
}

// ------------------------------------------------ smart group list + one smart group (readable by every role)
router.get('/pam', requireAuth, wrap(async (req, res) => {
  const rules = await bt.listTelcoSmartRules();
  res.render('pam_smartgroups', { title: 'Smart groups', rules, TYPE_LABEL: bt.TYPE_LABEL });
}));

router.get('/pam/sg/:id', requireAuth, wrap(async (req, res) => {
  const rule = await bt.getSmartRule(req.params.id);
  const [{ type, items }, lk] = await Promise.all([bt.smartRuleEntries(rule.SmartRuleID), lookups()]);
  res.render('pam_entries', { title: rule.Title, rule, type, items, lk, TYPE_LABEL: bt.TYPE_LABEL });
}));

// ------------------------------------------------ ASSET smart groups
router.get('/pam/sg/:id/assets/new', ops, wrap(async (req, res) => {
  const rule = await bt.getSmartRule(req.params.id);
  if (rule._type !== 'Asset') throw Object.assign(new Error('Assets are created from an Asset smart group'), { status: 400 });
  res.render('pam_asset_form', { title: 'New asset', rule, lk: await lookups(), asset: { AssetName: config.bt.telcoAssetPrefix }, edit: false });
}));

router.post('/pam/sg/:id/assets', ops, wrap(async (req, res) => {
  const rule = await bt.getSmartRule(req.params.id);
  if (rule._type !== 'Asset') throw Object.assign(new Error('Assets are created from an Asset smart group'), { status: 400 });
  const b = req.body;
  if (!b.AssetName || !b.IPAddress) { flash(req, 'error', 'Asset name and IP address are required'); return res.redirect(`/pam/sg/${rule.SmartRuleID}/assets/new`); }
  const asset = await bt.createAsset(b.WorkgroupID || 1, {
    IPAddress: b.IPAddress, AssetName: b.AssetName, DnsName: b.DnsName || null, DomainName: b.DomainName || null,
    MacAddress: b.MacAddress || null, AssetType: b.AssetType || 'Server', Description: b.Description || null, OperatingSystem: b.OperatingSystem || null,
  });
  audit.log({ actor: actor(req), category: 'ASSET', action: 'CREATE', target: asset.AssetName, targetId: asset.AssetID, system: SYS, detail: { smartGroup: rule.Title, ip: b.IPAddress } });
  if (config.bt.telcoAttributeId) await bt.setAssetAttribute(asset.AssetID, config.bt.telcoAttributeId).catch(() => {});
  let msg = `Asset ${asset.AssetName} created (ID ${asset.AssetID}).`;
  if (on(b.createSystem)) {
    try {
      const ms = await bt.createManagedSystem(asset.AssetID, systemBody(b));
      audit.log({ actor: actor(req), category: 'MANAGED_SYSTEM', action: 'CREATE', target: ms.SystemName || asset.AssetName, targetId: ms.ManagedSystemID, system: SYS, detail: { platformId: b.PlatformID, functionalAccountId: b.FunctionalAccountID } });
      msg += ` Managed system created (ID ${ms.ManagedSystemID}). It appears in whichever Managed System smart groups match it, not in this asset smart group.`;
    } catch (e) {
      audit.log({ actor: actor(req), category: 'MANAGED_SYSTEM', action: 'CREATE', target: asset.AssetName, system: SYS, result: 'FAILED', detail: e.message });
      msg += ` Managed system FAILED: ${e.message}`;
    }
  }
  const ok = await landed(rule, 'Asset', asset.AssetID);
  flash(req, ok ? 'ok' : 'error', ok ? msg : msg + notLandedMsg(rule));
  res.redirect(`/pam/sg/${rule.SmartRuleID}`);
}));

router.get('/pam/sg/:id/assets/:aid/edit', ops, wrap(async (req, res) => {
  const { rule } = await inScope(req.params.id, 'Asset', req.params.aid);
  res.render('pam_asset_form', { title: 'Edit asset', rule, lk: await lookups(), asset: await bt.getAsset(req.params.aid), edit: true });
}));

router.post('/pam/sg/:id/assets/:aid', ops, wrap(async (req, res) => {
  const { rule } = await inScope(req.params.id, 'Asset', req.params.aid);
  const cur = await bt.getAsset(req.params.aid);
  const b = req.body;
  const body = {
    WorkgroupID: cur.WorkgroupID, AssetName: b.AssetName || cur.AssetName, DnsName: b.DnsName || null, DomainName: b.DomainName || null,
    IPAddress: b.IPAddress || cur.IPAddress, MacAddress: b.MacAddress || null, AssetType: b.AssetType || cur.AssetType,
    OperatingSystem: b.OperatingSystem || null, Description: b.Description || null,
  };
  await bt.updateAsset(cur.AssetID, body);
  audit.log({ actor: actor(req), category: 'ASSET', action: 'UPDATE', target: body.AssetName, targetId: cur.AssetID, system: SYS, detail: body });
  const ok = await landed(rule, 'Asset', cur.AssetID);
  flash(req, ok ? 'ok' : 'error', ok ? 'Asset updated' : `Asset updated.${notLandedMsg(rule)}`);
  res.redirect(`/pam/sg/${rule.SmartRuleID}`);
}));

router.post('/pam/sg/:id/assets/:aid/delete', ops, wrap(async (req, res) => {
  const { hit } = await inScope(req.params.id, 'Asset', req.params.aid);
  await bt.deleteAsset(hit.AssetID);
  audit.log({ actor: actor(req), category: 'ASSET', action: 'DELETE', target: hit.AssetName, targetId: hit.AssetID, system: SYS });
  flash(req, 'ok', `Asset ${hit.AssetName} deleted`);
  res.redirect(`/pam/sg/${req.params.id}`);
}));

// ------------------------------------------------ MANAGED SYSTEM smart groups
router.get('/pam/sg/:id/systems/new', ops, wrap(async (req, res) => {
  const rule = await bt.getSmartRule(req.params.id);
  if (rule._type !== 'ManagedSystem') throw Object.assign(new Error('Managed systems are created from a Managed System smart group'), { status: 400 });
  res.render('pam_system_form', { title: 'New managed system', rule, lk: await lookups(), assets: await unionOf('Asset') });
}));

router.post('/pam/sg/:id/systems', ops, wrap(async (req, res) => {
  const rule = await bt.getSmartRule(req.params.id);
  if (rule._type !== 'ManagedSystem') throw Object.assign(new Error('Managed systems are created from a Managed System smart group'), { status: 400 });
  const asset = (await unionOf('Asset')).find((a) => Number(a.AssetID) === Number(req.body.AssetID));
  if (!asset) throw Object.assign(new Error('The asset must be a member of a telco Asset smart group'), { status: 403 });
  const ms = await bt.createManagedSystem(asset.AssetID, systemBody(req.body));
  audit.log({ actor: actor(req), category: 'MANAGED_SYSTEM', action: 'CREATE', target: ms.SystemName || asset.AssetName, targetId: ms.ManagedSystemID, system: SYS, detail: { smartGroup: rule.Title, ...systemBody(req.body) } });
  const ok = await landed(rule, 'ManagedSystem', ms.ManagedSystemID);
  const msg = `Managed system created for ${asset.AssetName} (ID ${ms.ManagedSystemID}).`;
  flash(req, ok ? 'ok' : 'error', ok ? msg : msg + notLandedMsg(rule));
  res.redirect(`/pam/sg/${rule.SmartRuleID}`);
}));

router.post('/pam/sg/:id/systems/:sid/delete', ops, wrap(async (req, res) => {
  const { hit } = await inScope(req.params.id, 'ManagedSystem', req.params.sid);
  await bt.deleteManagedSystem(hit.ManagedSystemID);
  audit.log({ actor: actor(req), category: 'MANAGED_SYSTEM', action: 'DELETE', target: hit.SystemName, targetId: hit.ManagedSystemID, system: SYS });
  flash(req, 'ok', `Managed system ${hit.SystemName} deleted (its managed accounts are removed with it)`);
  res.redirect(`/pam/sg/${req.params.id}`);
}));

// ------------------------------------------------ MANAGED ACCOUNT smart groups
router.get('/pam/sg/:id/accounts/new', ops, wrap(async (req, res) => {
  const rule = await bt.getSmartRule(req.params.id);
  if (rule._type !== 'ManagedAccount') throw Object.assign(new Error('Managed accounts are created from a Managed Account smart group'), { status: 400 });
  res.render('pam_account_form', { title: 'New managed account', rule, lk: await lookups(), systems: await unionOf('ManagedSystem') });
}));

router.post('/pam/sg/:id/accounts', ops, wrap(async (req, res) => {
  const rule = await bt.getSmartRule(req.params.id);
  if (rule._type !== 'ManagedAccount') throw Object.assign(new Error('Managed accounts are created from a Managed Account smart group'), { status: 400 });
  const sys = (await unionOf('ManagedSystem')).find((s) => Number(s.ManagedSystemID) === Number(req.body.ManagedSystemID));
  if (!sys) throw Object.assign(new Error('The managed system must be a member of a telco Managed System smart group'), { status: 403 });
  const b = req.body;
  const auto = on(b.AutoManagementFlag);
  const body = {
    AccountName: b.AccountName, Password: b.Password || undefined, DomainName: b.DomainName || null, Description: b.Description || null,
    PasswordRuleID: int(b.PasswordRuleID, 0), ApiEnabled: true, // required for API requests/rotation from this webapp
    ReleaseDuration: int(b.ReleaseDuration, 120), MaxReleaseDuration: int(b.MaxReleaseDuration, 525600), ISAReleaseDuration: int(b.ISAReleaseDuration, 120),
    MaxConcurrentRequests: int(b.MaxConcurrentRequests, 1),
    AutoManagementFlag: auto, CheckPasswordFlag: on(b.CheckPasswordFlag), ResetPasswordOnMismatchFlag: on(b.ResetPasswordOnMismatchFlag),
    ChangePasswordAfterAnyReleaseFlag: on(b.ChangePasswordAfterAnyReleaseFlag),
    ChangeFrequencyType: auto ? (b.ChangeFrequencyType || 'xdays') : 'first', ChangeFrequencyDays: int(b.ChangeFrequencyDays, 30), ChangeTime: b.ChangeTime || '23:30',
  };
  if (!body.AccountName) { flash(req, 'error', 'Account name is required'); return res.redirect(`/pam/sg/${rule.SmartRuleID}/accounts/new`); }
  const acc = await bt.createManagedAccount(sys.ManagedSystemID, body);
  const { Password, ...safe } = body; // never log the password
  audit.log({ actor: actor(req), category: 'MANAGED_ACCOUNT', action: 'CREATE', target: `${sys.SystemName}\\${body.AccountName}`, targetId: acc?.ManagedAccountID, system: SYS, detail: { smartGroup: rule.Title, ...safe } });
  const ok = acc?.ManagedAccountID ? await landed(rule, 'ManagedAccount', acc.ManagedAccountID) : true;
  const msg = `Managed account ${body.AccountName} created on ${sys.SystemName}.`;
  flash(req, ok ? 'ok' : 'error', ok ? msg : msg + notLandedMsg(rule));
  res.redirect(`/pam/sg/${rule.SmartRuleID}`);
}));

router.post('/pam/sg/:id/accounts/:acc/delete', ops, wrap(async (req, res) => {
  const { hit } = await inScope(req.params.id, 'ManagedAccount', req.params.acc);
  await bt.deleteManagedAccount(hit.ManagedAccountID);
  audit.log({ actor: actor(req), category: 'MANAGED_ACCOUNT', action: 'DELETE', target: `${hit.SystemName}\\${hit.AccountName}`, targetId: hit.ManagedAccountID, system: SYS });
  flash(req, 'ok', `Managed account ${hit.AccountName} deleted`);
  res.redirect(`/pam/sg/${req.params.id}`);
}));

router.post('/pam/sg/:id/accounts/:acc/rotate', ops, wrap(async (req, res) => {
  const { hit } = await inScope(req.params.id, 'ManagedAccount', req.params.acc);
  try {
    await bt.rotate(hit.ManagedAccountID);
    audit.log({ actor: actor(req), category: 'ROTATION', action: 'ROTATE', target: `${hit.SystemName}\\${hit.AccountName}`, targetId: hit.ManagedAccountID, system: SYS });
    flash(req, 'ok', `Password change triggered for ${hit.SystemName}\\${hit.AccountName}`);
  } catch (e) {
    audit.log({ actor: actor(req), category: 'ROTATION', action: 'ROTATE', target: `${hit.SystemName}\\${hit.AccountName}`, targetId: hit.ManagedAccountID, system: SYS, result: 'FAILED', detail: e.message });
    flash(req, 'error', `Rotation failed: ${e.message}`);
  }
  res.redirect(`/pam/sg/${req.params.id}`);
}));

module.exports = router;
