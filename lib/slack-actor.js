// Who pressed a QA button or ran /qa, and what they may do.
//
//   any QA action      the Slack user's email must belong to a Plextrac user
//                      (cognisys.group and cognisys.co.uk are treated as the same mailbox)
//   release overrides  "Publish anyway" and approving a clean-result letter: only the
//                      emails in RELEASE_OVERRIDE_EMAILS (default Ben, Punit, Alice)

const slack = require('./slack');
const users = require('./plextrac-users');
const log = require('./logger');

const DOMAINS = ['cognisys.group', 'cognisys.co.uk'];
const DEFAULT_OVERRIDE = ['ben.reilly', 'punit.sharma', 'alice.elvin'];

function aliases(email) {
  const e = String(email || '').trim().toLowerCase();
  const [local, domain] = e.split('@');
  if (!local || !domain) return [];
  return DOMAINS.includes(domain) ? DOMAINS.map((d) => `${local}@${d}`) : [e];
}

function overrideEmails() {
  const fromEnv = (process.env.RELEASE_OVERRIDE_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return fromEnv.length ? fromEnv.flatMap(aliases) : DEFAULT_OVERRIDE.flatMap((l) => DOMAINS.map((d) => `${l}@${d}`));
}

/**
 * @returns {Promise<{slack_id, name, email, plextrac: object|null, canOverride: boolean}|null>}
 */
async function resolveSlackActor(slackUserId) {
  let profile = null;
  try {
    profile = await slack.lookupUserById(slackUserId);
  } catch (err) {
    log.warn('Could not look up the Slack user', { slack_user: slackUserId, reason: err.message });
    return null;
  }
  if (!profile) return null;
  let plextrac = null;
  for (const e of aliases(profile.email)) {
    try {
      plextrac = await users.findByEmail(e);
    } catch (err) {
      log.warn('Could not look up the Plextrac user for a Slack user', { slack_user: slackUserId, reason: err.message });
      break;
    }
    if (plextrac) break;
  }
  const emails = aliases(profile.email);
  return {
    slack_id: profile.id,
    name: profile.name || plextrac?.name || profile.email,
    email: profile.email,
    plextrac,
    canOverride: emails.some((e) => overrideEmails().includes(e)),
  };
}

// "https://cognisys.plextrac.com/client/39283/report/277397777" → { clientId, reportId }
function parseReportLink(text) {
  const m = /client\/(\d+)\/report\/(\d+)/i.exec(String(text || ''));
  return m ? { clientId: m[1], reportId: m[2] } : null;
}

module.exports = { resolveSlackActor, parseReportLink, overrideEmails, aliases };
