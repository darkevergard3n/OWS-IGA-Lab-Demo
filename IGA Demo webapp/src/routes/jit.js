const router = require('express').Router();
const db = require('../db');
const graph = require('../services/graph');
const audit = require('../services/audit');
const scheduler = require('../services/scheduler');
const { wrap, requireRole, flash, actor } = require('./_helpers');

const ops = requireRole('admin', 'operator');

router.get('/jit', ops, wrap(async (req, res) => {
  // User picker = only users provisioned in BeyondTrust; group picker = every group
  // assigned to the BeyondTrust enterprise app (regardless of naming prefix).
  const [allUsers, provisioned, groups] = await Promise.all([
    graph.listUsers(),
    graph.btProvisionedUserIds(),
    graph.listBtAssignedGroups(),
  ]);
  const users = allUsers.filter((u) => provisioned.has(u.id)).sort((a, b) => String(a.displayName).localeCompare(String(b.displayName)));
  const list = db.all('jit').slice().sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  res.render('jit', { title: 'Just-in-time assignment', users, groups, list });
}));

router.post('/jit', ops, wrap(async (req, res) => {
  const { userId, groupId, startMode, startIso, days, hours, minutes, justification } = req.body;
  const durMin = (parseInt(days || 0, 10) * 1440) + (parseInt(hours || 0, 10) * 60) + parseInt(minutes || 0, 10);
  if (!userId || !groupId) { flash(req, 'error', 'Select a user and a group'); return res.redirect('/jit'); }
  if (durMin < 1) { flash(req, 'error', 'Duration must be at least 1 minute'); return res.redirect('/jit'); }
  const start = startMode === 'later' && startIso ? new Date(startIso) : new Date();
  if (Number.isNaN(start.getTime())) { flash(req, 'error', 'Invalid start time'); return res.redirect('/jit'); }
  const end = new Date(start.getTime() + durMin * 60000);
  const [u, g] = await Promise.all([graph.getUser(userId), graph.getGroup(groupId)]);

  const j = db.insert('jit', {
    userId, userName: u.userPrincipalName, groupId, groupName: g.displayName,
    startAt: start.toISOString(), endAt: end.toISOString(), durationMinutes: durMin,
    justification: justification || '', status: 'scheduled', requestedBy: actor(req), lastError: '',
  });
  audit.log({ actor: actor(req), category: 'JIT', action: 'SCHEDULE', target: `${u.userPrincipalName} -> ${g.displayName}`, targetId: j.id, system: 'Entra ID', detail: { start: j.startAt, end: j.endAt, justification } });
  if (start.getTime() <= Date.now()) await scheduler.activate(j, actor(req));
  flash(req, 'ok', `JIT grant created: ${u.displayName} in ${g.displayName} until ${end.toISOString()}`);
  res.redirect('/jit');
}));

router.post('/jit/:id/cancel', ops, wrap(async (req, res) => {
  const j = db.find('jit', (x) => x.id === req.params.id);
  if (j?.status === 'scheduled') {
    db.update('jit', j.id, { status: 'cancelled' });
    audit.log({ actor: actor(req), category: 'JIT', action: 'REVOKE', target: `${j.userName} -> ${j.groupName}`, targetId: j.id, detail: 'cancelled before start' });
  } else if (j?.status === 'active') {
    await scheduler.deactivate(j, 'revoked', actor(req));
  }
  flash(req, 'ok', 'JIT grant ended');
  res.redirect('/jit');
}));

module.exports = router;
