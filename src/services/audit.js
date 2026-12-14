const db = require('../db');

/**
 * Append-only audit trail.
 * category: USER | GROUP | MEMBERSHIP | JIT | ASSET | MANAGED_SYSTEM | MANAGED_ACCOUNT | SESSION_REQUEST | APPROVAL | ROTATION | AUTH
 * action:   CREATE | UPDATE | DELETE | ASSIGN | UNASSIGN | SCHEDULE | ACTIVATE | EXPIRE | REVOKE | SUBMIT | APPROVE | DENY | CHECKIN | ROTATE | LOGIN | LOGOUT | REGISTER
 */
function log({ actor, category, action, target, targetId, detail, result = 'SUCCESS', system }) {
  return db.insert('audit', {
    ts: db.now(),
    actor: actor || 'system',
    category,
    action,
    target: target || '',
    targetId: targetId || '',
    system: system || '',
    result,
    detail: typeof detail === 'string' ? detail : JSON.stringify(detail || {}),
  });
}

module.exports = { log };
