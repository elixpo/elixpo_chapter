#!/usr/bin/env node
// Content moderation for published posts, run by
// .github/workflows/content-moderation.yml (never inside a publish request).
//
// 1. Pull pending posts from the app, within the per-run and daily budget.
// 2. Score each with the Pollinations safety model.
// 3. Send the verdict back. A very-high-risk post is hidden by the app until reviewed.
// 4. Open (or update) a review issue for anything flagged, assigned to maintainers.
//    Maintainers resolve it with the existing `takedown` / `dismiss` labels.

import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { moderateBlogContent } from '../lib/contentModeration.js';

export const SEVERITY = {
  'Unsafe-Medium': 'medium',
  'Unsafe-High': 'high',
  'Unsafe-Very-High': 'critical',
};

const SEVERITY_LABEL_COLORS = { medium: 'fbca04', high: 'd93f0b', critical: 'b60205' };
const GH_API = 'https://api.github.com';

export function readConfig(env = process.env) {
  const int = (value, fallback, max) => {
    const n = Number.parseInt(value, 10);
    return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : fallback;
  };
  return {
    appUrl: (env.APP_URL || 'https://blogs.elixpo.com').replace(/\/+$/, ''),
    moderationSecret: env.MODERATION_SECRET || '',
    pollinationsKey: env.POLLINATIONS_API_KEY || '',
    ghToken: env.GH_TOKEN || '',
    ghRepo: env.GH_REPO || '',
    maxPerRun: int(env.MODERATION_MAX_PER_RUN, 10, 25),
    dailyBudget: int(env.MODERATION_DAILY_BUDGET, 200, 10_000),
    backfill: env.MODERATION_BACKFILL === 'true',
    blogId: (env.MODERATION_BLOG_ID || '').trim() || null,
    assignees: (env.MODERATION_ASSIGNEES || '').split(/[\s,]+/).map((s) => s.replace(/^@/, '')).filter(Boolean),
  };
}

// Default reviewers: the users on the catch-all CODEOWNERS line.
export function codeownersAssignees(text) {
  const line = String(text || '').split('\n').find((l) => /^\*\s/.test(l.trim()));
  if (!line) return [];
  return line.trim().split(/\s+/).slice(1).filter((o) => o.startsWith('@') && !o.includes('/')).map((o) => o.slice(1));
}

const quote = (text) => String(text || '—').split('\n').map((l) => `> ${l}`).join('\n');
const oneLine = (text) => String(text || '').replace(/\s+/g, ' ').trim();

// Same sections as .github/ISSUE_TEMPLATE/content-moderation.yml, plus the
// "**Blog ID:**" line the takedown/dismiss workflow parses.
export function buildIssue(post, verdict) {
  const severity = SEVERITY[verdict.status];
  const title = oneLine(post.title) || post.id;
  const action = verdict.hidden
    ? 'Hidden automatically: status set to `under_review`. Readers get a 404 until this issue is resolved.'
    : 'None. The post stays public' + (verdict.status === 'Unsafe-High' ? ' with a content warning.' : ' with a content advisory.');
  const body = [
    `**Blog:** [${title.replace(/[[\]]/g, '')}](${post.url})`,
    `**Blog ID:** \`${post.id}\``,
    post.secret
      ? '**Author:** _withheld (secret post). Look up `author_id` by the Blog ID in D1 if a takedown needs it._'
      : `**Author:** @${post.author}`,
    '',
    '### Severity',
    `**${severity}** (${verdict.status}, safety score ${verdict.score}/10)`,
    '',
    '### Reason',
    quote(verdict.reason),
    '',
    '### Action taken',
    action,
    '',
    '### Review',
    '- [ ] Read the post in full (the model sees text and up to 4 images)',
    '- [ ] Decide: label **`takedown`** to delete it and email the author, or **`dismiss`** to clear the flag (restores a hidden post)',
    '',
    `<sub>Flagged by the content-moderation workflow (qwen-safety). Scores: 8-10 safe, 5-7.9 medium, 3-4.9 high, below 3 critical.</sub>`,
  ].join('\n');
  const labels = ['MODERATION', 'AI-FLAG', `severity: ${severity}`];
  if (post.secret) labels.push('SECRET');
  return { title: `[AI flag][${severity}] ${title}`.slice(0, 250), body, labels, severity };
}

export function buildFollowUp(verdict) {
  const severity = SEVERITY[verdict.status];
  if (!severity) {
    return `Re-checked after an edit: now **${verdict.status}** (score ${verdict.score}/10). Consider \`dismiss\` if nothing else is outstanding.`;
  }
  return [
    `Re-checked after an edit: still flagged, **${severity}** (${verdict.status}, score ${verdict.score}/10).`,
    verdict.hidden ? 'The post was hidden again (`under_review`).' : '',
    '',
    quote(verdict.reason),
  ].filter((l) => l !== '').join('\n');
}

