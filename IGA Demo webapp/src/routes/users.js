const router = require('express').Router();
const graph = require('../services/graph');
const audit = require('../services/audit');
const { wrap, requireRole, flash, arr, actor } = require('./_helpers');

const ops = requireRole('admin', 'operator');
const SYS = 'Entra ID';

router.get('/users', ops, wrap(async (req, res) => {
  const scope = req.query.scope === 'all' ? 'all' : 'provisioned';
  const [all, provisioned] = await Promise.all([
    graph.listUsers(req.query.q),
    graph.btProvisionedUserIds(),
  ]);
  all.forEach((u) => { u._bt = provisioned.has(u.id); });
  const provisionedCount = all.filter((u) => u._bt).length;
  const users = scope === 'all' ? all : all.filter((u) => u._bt);
  const withGroups = users.length <= 50;
  if (withGroups) {
    await Promise.all(users.map(async (u) => { u._groups = await graph.getUserGroups(u.id).catch(() => []); }));
  }
  res.render('users', { title: 'Users', users, withGroups, q: req.query.q || '', scope, total: all.length, provisionedCount });
}));

router.get('/users/new', ops, wrap(async (req, res) => {
  res.render('user_new', { title: 'New user', groups: await graph.listGroups() });
}));

router.post('/users', ops, wrap(async (req, res) => {
  const { givenName, surname, email, upn } = req.body;
  if (!givenName || !surname || !email) { flash(req, 'error', 'First name, last name and email are required'); return res.redirect('/users/new'); }
  const { user, tempPassword } = await graph.createUser({ givenName: givenName.trim(), surname: surname.trim(), email: email.trim(), upn: upn?.trim() });
  audit.log({ actor: actor(req), category: 'USER', action: 'CREATE', target: user.userPrincipalName, targetId: user.id, system: SYS });
  const groupIds = arr(req.body.groups);
  for (const gid of groupIds) {
    await graph.addMember(gid, user.id);
    const gr = await graph.getGroup(gid).catch(() => ({ displayName: gid }));
    audit.log({ actor: actor(req), category: 'MEMBERSHIP', action: 'ASSIGN', target: `${user.userPrincipalName} -> ${gr.displayName}`, targetId: gid, system: SYS });
    await graph.provisionOnDemand({ groupId: gid, memberIds: [user.id] }).catch(() => {});
  }
  flash(req, 'ok', `User ${user.userPrincipalName} created in Entra ID. Temporary password (shown once): ${tempPassword}`);
  res.redirect(`/users/${user.id}`);
}));

router.get('/users/:id', ops, wrap(async (req, res) => {
  const [user, groups, allGroups] = await Promise.all([graph.getUser(req.params.id), graph.getUserGroups(req.params.id), graph.listGroups()]);
  res.render('user_detail', { title: user.displayName, user, groups, allGroups: allGroups.filter((g) => !groups.find((x) => x.id === g.id)) });
}));

router.post('/users/:id', ops, wrap(async (req, res) => {
  const { givenName, surname, jobTitle, department, accountEnabled } = req.body;
  const patch = { givenName, surname, displayName: `${givenName} ${surname}`.trim(), jobTitle: jobTitle || null, department: department || null, accountEnabled: accountEnabled === 'on' };
  await graph.updateUser(req.params.id, patch);
  audit.log({ actor: actor(req), category: 'USER', action: 'UPDATE', target: patch.displayName, targetId: req.params.id, system: SYS, detail: patch });
  flash(req, 'ok', 'User updated in Entra ID');
  res.redirect(`/users/${req.params.id}`);
}));

router.post('/users/:id/delete', ops, wrap(async (req, res) => {
  const u = await graph.getUser(req.params.id);
  await graph.deleteUser(req.params.id);
  audit.log({ actor: actor(req), category: 'USER', action: 'DELETE', target: u.userPrincipalName, targetId: u.id, system: SYS });
  flash(req, 'ok', `User ${u.userPrincipalName} deleted from Entra ID (SCIM will deprovision it in BeyondTrust)`);
  res.redirect('/users');
}));

router.post('/users/:id/groups', ops, wrap(async (req, res) => {
  const u = await graph.getUser(req.params.id);
  for (const gid of arr(req.body.groups)) {
    await graph.addMember(gid, u.id);
    const gr = await graph.getGroup(gid);
    audit.log({ actor: actor(req), category: 'MEMBERSHIP', action: 'ASSIGN', target: `${u.userPrincipalName} -> ${gr.displayName}`, targetId: gid, system: SYS });
    await graph.provisionOnDemand({ groupId: gid, memberIds: [u.id] }).catch(() => {});
  }
  flash(req, 'ok', 'Group membership added');
  res.redirect(`/users/${u.id}`);
}));

router.post('/users/:id/groups/:gid/remove', ops, wrap(async (req, res) => {
  const [u, gr] = await Promise.all([graph.getUser(req.params.id), graph.getGroup(req.params.gid)]);
  await graph.removeMember(gr.id, u.id);
  await graph.provisionOnDemand({ groupId: gr.id, memberIds: [u.id] }).catch(() => {});
  audit.log({ actor: actor(req), category: 'MEMBERSHIP', action: 'UNASSIGN', target: `${u.userPrincipalName} -> ${gr.displayName}`, targetId: gr.id, system: SYS });
  flash(req, 'ok', `Removed from ${gr.displayName}`);
  res.redirect(`/users/${u.id}`);
}));

module.exports = router;
