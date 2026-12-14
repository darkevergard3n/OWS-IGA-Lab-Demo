// Session (credential/RDP/SSH) requests and the approval workflow.
//
// Every BeyondTrust call here is executed AS a real BeyondTrust user via RunAs:
//   create / check-in -> RunAs = the requester (the Entra user, provisioned into BeyondTrust by SCIM)
//   approve / deny    -> RunAs = the approver's own BeyondTrust identity (webapp account -> "BT RunAs")
// so BeyondTrust's own audit shows the real people, not a shared service account.
const router = require('express').Router();
const db = require('../db');
const config = require('../config');
const bt = require('../services/beyondtrust');
const graph = require('../services/graph');
const audit = require('../services/audit');
const { wrap, requireAuth, requireRole, flash, actor } = require('./_helpers');

const ops = requireRole('admin', 'operator');
const approvers = requireRole('admin', 'approver');
const SYS = 'BeyondTrust';

async function refreshBtStatus(r) {
  if (!r.btRequestId) return r;
  try {
    const list = await bt.listRequests(r.requester, { status: 'all', queue: 'req' });
    const hit = (list || []).find((x) => Number(x.RequestID) === Number(r.btRequestId));
    if (hit?.Status && hit.Status !== r.btStatus) {
      const map = { Pending: 'bt_pending', Approved: 'approved', Active: 'approved', Denied: 'denied', Expired: 'closed', Canceled: 'closed', Cancelled: 'closed' };
      return db.update('requests', r.id, { btStatus: hit.Status, status: map[hit.Status] || r.status });
    }
  } catch { /* keep last known */ }
  return r;
}

async function submitToBt(r, who) {
  const id = await bt.createRequest(r.requester, {
    SystemID: r.systemId, AccountID: r.accountId, DurationMinutes: r.durationMinutes, AccessType: r.accessType,
    Reason: `[IGA ${r.id.slice(0, 8)}] ${r.reason}`, TicketNumber: r.ticket || undefined, ConflictOption: 'reuse',
  });
  const btRequestId = typeof id === 'object' && id !== null ? id.RequestID || id.requestId : id;
  db.update('requests', r.id, { btRequestId, status: 'bt_pending', btStatus: 'Pending', submittedAt: db.now() });
  audit.log({ actor: who, category: 'SESSION_REQUEST', action: 'SUBMIT', target: `${r.requester} -> ${r.systemName}\\${r.accountName}`, targetId: String(btRequestId), system: SYS, detail: { runas: r.requester, durationMinutes: r.durationMinutes, accessType: r.accessType } });
  return btRequestId;
}

// ------------------------------------------------ request form + list
router.get('/requests', requireAuth, wrap(async (req, res) => {
  const rules = await bt.listTelcoSmartRules('ManagedAccount'); // requests target managed accounts
  const sg = req.query.sg || '';
  const entries = sg ? (await bt.smartRuleEntries(sg)).items : null;
  const users = await graph.listUsers().catch(() => []);
  const list = db.all('requests').slice().sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  for (const r of list.filter((x) => ['bt_pending', 'approved', 'submitted'].includes(x.status)).slice(0, 20)) await refreshBtStatus(r);
  res.render('requests', { title: 'Session requests', rules, sg, entries, users, list: db.all('requests').slice().reverse(), preAccount: req.query.account || '' });
}));

