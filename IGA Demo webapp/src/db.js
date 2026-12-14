// Tiny JSON-file store. No native dependencies, so it runs anywhere Node 18+ runs.
// For production swap this for PostgreSQL/MSSQL - every call goes through this module.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');

const FILE = path.join(config.dataDir, 'iga.json');
const EMPTY = { admins: [], jit: [], requests: [], audit: [] };

let state;
function load() {
  if (state) return state;
  fs.mkdirSync(config.dataDir, { recursive: true });
  state = fs.existsSync(FILE) ? { ...EMPTY, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) } : structuredClone(EMPTY);
  return state;
}
function save() {
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, FILE);
}

const id = () => crypto.randomUUID();
const now = () => new Date().toISOString();

module.exports = {
  id,
  now,
  all(table) { return load()[table]; },
  find(table, pred) { return load()[table].find(pred); },
  filter(table, pred) { return load()[table].filter(pred); },
  insert(table, row) {
    const rec = { id: id(), createdAt: now(), ...row };
    load()[table].push(rec);
    save();
    return rec;
  },
  update(table, recId, patch) {
    const rec = load()[table].find((r) => r.id === recId);
    if (!rec) return null;
    Object.assign(rec, patch, { updatedAt: now() });
    save();
    return rec;
  },
  remove(table, recId) {
    const s = load();
    s[table] = s[table].filter((r) => r.id !== recId);
    save();
  },
};
