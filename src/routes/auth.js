const router = require('express').Router();
const bcrypt = require('bcryptjs');
const db = require('../db');
const config = require('../config');
const audit = require('../services/audit');
const graph = require('../services/graph');
const { wrap, requireAuth, requireRole, flash } = require('./_helpers');

const ROLES = ['admin', 'operator', 'approver'];

router.get('/login', (req, res) => res.render('login', { title: 'Login', mode: 'login', noAdmins: db.all('admins').length === 0 }));
router.get('/register', (req, res) => {
  const first = db.all('admins').length === 0;
  if (!config.allowRegistration && !first) return res.redirect('/login');
  res.render('login', { title: 'Register', mode: 'register', noAdmins: first });
});

router.post('/login', wrap(async (req, res) => {
  const { username, password } = req.body;
  const a = db.find('admins', (x) => x.username.toLowerCase() === String(username).toLowerCase());
  if (!a || !(await bcrypt.compare(password || '', a.passwordHash)) || a.disabled) {
    audit.log({ actor: username, category: 'AUTH', action: 'LOGIN', result: 'FAILED', target: username });
    flash(req, 'error', 'Invalid username or password');
    return res.redirect('/login');
  }
  req.session.regenerate(() => {
    req.session.user = { id: a.id, username: a.username, displayName: a.displayName, role: a.role, btRunAs: a.btRunAs };
    audit.log({ actor: a.username, category: 'AUTH', action: 'LOGIN', target: a.username });
    res.redirect('/');
  });
}));

router.post('/register', wrap(async (req, res) => {
  const first = db.all('admins').length === 0;
  if (!config.allowRegistration && !first) return res.redirect('/login');
  const { username, displayName, password, confirm, btRunAs } = req.body;
  if (!username || !password || password.length < 8) { flash(req, 'error', 'Username and a password of at least 8 characters are required'); return res.redirect('/register'); }
  if (password !== confirm) { flash(req, 'error', 'Passwords do not match'); return res.redirect('/register'); }
  if (db.find('admins', (x) => x.username.toLowerCase() === username.toLowerCase())) { flash(req, 'error', 'Username already taken'); return res.redirect('/register'); }
  const role = first ? 'admin' : 'operator';
  db.insert('admins', { username, displayName: displayName || username, role, btRunAs: btRunAs || '', passwordHash: await bcrypt.hash(password, 12) });
  audit.log({ actor: username, category: 'AUTH', action: 'REGISTER', target: username, detail: { role } });
  flash(req, 'ok', `Account created with role "${role}". Please sign in.`);
  res.redirect('/login');
}));

router.post('/logout', (req, res) => {
  audit.log({ actor: req.session.user?.username, category: 'AUTH', action: 'LOGOUT' });
  req.session.destroy(() => res.redirect('/login'));
});

// ------------------------------------------------ dashboard
router.get('/', requireAuth, wrap(async (req, res) => {
  const [users, groups] = await Promise.all([graph.listUsers().catch(() => []), graph.listGroups().catch(() => [])]);
  res.render('dashboard', {
    title: 'Dashboard',
    stats: {
      users: users.length,
      groups: groups.length,
      jitActive: db.filter('jit', (j) => j.status === 'active').length,
      jitScheduled: db.filter('jit', (j) => j.status === 'scheduled').length,
      pending: db.filter('requests', (r) => ['pending_iga', 'bt_pending'].includes(r.status)).length,
    },
    recent: db.all('audit').slice(-10).reverse(),
  });
}));

// ------------------------------------------------ webapp accounts (admin only)
router.get('/settings/accounts', requireRole('admin'), (req, res) => {
  res.render('accounts', { title: 'Webapp accounts', accounts: db.all('admins'), roles: ROLES });
});
router.post('/settings/accounts/:id', requireRole('admin'), (req, res) => {
  const { role, btRunAs, disabled } = req.body;
  const a = db.update('admins', req.params.id, { role: ROLES.includes(role) ? role : 'operator', btRunAs: btRunAs || '', disabled: disabled === 'on' });
  audit.log({ actor: req.session.user.username, category: 'AUTH', action: 'UPDATE', target: a?.username, detail: { role, btRunAs, disabled: disabled === 'on' } });
  if (a && a.id === req.session.user.id) Object.assign(req.session.user, { role: a.role, btRunAs: a.btRunAs });
  flash(req, 'ok', 'Account updated');
  res.redirect('/settings/accounts');
});

module.exports = router;