router.post('/requests', ops, wrap(async (req, res) => {
  const { sg, requester, account, durationMinutes, accessType, reason, ticket } = req.body;
  if (!requester || !account || !reason) { flash(req, 'error', 'Requester, account and reason are required'); return res.redirect(`/requests?sg=${sg || ''}`); }
  const rule = await bt.getSmartRule(sg); // scope guard: telco Managed Account smart group, account must be a member
  if (rule._type !== 'ManagedAccount') { flash(req, 'error', 'Pick a Managed Account smart group'); return res.redirect('/requests'); }
  const acc = (await bt.smartRuleEntries(sg)).items.find((a) => String(a.ManagedAccountID) === String(account));
  if (!acc) { flash(req, 'error', 'Account is not in the selected telco smart group'); return res.redirect(`/requests?sg=${sg}`); }
  const r = db.insert('requests', {
    smartGroupId: sg, requester, systemId: acc.ManagedSystemID, systemName: acc.SystemName, accountId: acc.ManagedAccountID, accountName: acc.AccountName,
    durationMinutes: Math.max(1, parseInt(durationMinutes || 60, 10)), accessType: accessType || 'View', reason, ticket: ticket || '',
    createdBy: actor(req), status: 'pending_iga', btRequestId: null, history: [],
  });
  audit.log({ actor: actor(req), category: 'SESSION_REQUEST', action: 'CREATE', target: `${requester} -> ${acc.SystemName}\\${acc.AccountName}`, targetId: r.id, system: 'IGA', detail: { durationMinutes: r.durationMinutes, accessType: r.accessType, reason, ticket, mode: config.approvalMode } });

  if (config.approvalMode === 'beyondtrust') {
    try { await submitToBt(r, actor(req)); flash(req, 'ok', 'Request submitted to BeyondTrust and waiting for approval there'); }
    catch (err) { db.update('requests', r.id, { status: 'failed', lastError: err.message }); audit.log({ actor: actor(req), category: 'SESSION_REQUEST', action: 'SUBMIT', target: requester, targetId: r.id, system: SYS, result: 'FAILED', detail: err.message }); flash(req, 'error', `BeyondTrust rejected the request: ${err.message}`); }
  } else {
    flash(req, 'ok', 'Request created and waiting for IGA approval');
  }
  res.redirect(`/requests?sg=${sg}`);
}));

router.post('/requests/:id/checkin', ops, wrap(async (req, res) => {
  const r = db.find('requests', (x) => x.id === req.params.id);
  if (!r?.btRequestId) { flash(req, 'error', 'Nothing to check in'); return res.redirect('/requests'); }
  try {
    await bt.checkin(r.requester, r.btRequestId, 'Checked in via IGA');
    db.update('requests', r.id, { status: 'closed', btStatus: 'CheckedIn', closedAt: db.now() });
    audit.log({ actor: actor(req), category: 'SESSION_REQUEST', action: 'CHECKIN', target: `${r.requester} -> ${r.systemName}\\${r.accountName}`, targetId: String(r.btRequestId), system: SYS, detail: { runas: r.requester } });
    flash(req, 'ok', 'Request checked in (credential rotates on check-in if the policy allows)');
  } catch (e) {
    audit.log({ actor: actor(req), category: 'SESSION_REQUEST', action: 'CHECKIN', target: r.requester, targetId: String(r.btRequestId), system: SYS, result: 'FAILED', detail: e.message });
    flash(req, 'error', `Check-in failed: ${e.message}`);
  }
  res.redirect('/requests');
}));

// ------------------------------------------------ approvals
router.get('/approvals', approvers, wrap(async (req, res) => {
  const me = req.session.user;
  const local = db.filter('requests', (r) => ['pending_iga', 'bt_pending'].includes(r.status));
  let native = []; let nativeError = '';
  if (me.btRunAs) {
    try {
      const tracked = new Set(db.all('requests').map((r) => String(r.btRequestId)));
      native = ((await bt.listRequests(me.btRunAs, { status: 'pending', queue: 'app' })) || []).filter((x) => !tracked.has(String(x.RequestID)));
    } catch (e) { nativeError = e.message; }
  }
  res.render('approvals', { title: 'Approvals', local, native, nativeError });
}));

function sodCheck(req, r) {
  const me = req.session.user;
  if (r.createdBy === me.username) return 'Segregation of duties: you created this request';
  if (me.btRunAs && me.btRunAs.toLowerCase() === r.requester.toLowerCase()) return 'Segregation of duties: you are the requester';
  return null;
}

