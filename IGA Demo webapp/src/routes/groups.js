const router = require('express').Router();
const graph = require('../services/graph');
const audit = require('../services/audit');
const { wrap, requireRole, flash, arr, actor } = require('./_helpers');

const ops = requireRole('admin', 'operator');
const SYS = 'Entra ID';

router.get('/groups', ops, wrap(async (req, res) => {
  const [groups, assignments] = await Promise.all([graph.listGroups(req.query.q), graph.listBtAppAssignments().catch(() => [])]);
  const assigned = new Set(assignments.map((a) => a.principalId));
  const withMembers = groups.length <= 50;
  await Promise.all(groups.map(async (g) => {
    g._bt = assigned.has(g.id);
    if (withMembers) g._members = await graph.listGroupMembers(g.id).catch(() => []);
  }));
  res.render('groups', { title: 'Groups', groups, withMembers, q: req.query.q || '' });
}));

router.get('/groups/new', ops, wrap(async (req, res) => {
  res.render('group_new', { title: 'New group', users: await graph.listUsers() });
}));

router.post('/groups', ops, wrap(async (req, res) => {
  const { displayName, description, assignBt } = req.body;
  if (!displayName) { flash(req, 'error', 'Group name is required'); return res.redirect('/groups/new'); }
  const g = await graph.createGroup({ displayName: displayName.trim(), description });
  audit.log({ actor: actor(req), category: 'GROUP', action: 'CREATE', target: g.displayName, targetId: g.id, system: SYS });
  if (assignBt === 'on') {
    try {
      await graph.assignToBtApp(g.id);
      audit.log({ actor: actor(req), category: 'GROUP', action: 'ASSIGN', target: `${g.displayName} -> BeyondTrust enterprise app`, targetId: g.id, system: SYS });
    } catch (e) {
      flash(req, 'error', `Group created but not assigned to the BeyondTrust app: ${e.message}`);
    }
  }
  const memberIds = arr(req.body.members);
  for (const uid of memberIds) {
    await graph.addMember(g.id, uid);
    audit.log({ actor: actor(req), category: 'MEMBERSHIP', action: 'ASSIGN', target: `${uid} -> ${g.displayName}`, targetId: g.id, system: SYS });
  }
  await graph.provisionOnDemand({ groupId: g.id, memberIds }).catch(() => {});
  if (!req.session.flash) flash(req, 'ok', `Group ${g.displayName} created in Entra ID`);
  res.redirect(`/groups/${g.id}`);
}));

router.get('/groups/:id', ops, wrap(async (req, res) => {
  const [group, members, users, assignments] = await Promise.all([
    graph.getGroup(req.params.id), graph.listGroupMembers(req.params.id), graph.listUsers(), graph.listBtAppAssignments().catch(() => []),
  ]);
  res.render('group_detail', {
    title: group.displayName, group, members,
    candidates: users.filter((u) => !members.find((m) => m.id === u.id)),
    btAssigned: assignments.some((a) => a.principalId === group.id),
  });
}));

router.post('/groups/:id', ops, wrap(async (req, res) => {
  const { displayName, description } = req.body;
  await graph.updateGroup(req.params.id, { displayName, description: description || null });
  audit.log({ actor: actor(req), category: 'GROUP', action: 'UPDATE', target: displayName, targetId: req.params.id, system: SYS, detail: { displayName, description } });
  flash(req, 'ok', 'Group updated in Entra ID');
  res.redirect(`/groups/${req.params.id}`);
}));

router.post('/groups/:id/delete', ops, wrap(async (req, res) => {
  const g = await graph.getGroup(req.params.id);
  await graph.deleteGroup(g.id);
  audit.log({ actor: actor(req), category: 'GROUP', action: 'DELETE', target: g.displayName, targetId: g.id, system: SYS });
  flash(req, 'ok', `Group ${g.displayName} deleted`);
  res.redirect('/groups');
}));

router.post('/groups/:id/members', ops, wrap(async (req, res) => {
  const g = await graph.getGroup(req.params.id);
  const ids = arr(req.body.members);
  for (const uid of ids) {
    await graph.addMember(g.id, uid);
    const u = await graph.getUser(uid).catch(() => ({ userPrincipalName: uid }));
    audit.log({ actor: actor(req), category: 'MEMBERSHIP', action: 'ASSIGN', target: `${u.userPrincipalName} -> ${g.displayName}`, targetId: g.id, system: SYS });
  }
  await graph.provisionOnDemand({ groupId: g.id, memberIds: ids }).catch(() => {});
  flash(req, 'ok', `${ids.length} member(s) added`);
  res.redirect(`/groups/${g.id}`);
}));

router.post('/groups/:id/members/:uid/remove', ops, wrap(async (req, res) => {
  const [g, u] = await Promise.all([graph.getGroup(req.params.id), graph.getUser(req.params.uid)]);
  await graph.removeMember(g.id, u.id);
  await graph.provisionOnDemand({ groupId: g.id, memberIds: [u.id] }).catch(() => {});
  audit.log({ actor: actor(req), category: 'MEMBERSHIP', action: 'UNASSIGN', target: `${u.userPrincipalName} -> ${g.displayName}`, targetId: g.id, system: SYS });
  flash(req, 'ok', `${u.displayName} removed`);
  res.redirect(`/groups/${g.id}`);
}));

router.post('/groups/:id/btapp', ops, wrap(async (req, res) => {
  const g = await graph.getGroup(req.params.id);
  if (req.body.op === 'assign') await graph.assignToBtApp(g.id);
  else await graph.unassignFromBtApp(g.id);
  audit.log({ actor: actor(req), category: 'GROUP', action: req.body.op === 'assign' ? 'ASSIGN' : 'UNASSIGN', target: `${g.displayName} -> BeyondTrust enterprise app`, targetId: g.id, system: SYS });
  flash(req, 'ok', req.body.op === 'assign' ? 'Group is now in BeyondTrust provisioning scope' : 'Group removed from BeyondTrust provisioning scope');
  res.redirect(`/groups/${g.id}`);
}));

module.exports = router;
