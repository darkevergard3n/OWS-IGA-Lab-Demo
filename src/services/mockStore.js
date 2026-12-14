// Seeded fake tenants so the whole flow can be demoed without Entra / BeyondTrust credentials.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');

const FILE = path.join(config.dataDir, 'mock-tenants.json');
const SEED_VERSION = 2;
const uid = () => crypto.randomUUID();
const ago = (d) => new Date(Date.now() - d * 86400000).toISOString();

function seed() {
  const dom = config.entra.upnDomain;
  const users = [
    ['Andi', 'Pratama', 'Network Engineer'],
    ['Siti', 'Rahmawati', 'NOC Lead'],
    ['Budi', 'Santoso', 'BSS Administrator'],
    ['Dewi', 'Lestari', 'Security Approver'],
  ].map(([gn, sn, jt], i) => ({
    id: uid(), givenName: gn, surname: sn, displayName: `${gn} ${sn}`, jobTitle: jt,
    mail: `${gn}.${sn}@${dom}`.toLowerCase(), userPrincipalName: `${gn}.${sn}@${dom}`.toLowerCase(),
    accountEnabled: true, createdDateTime: ago(30 - i),
  }));
  const groups = [
    ['BT-Telco-NetworkAdmins', 'Requestor role on Telco network smart groups'],
    ['BT-Telco-BSSAdmins', 'Requestor role on Telco BSS smart groups'],
    ['BT-Telco-Approvers', 'Approver role on Telco smart groups'],
  ].map(([n, d]) => ({ id: uid(), displayName: n, description: d, mailNickname: n.toLowerCase().replace(/[^a-z0-9]/g, ''), securityEnabled: true, mailEnabled: false, createdDateTime: ago(40) }));
  const members = { [groups[0].id]: [users[0].id, users[1].id], [groups[1].id]: [users[2].id], [groups[2].id]: [users[3].id] };
  const appAssignments = groups.map((gr) => ({ id: uid(), principalId: gr.id }));

  // _type mirrors BeyondTrust's three independent rule types; _prefix/_accounts are the mock rule criteria
  const smartRules = [
    { SmartRuleID: 101, _type: 'Asset', Title: 'Telco - Core Network Assets', Category: 'Telco', Description: 'Asset name starts with TLC-CORE', Status: 0, _prefix: 'TLC-CORE' },
    { SmartRuleID: 102, _type: 'Asset', Title: 'Telco - BSS Assets', Category: 'Telco', Description: 'Asset name starts with TLC-BSS', Status: 0, _prefix: 'TLC-BSS' },
    { SmartRuleID: 111, _type: 'ManagedSystem', Title: 'Telco - Network Managed Systems', Category: 'Telco', Description: 'Managed system name starts with TLC-CORE', Status: 0, _prefix: 'TLC-CORE' },
    { SmartRuleID: 112, _type: 'ManagedSystem', Title: 'Telco - All Managed Systems', Category: 'Telco', Description: 'Managed system name starts with TLC-', Status: 0, _prefix: 'TLC-' },
    { SmartRuleID: 121, _type: 'ManagedAccount', Title: 'Telco - Privileged Accounts', Category: 'Telco', Description: 'Account name is admin, root or netadmin on TLC- systems (noc_ro, oracle are NOT members)', Status: 0, _prefix: 'TLC-', _accounts: ['admin', 'root', 'netadmin'] },
    { SmartRuleID: 122, _type: 'ManagedAccount', Title: 'Telco - All Accounts', Category: 'Telco', Description: 'Every account on TLC- systems', Status: 0, _prefix: 'TLC-' },
    { SmartRuleID: 201, _type: 'Asset', Title: 'Finance Servers', Category: 'Finance', Description: 'Not telco - must be hidden', Status: 0, _prefix: 'FIN-' },
    { SmartRuleID: 202, _type: 'ManagedAccount', Title: 'All Managed Accounts', Category: 'Built-in', Description: 'Not telco - must be hidden', Status: 0, _prefix: '' },
  ];
  const assets = [
    [1, 'TLC-CORE-RTR01', '10.10.1.1', 'Huawei VRP'],
    [2, 'TLC-CORE-SW01', '10.10.1.2', 'Cisco IOS'],
    [3, 'TLC-BSS-APP01', '10.20.5.11', 'Red Hat Enterprise Linux 8'],
    [4, 'FIN-SQL01', '10.30.1.5', 'Windows Server 2022'],
  ].map(([id, name, ip, os]) => ({ AssetID: id, AssetName: name, IPAddress: ip, DnsName: `${name.toLowerCase()}.telco.local`, WorkgroupID: 1, AssetType: 'Server', OperatingSystem: os, DomainName: 'telco.local', CreateDate: ago(60), LastUpdateDate: ago(5) }));
  const managedSystems = [
    { ManagedSystemID: 11, AssetID: 1, SystemName: 'TLC-CORE-RTR01', PlatformID: 1001, FunctionalAccountID: 2, PasswordRuleID: 1, Port: 22, ReleaseDuration: 120, MaxReleaseDuration: 525600, AutoManagementFlag: true, ChangeFrequencyType: 'xdays', ChangeFrequencyDays: 30, ChangeTime: '23:30' },
    { ManagedSystemID: 12, AssetID: 2, SystemName: 'TLC-CORE-SW01', PlatformID: 25, FunctionalAccountID: 2, PasswordRuleID: 1, Port: 22, ReleaseDuration: 120, MaxReleaseDuration: 525600, AutoManagementFlag: true, ChangeFrequencyType: 'xdays', ChangeFrequencyDays: 30, ChangeTime: '23:30' },
    { ManagedSystemID: 13, AssetID: 3, SystemName: 'TLC-BSS-APP01', PlatformID: 2, FunctionalAccountID: 1, PasswordRuleID: 0, Port: 22, ReleaseDuration: 120, MaxReleaseDuration: 525600, AutoManagementFlag: true, ChangeFrequencyType: 'first', ChangeTime: '23:30' },
    { ManagedSystemID: 14, AssetID: 4, SystemName: 'FIN-SQL01', PlatformID: 1, FunctionalAccountID: 3, PasswordRuleID: 0, Port: null, ReleaseDuration: 120, MaxReleaseDuration: 525600, AutoManagementFlag: true, ChangeFrequencyType: 'first', ChangeTime: '23:30' },
  ];
  const managedAccounts = [
    [101, 11, 'admin'], [102, 11, 'noc_ro'], [103, 12, 'admin'], [104, 13, 'root'], [105, 13, 'oracle'], [106, 14, 'Administrator'],
  ].map(([id, ms, n]) => ({ ManagedAccountID: id, ManagedSystemID: ms, AccountName: n, Description: '', ApiEnabled: true, AutoManagementFlag: true, LastChangeDate: ago(3), NextChangeDate: ago(-27), ChangeState: 0, IsChanging: false }));

  return {
    version: SEED_VERSION,
    entra: { users, groups, members, appAssignments },
    bt: {
      seq: 1000,
      workgroups: [{ ID: 1, Name: 'BeyondTrust Workgroup' }],
      platforms: [
        { PlatformID: 1, Name: 'Windows' }, { PlatformID: 2, Name: 'Linux' }, { PlatformID: 25, Name: 'Cisco' },
        { PlatformID: 1001, Name: 'Huawei VRP (Custom)' }, { PlatformID: 1002, Name: 'ZTE ZXR10 (Custom)' },
      ],
      functionalAccounts: [
        { FunctionalAccountID: 1, DisplayName: 'FA - Linux root', AccountName: 'svc_pam_linux', PlatformID: 2 },
        { FunctionalAccountID: 2, DisplayName: 'FA - Network devices', AccountName: 'svc_pam_net', PlatformID: 25 },
        { FunctionalAccountID: 3, DisplayName: 'FA - Windows domain', AccountName: 'TELCO\\svc_pam_win', PlatformID: 1 },
      ],
      passwordRules: [{ PasswordRuleID: 0, Name: 'Default Password Policy' }, { PasswordRuleID: 1, Name: 'Telco Network - 20 chars, no specials' }],
      smartRules, assets, managedSystems, managedAccounts,
      requests: [],
    },
  };
}

let data;
function load() {
  if (data) return data;
  fs.mkdirSync(config.dataDir, { recursive: true });
  if (fs.existsSync(FILE)) data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  if (!data || data.version !== SEED_VERSION) {
    // seed format changed: keep the mock Entra tenant, rebuild the mock BeyondTrust tenant
    const fresh = seed();
    data = { ...fresh, entra: data?.entra || fresh.entra };
    save();
  }
  return data;
}
function save() { fs.writeFileSync(FILE, JSON.stringify(data, null, 2)); }

module.exports = { entra: () => load().entra, bt: () => load().bt, save };