router.post('/approvals/:id/approve', approvers, wrap(async (req, res) => {
  const me = req.session.user;
  const r = db.find('requests', (x) => x.id === req.params.id);
  if (!r) return res.redirect('/approvals');
  const sod = sodCheck(req, r);
  if (sod) { flash(req, 'error', sod); return res.redirect('/approvals'); }
  const comment = req.body.comment || `Approved by ${me.username} via IGA`;
  try {
    if (r.status === 'pending_iga') {
      audit.log({ actor: me.username, category: 'APPROVAL', action: 'APPROVE', target: `${r.requester} -> ${r.systemName}\\${r.accountName}`, targetId: r.id, system: 'IGA', detail: { comment, stage: 'IGA' } });
      db.update('requests', r.id, { igaApprover: me.username, igaApprovedAt: db.now(), igaComment: comment });
      await submitToBt(r, me.username);
    }
    const cur = db.find('requests', (x) => x.id === r.id);
    if (me.btRunAs) {
      try {
        await bt.approve(me.btRunAs, cur.btRequestId, comment);
        db.update('requests', r.id, { status: 'approved', btStatus: 'Approved', btApprover: me.btRunAs, decidedAt: db.now() });
        audit.log({ actor: me.username, category: 'APPROVAL', action: 'APPROVE', target: `${r.requester} -> ${r.systemName}\\${r.accountName}`, targetId: String(cur.btRequestId), system: SYS, detail: { runas: me.btRunAs, comment } });
      } catch (e) {
        // Common case: access policy auto-approves, so there is nothing left to approve in BeyondTrust
        db.update('requests', r.id, { lastError: `BeyondTrust approve: ${e.message}` });
        await refreshBtStatus(db.find('requests', (x) => x.id === r.id));
        audit.log({ actor: me.username, category: 'APPROVAL', action: 'APPROVE', target: r.requester, targetId: String(cur.btRequestId), system: SYS, result: 'FAILED', detail: e.message });
      }
    } else {
      db.update('requests', r.id, { lastError: 'No BeyondTrust RunAs set on your webapp account - BeyondTrust approval left to its access policy' });
    }
    flash(req, 'ok', 'Request approved');
  } catch (e) {
    db.update('requests', r.id, { status: 'failed', lastError: e.message });
    audit.log({ actor: me.username, category: 'SESSION_REQUEST', action: 'SUBMIT', target: r.requester, targetId: r.id, system: SYS, result: 'FAILED', detail: e.message });
    flash(req, 'error', `Approved in IGA but BeyondTrust rejected the request: ${e.message}`);
  }
  res.redirect('/approvals');
}));

router.post('/approvals/:id/deny', approvers, wrap(async (req, res) => {
  const me = req.session.user;
  const r = db.find('requests', (x) => x.id === req.params.id);
  if (!r) return res.redirect('/approvals');
  const sod = sodCheck(req, r);
  if (sod) { flash(req, 'error', sod); return res.redirect('/approvals'); }
  const comment = req.body.comment || `Denied by ${me.username}`;
  if (r.status === 'bt_pending' && r.btRequestId) {
    if (!me.btRunAs) { flash(req, 'error', 'Set your BeyondTrust RunAs identity (Settings) to deny in BeyondTrust'); return res.redirect('/approvals'); }
    await bt.deny(me.btRunAs, r.btRequestId, comment);
  }
  db.update('requests', r.id, { status: 'denied', decidedAt: db.now(), igaApprover: me.username, igaComment: comment });
  audit.log({ actor: me.username, category: 'APPROVAL', action: 'DENY', target: `${r.requester} -> ${r.systemName}\\${r.accountName}`, targetId: r.btRequestId ? String(r.btRequestId) : r.id, system: r.btRequestId ? SYS : 'IGA', detail: { comment, runas: me.btRunAs } });
  flash(req, 'ok', 'Request denied');
  res.redirect('/approvals');
}));

// Requests raised directly in BeyondTrust (not through this webapp) that sit in my approver queue
router.post('/approvals/native/:rid/:op', approvers, wrap(async (req, res) => {
  const me = req.session.user;
  if (!me.btRunAs) { flash(req, 'error', 'No BeyondTrust RunAs identity on your account'); return res.redirect('/approvals'); }
  const op = req.params.op === 'approve' ? 'approve' : 'deny';
  await bt[op](me.btRunAs, req.params.rid, req.body.comment || `${op} via IGA`);
  audit.log({ actor: me.username, category: 'APPROVAL', action: op.toUpperCase(), target: `BeyondTrust request ${req.params.rid}`, targetId: req.params.rid, system: SYS, detail: { runas: me.btRunAs, native: true } });
  flash(req, 'ok', `BeyondTrust request ${req.params.rid} ${op === 'approve' ? 'approved' : 'denied'}`);
  res.redirect('/approvals');
}));

module.exports = router;