function github(cfg, fetchImpl) {
  const call = async (method, path, body) => {
    const res = await fetchImpl(`${GH_API}/repos/${cfg.ghRepo}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.ghToken}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  };
  return {
    async ensureLabels() {
      const wanted = [
        ['MODERATION', '5319e7'], ['AI-FLAG', '0e8a16'],
        ...Object.entries(SEVERITY_LABEL_COLORS).map(([s, c]) => [`severity: ${s}`, c]),
      ];
      for (const [name, color] of wanted) await call('POST', '/labels', { name, color }); // 422 = exists
    },
    async issueIsOpen(number) {
      const res = await call('GET', `/issues/${number}`);
      return res.ok && res.data.state === 'open';
    },
    async createIssue(issue, assignees) {
      const res = await call('POST', '/issues', { title: issue.title, body: issue.body, labels: issue.labels, assignees });
      if (!res.ok && assignees.length) {
        // A reviewer without access to the repo makes the whole call fail; retry unassigned.
        const retry = await call('POST', '/issues', { title: issue.title, body: issue.body, labels: issue.labels });
        if (retry.ok) return retry.data.number;
      }
      if (!res.ok) throw new Error(`GitHub issue create failed: HTTP ${res.status}`);
      return res.data.number;
    },
    async comment(number, body) {
      const res = await call('POST', `/issues/${number}/comments`, { body });
      if (!res.ok) throw new Error(`GitHub comment failed: HTTP ${res.status}`);
    },
  };
}

function app(cfg, fetchImpl) {
  const headers = { 'x-moderation-secret': cfg.moderationSecret, 'Content-Type': 'application/json' };
  async function readResponse(res, operation) {
    if (res.ok) return res.json();

    let body = await res.text().catch(() => '');
    if (cfg.moderationSecret) body = body.replaceAll(cfg.moderationSecret, '[redacted]');
    const preview = oneLine(body).replaceAll('##[', '## [').slice(0, 200);
    const challenge = res.headers.get('cf-mitigated') === 'challenge' ? ' (Cloudflare challenge)' : '';
    throw new Error(`Moderation ${operation} returned HTTP ${res.status}${challenge}${preview ? `: ${preview}` : ''}`);
  }

  return {
    async queue() {
      const q = new URLSearchParams({ limit: String(cfg.maxPerRun), budget: String(cfg.dailyBudget) });
      if (cfg.backfill) q.set('backfill', '1');
      if (cfg.blogId) q.set('blogId', cfg.blogId);
      const res = await fetchImpl(`${cfg.appUrl}/api/moderation/queue?${q}`, { headers, redirect: 'manual' });
      return readResponse(res, 'queue');
    },
    async result(payload) {
      const res = await fetchImpl(`${cfg.appUrl}/api/moderation/result`, {
        method: 'POST', headers, redirect: 'manual', body: JSON.stringify(payload),
      });
      return readResponse(res, 'result');
    },
  };
}

export async function run(cfg, { fetchImpl = fetch, moderate = moderateBlogContent, log = console.log } = {}) {
  const api = app(cfg, fetchImpl);
  const gh = github(cfg, fetchImpl);
  const { budget, posts } = await api.queue();
  const report = { budget, checked: 0, flagged: [], unavailable: 0, stale: 0, errors: [] };
  log(`Budget today: ${budget.used}/${budget.limit} used, ${posts.length} post(s) queued this run.`);
  if (posts.length) await gh.ensureLabels();

  for (const post of posts) {
    try {
      const verdict = await moderate(
        { title: post.title, subtitle: post.subtitle, content: post.content || [], coverUrl: post.coverUrl },
        { apiKey: cfg.pollinationsKey, fetchImpl },
      );
      const outcome = await api.result({
        blogId: post.id, updatedAt: post.updatedAt, score: verdict.score, reason: verdict.reason,
        evaluatedAt: verdict.evaluatedAt,
      });
      report.checked += 1;
      if (verdict.status === 'Unavailable') {
        report.unavailable += 1;
        log(`- ${post.id}: model unavailable (${verdict.error}); retried in an hour`);
        continue;
      }
      if (!outcome.applied) {
        report.stale += 1;
        log(`- ${post.id}: edited while being checked; stays queued`);
        continue;
      }
      const full = { ...verdict, hidden: outcome.hidden };
      const severity = SEVERITY[verdict.status];
      const open = post.issueNumber ? await gh.issueIsOpen(post.issueNumber) : false;
      if (open) {
        await gh.comment(post.issueNumber, buildFollowUp(full));
      } else if (severity) {
        const number = await gh.createIssue(buildIssue(post, full), cfg.assignees);
        await api.result({ blogId: post.id, issueNumber: number });
        report.flagged.push({ id: post.id, severity, issue: number });
      }
      log(`- ${post.id}: ${verdict.status} (${verdict.score})${severity ? ` -> ${severity}` : ''}${outcome.hidden ? ', hidden' : ''}`);
    } catch (error) {
      report.errors.push({ id: post.id, error: error.message });
      log(`- ${post.id}: ERROR ${error.message}`);
    }
  }
  return report;
}

export function summaryMarkdown(report) {
  const rows = report.flagged.map((f) => `| \`${f.id}\` | ${f.severity} | #${f.issue} |`);
  return [
    '## Content moderation',
    `Checked **${report.checked}** post(s). Budget: ${report.budget.used + report.checked}/${report.budget.limit} today.`,
    report.unavailable ? `Model unavailable for ${report.unavailable} post(s); they retry in an hour.` : '',
    report.stale ? `${report.stale} post(s) changed mid-check and stay queued.` : '',
    rows.length ? ['', '| Blog | Severity | Issue |', '| --- | --- | --- |', ...rows].join('\n') : 'Nothing flagged.',
    report.errors.length ? `\nErrors: ${report.errors.map((e) => `\`${e.id}\` ${e.error}`).join('; ')}` : '',
  ].filter(Boolean).join('\n');
}

async function main() {
  const cfg = readConfig();
  const missing = ['moderationSecret', 'pollinationsKey', 'ghToken', 'ghRepo'].filter((k) => !cfg[k]);
  if (missing.length) throw new Error(`Missing configuration: ${missing.join(', ')}`);
  if (!cfg.assignees.length) {
    cfg.assignees = codeownersAssignees(await readFile(new URL('../.github/CODEOWNERS', import.meta.url), 'utf8').catch(() => ''));
  }
  const report = await run(cfg);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFile } = await import('node:fs/promises');
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summaryMarkdown(report)}\n`);
  }
  if (report.errors.length) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
