const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function requireAuth(req, res, next) {
  if (!req.session.user) return res.redirect('/login');
  next();
}
const requireRole = (...roles) => (req, res, next) => {
  if (!req.session.user) return res.redirect('/login');
  if (!roles.includes(req.session.user.role)) {
    return res.status(403).render('error', { title: 'Forbidden', message: `This page needs role: ${roles.join(' or ')}` });
  }
  next();
};
const flash = (req, type, msg) => { req.session.flash = { type, msg }; };
const arr = (v) => (v === undefined || v === '' ? [] : Array.isArray(v) ? v : [v]);
const actor = (req) => req.session.user?.username || 'anonymous';

module.exports = { wrap, requireAuth, requireRole, flash, arr, actor };
