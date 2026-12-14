require('dotenv').config();

const bool = (v, d = false) => (v === undefined || v === '' ? d : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));

module.exports = {
  port: parseInt(process.env.PORT || '3000', 10),
  sessionSecret: process.env.SESSION_SECRET || 'change-me-in-production',
  allowRegistration: bool(process.env.ALLOW_REGISTRATION, true),
  dataDir: process.env.DATA_DIR || require('path').join(__dirname, '..', 'data'),

  // ---------- Microsoft Entra ID (Microsoft Graph, app-only / client credentials) ----------
  entra: {
    mock: bool(process.env.MOCK_ENTRA, true),
    tenantId: process.env.ENTRA_TENANT_ID || '',
    clientId: process.env.ENTRA_CLIENT_ID || '',
    clientSecret: process.env.ENTRA_CLIENT_SECRET || '',
    upnDomain: process.env.ENTRA_UPN_DOMAIN || 'contoso.onmicrosoft.com',
    // Object ID of the BeyondTrust enterprise application (service principal) that runs SCIM provisioning
    btServicePrincipalId: process.env.ENTRA_BT_SP_ID || '',
    // App role to assign groups to (leave blank to use the app's first non-msiam role, or Default Access)
    btAppRoleId: process.env.ENTRA_BT_APP_ROLE_ID || '',
    // Provisioning job ID (servicePrincipals/{id}/synchronization/jobs) - enables provision-on-demand
    btSyncJobId: process.env.ENTRA_BT_SYNC_JOB_ID || '',
    btSyncRuleId: process.env.ENTRA_BT_SYNC_RULE_ID || '',
    // Only show groups whose displayName starts with this prefix (blank = all security groups)
    groupPrefix: process.env.ENTRA_GROUP_PREFIX || '',
  },

  // ---------- BeyondTrust Password Safe (Pathfinder cloud or on-prem) ----------
  bt: {
    mock: bool(process.env.MOCK_BT, true),
    baseUrl: (process.env.BT_BASE_URL || '').replace(/\/+$/, ''), // https://<tenant>.ps.beyondtrustcloud.com/BeyondTrust/api/public/v3
    authMode: (process.env.BT_AUTH_MODE || 'oauth').toLowerCase(), // oauth | pskey
    // OAuth (API Access Policy registration / application user)
    clientId: process.env.BT_CLIENT_ID || '',
    clientSecret: process.env.BT_CLIENT_SECRET || '',
    // PS-Auth (API Key Policy registration)
    apiKey: process.env.BT_API_KEY || '',
    serviceRunAs: process.env.BT_SERVICE_RUNAS || '', // account used for admin calls when authMode=pskey
    serviceRunAsPwd: process.env.BT_SERVICE_RUNAS_PWD || '',
    smartGroupFilter: (process.env.BT_SMARTGROUP_FILTER || 'telco').toLowerCase(),
    // Optional: tag new assets so a "telco" Smart Rule picks them up
    telcoAssetPrefix: process.env.BT_TELCO_ASSET_PREFIX || '',
    telcoAttributeId: process.env.BT_TELCO_ATTRIBUTE_ID || '',
  },

  // iga        = approval happens in this webapp first, then the request is submitted to BeyondTrust
  // beyondtrust = request goes straight to BeyondTrust; approvers act on BeyondTrust's approver queue via RunAs
  approvalMode: (process.env.APPROVAL_MODE || 'iga').toLowerCase(),
  schedulerIntervalSec: parseInt(process.env.JIT_SCHEDULER_INTERVAL_SEC || '30', 10),
};
