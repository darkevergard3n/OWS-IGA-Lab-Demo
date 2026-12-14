const router = require('express').Router();
const db = require('../db');
const { requireAuth } = require('./_helpers');

function filtered(q) {
  const s = (q.q || '').toLowerCase();
  return db.all('audit').filter((a) =>
    (!q.category || a.category === q.category) &&
    (!q.result || a.result === q.result) &&
    (!q.from || a.ts >= new Date(q.from).toISOString()) &&
    (!q.to || a.ts <= new Date(new Date(q.to).getTime() + 86400000).toISOString()) &&
    (!s || [a.actor, a.target, a.detail, a.action, a.targetId].join(' ').toLowerCase().includes(s))
  ).reverse();
}

router.get('/audit', requireAuth, (req, res) => {
  const rows = filtered(req.query);
  const categories = [...new Set(db.all('audit').map((a) => a.category))].sort();
  res.render('audit', { title: 'Audit trail', rows: rows.slice(0, 1000), total: rows.length, categories, q: req.query });
});

router.get('/audit.csv', requireAuth, (req, res) => {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['Timestamp', 'Actor', 'Category', 'Action', 'Target', 'TargetID', 'System', 'Result', 'Detail'];
  const lines = filtered(req.query).map((a) => [a.ts, a.actor, a.category, a.action, a.target, a.targetId, a.system, a.result, a.detail].map(esc).join(','));
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="iga-audit-trail.csv"');
  res.send([head.join(','), ...lines].join('\n'));
});

module.exports = router;
