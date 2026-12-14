// Read-only connectivity + permission check against the LIVE tenants. Changes nothing.
// Usage: npm run preflight
process.env.MOCK_ENTRA = 'false';
process.env.MOCK_BT = 'false';
const config = require('../src/config');
const graph = require('../src/services/graph');
const bt = require('../src/services/beyondtrust');

const ok = (m) => console.log(`  \x1b[32mOK\x1b[0m   ${m}`);
const bad = (m) => console.log(`  \x1b[31mFAIL\x1b[0m ${m}`);
const warn = (m) => console.log(`  \x1b[33mWARN\x1b[0m ${m}`);
let failures = 0;
async function step(name, fn) {
  try { ok(`${name}: ${(await fn()) ?? ''}`); } catch (e) { failures++; bad(`${name}: ${e.message}`); }
}

(async () => {
  console.log('\nEntra ID');
  if (!config.entra.tenantId || !config.entra.clientId) { bad('ENTRA_TENANT_ID / ENTRA_CLIENT_ID not set'); failures++; } else {
    await step('List users (User.Read*)', async () => `${(await graph.listUsers()).length} users`);
    await step('List groups (Group.Read*)', async () => `${(await graph.listGroups()).length} security groups${config.entra.groupPrefix ? ` with prefix "${config.entra.groupPrefix}"` : ''}`);
    if (config.entra.btServicePrincipalId) {
      await step('BeyondTrust app assignments (Application.Read.All)', async () => `${(await graph.listBtAppAssignments()).length} assigned principals`);
      await step('Resolve app role for group assignment', async () => graph.resolveAppRoleId());
    } else warn('ENTRA_BT_SP_ID not set: groups cannot be added to BeyondTrust provisioning scope');
    if (!config.entra.btSyncJobId || !config.entra.btSyncRuleId) warn('ENTRA_BT_SYNC_JOB_ID / ENTRA_BT_SYNC_RULE_ID not set: JIT changes wait for the ~40 min SCIM cycle');
    console.log('  (write permissions are only proven by the first real create; check admin consent in the portal)');
  }

  console.log('\nBeyondTrust');
  if (!config.bt.baseUrl) { bad('BT_BASE_URL not set'); failures++; } else {
    let rules = [];
    await step(`Sign in (${config.bt.authMode})`, async () => { rules = await bt.listTelcoSmartRules(); return 'session established'; });
    if (!rules.length) warn(`No smart group title contains "${config.bt.smartGroupFilter}" (or the API user cannot read them)`);
    for (const t of ['Asset', 'ManagedSystem', 'ManagedAccount']) {
      const rs = rules.filter((r) => r._type === t);
      if (!rs.length) { warn(`No telco ${bt.TYPE_LABEL[t]} smart group found`); continue; }
      ok(`${bt.TYPE_LABEL[t]} smart groups: ${rs.map((r) => r.Title).join(', ')}`);
      await step(`Members of "${rs[0].Title}"`, async () => `${(await bt.smartRuleEntries(rs[0].SmartRuleID)).items.length}`);
    }
    if (rules.some((r) => r._type === 'Unknown')) warn('Some smart groups have an unrecognised type: check RuleType values on your version');
    await step('Platforms', async () => `${(await bt.platforms()).length}`);
    await step('Functional accounts', async () => `${(await bt.functionalAccounts()).length}`);
    await step('Password policies', async () => `${(await bt.passwordRules()).length}`);
    await step('Workgroups', async () => `${(await bt.workgroups()).length}`);
    const who = process.argv[2];
    if (who) await step(`Impersonate "${who}" (RunAs) and read their request queue`, async () => `${((await bt.listRequests(who)) || []).length} requests`);
    else warn('Pass a SCIM-provisioned username to test RunAs: npm run preflight -- user@domain');
    await bt.signOutAll();
  }
  console.log(failures ? `\n${failures} check(s) failed.\n` : '\nAll checks passed.\n');
  process.exit(failures ? 1 : 0);
})();
