// Cadence cron worker — starts the daily FULL refresh on GitHub Actions on time.
//
// Why (2026-12-02): GitHub's own `schedule:` trigger delayed the daily full run
// by 12.5 hours on 12-01 and never ran it for 12-02, so the morning LinkedIn
// task found no edition to post. Cloudflare Cron Triggers fire on time; this
// worker only calls GitHub's workflow_dispatch API for refresh.yml (mode=full).
//
// Schedule (UTC):
//   21:30 — primary run (= 05:30 Beijing, the slot refresh.yml used to own)
//   23:30 — backup: runs again ONLY if today's edition file is still missing
//
// One-time setup, from the repo root in Cindy's terminal:
//   npx wrangler secret put GH_TOKEN --config cron-worker/wrangler.jsonc
//   npx wrangler deploy --config cron-worker/wrangler.jsonc
// GH_TOKEN = fine-grained GitHub token, repository xindili-cmu/cadence only,
// permission "Actions: Read and write". It expires — renew it before the
// expiry date GitHub shows, or the daily edition silently stops again.

const REPO = 'xindili-cmu/cadence';
const WORKFLOW = 'refresh.yml';
const BACKUP_CRON = '30 23 * * *';

// Same edition-date rule as scripts/daily-brief.js: Beijing calendar date.
function beijingDate(d) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(d);
}

async function editionExists(date) {
  const url = `https://raw.githubusercontent.com/${REPO}/main/briefs/daily/${date}.json?t=${Date.now()}`;
  const r = await fetch(url, { headers: { 'User-Agent': 'cadence-cron' } });
  return r.status === 200;
}

async function dispatchFull(env) {
  const r = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.GH_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'cadence-cron',
    },
    body: JSON.stringify({ ref: 'main', inputs: { mode: 'full' } }),
  });
  // GitHub answers 204 No Content on success. Anything else (401 expired token,
  // 403 missing permission, 404 wrong repo/workflow) is thrown so the run shows
  // as failed in the Cloudflare dashboard instead of passing silently.
  if (r.status !== 204) throw new Error(`workflow_dispatch failed: HTTP ${r.status} ${await r.text()}`);
}

export default {
  async scheduled(event, env) {
    if (!env.GH_TOKEN) throw new Error('GH_TOKEN secret is not set (see setup at top of file)');
    if (event.cron === BACKUP_CRON) {
      const date = beijingDate(new Date(event.scheduledTime));
      if (await editionExists(date)) {
        console.log(`backup: edition ${date} exists, nothing to do`);
        return;
      }
      console.log(`backup: edition ${date} missing, dispatching full run`);
    }
    await dispatchFull(env);
    console.log(`dispatched full refresh (cron "${event.cron}")`);
  },
};
