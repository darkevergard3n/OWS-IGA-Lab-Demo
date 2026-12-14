// Just-in-time group membership engine.
// scheduled --(startAt reached)--> active --(endAt reached)--> expired
//            \--(cancel)--> cancelled      \--(revoke)--> revoked
const db = require('../db');
const graph = require('./graph');
const audit = require('./audit');
const config = require('../config');

async function pushToBeyondTrust(groupId, userId) {
  // Group membership changes travel Entra -> BeyondTrust over SCIM. Without this call the change waits
  // for the next provisioning cycle (~40 min), which would make minute-level JIT meaningless.
  try { return await graph.provisionOnDemand({ groupId, memberIds: [userId] }); } catch (e) { return { error: e.message }; }
}

async function activate(j, actor = 'scheduler') {
  try {
    await graph.addMember(j.groupId, j.userId);
    const pod = await pushToBeyondTrust(j.groupId, j.userId);
    db.update('jit', j.id, { status: 'active', activatedAt: db.now(), lastError: pod?.error || '' });
    audit.log({ actor, category: 'JIT', action: 'ACTIVATE', target: `${j.userName} -> ${j.groupName}`, targetId: j.id, system: 'Entra ID', detail: { until: j.endAt, provisionOnDemand: pod } });
  } catch (e) {
    db.update('jit', j.id, { status: 'failed', lastError: e.message });
    audit.log({ actor, category: 'JIT', action: 'ACTIVATE', target: `${j.userName} -> ${j.groupName}`, targetId: j.id, system: 'Entra ID', result: 'FAILED', detail: e.message });
  }
}

async function deactivate(j, finalStatus = 'expired', actor = 'scheduler') {
  try {
    // Do not pull the user out if another active JIT grant still covers the same group
    const overlap = db.filter('jit', (x) => x.id !== j.id && x.status === 'active' && x.userId === j.userId && x.groupId === j.groupId);
    if (!overlap.length) {
      await graph.removeMember(j.groupId, j.userId);
      await pushToBeyondTrust(j.groupId, j.userId);
    }
    db.update('jit', j.id, { status: finalStatus, deactivatedAt: db.now(), lastError: overlap.length ? 'Membership kept: overlapping active grant' : '' });
    audit.log({ actor, category: 'JIT', action: finalStatus === 'revoked' ? 'REVOKE' : 'EXPIRE', target: `${j.userName} -> ${j.groupName}`, targetId: j.id, system: 'Entra ID' });
  } catch (e) {
    db.update('jit', j.id, { lastError: e.message }); // stays active, retried next tick
    audit.log({ actor, category: 'JIT', action: 'EXPIRE', target: `${j.userName} -> ${j.groupName}`, targetId: j.id, system: 'Entra ID', result: 'FAILED', detail: e.message });
  }
}

let running = false;
async function tick() {
  if (running) return;
  running = true;
  try {
    const t = Date.now();
    for (const j of db.filter('jit', (x) => x.status === 'scheduled' && Date.parse(x.startAt) <= t)) {
      if (Date.parse(j.endAt) <= t) { db.update('jit', j.id, { status: 'expired', lastError: 'Window passed before activation' }); continue; }
      await activate(j);
    }
    for (const j of db.filter('jit', (x) => x.status === 'active' && Date.parse(x.endAt) <= t)) await deactivate(j);
  } finally {
    running = false;
  }
}

function start() {
  setInterval(() => tick().catch((e) => console.error('[jit]', e)), config.schedulerIntervalSec * 1000);
  setTimeout(() => tick().catch(() => {}), 2000);
}

module.exports = { start, tick, activate, deactivate };
