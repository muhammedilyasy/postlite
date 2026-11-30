// Video agents: plan (fake Claude) → render (stub renderer) → post awaiting review → one-tap review link,
// change requests, rejections feeding the next plan, budgets, refusals, retries, auto-approve, isolation.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp, makeMp4 } from './helpers.js';
import { normalizePlan, buildAss, contrast, wrap, readSeconds } from '../src/video.js';
import { costUsd } from '../src/claude.js';

let app, admin, approver, keyB, ig, yt, wsB;
const renders = [];
const stubRender = async ({ plan }) => { renders.push(plan); const b = makeMp4({ seconds: plan.seconds, width: 1080, height: 1920 }); return new Uint8Array(b.buffer, b.byteOffset, b.byteLength); };
const waitFor = async (fn, ms = 4000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 25)); } };
const BRIEF = 'Short, practical money tips for people in their twenties. Friendly, plain words, no hype, no financial advice disclaimers in the video itself.';

before(async () => {
  app = await createTestApp({ env: { FFMPEG_PATH: '/nonexistent/ffmpeg' } });
  app.root.runtime.hooks.renderVideo = stubRender;
  ig = await app.seed('instagram');
  yt = await app.seed('youtube');
  admin = (await app.core.apiKeys.create({ name: 'owner-key', scopes: ['read', 'write', 'publish', 'admin'], approval_mode: false, rate_limit_per_min: 5000 })).key;
  approver = (await app.core.apiKeys.create({ name: 'claude', scopes: ['read', 'write', 'publish', 'admin'], approval_mode: true, rate_limit_per_min: 5000 })).key;
  wsB = await app.root.workspaces.create('B');
  keyB = (await app.root.scope(wsB).apiKeys.create({ name: 'b', scopes: ['read', 'write', 'admin'], approval_mode: false })).key;
});
after(async () => { await app?.close(); });

const createAgent = async (extra = {}) => {
  const r = await app.api('POST', '/agents', { key: admin, body: { name: 'Money tips', brief: BRIEF, account_ids: [ig, yt], per_week: 3, ...extra } });
  assert.equal(r.status, 200, r.text);
  return r.json.agent;
};
const tickUntil = async (agentId, state) => waitFor(async () => {
  await app.root.runAgents();
  const runs = (await app.core.agents.get(agentId)).runs;
  return runs.find((r) => r.state === state) || null;
});

test('plans are clamped and repaired; the ASS script escapes viewer text', () => {
  const p = normalizePlan({
    title: 'T', palette: { background: '#ffffff', surface: 'nope', text: '#fefefe', accent: '#12ab34' },
    scenes: [{ layout: 'stat', heading: '1234567890123456', body: '', items: ['x'], seconds: 99 }, { layout: 'bogus', heading: 'x', seconds: 3 }, ...Array.from({ length: 12 }, () => ({ layout: 'statement', heading: 'Line {\\b1}', body: 'b', items: [], seconds: 8 }))],
    captions: { x: 'y'.repeat(400), youtube_title: '<b>Title</b>' },
  });
  assert.equal(p.scenes.length, 9);
  assert.ok(p.seconds <= 60, `total ${p.seconds}`);
  assert.equal(p.scenes[0].items.length, 0);
  assert.ok(p.scenes[0].heading.length <= 12);
  assert.equal(p.palette.surface, '#ffffff');
  assert.ok(contrast(p.palette.text, p.palette.background) >= 4.5, 'text colour fixed for contrast');
  assert.ok(p.captions.x.length <= 275);
  assert.ok(!/[<>]/.test(p.captions.youtube_title));
  const ass = buildAss(p);
  assert.match(ass, /PlayResX: 1080/);
  assert.ok(!ass.includes('{\\b1}'), 'braces in text are neutralised');
  assert.ok(ass.includes('Line (/b1)'));
  assert.throws(() => normalizePlan({ scenes: [] }), /no usable scenes/);
  assert.deepEqual(wrap('one two three four five six seven', 100, 900), ['one two three', 'four five six', 'seven']);
  assert.ok(Math.abs(costUsd('claude-opus-5-5', { input_tokens: 1200, output_tokens: 900 }) - 0.0228) < 1e-9);
});

test('plans follow the director rules: reading time, CTA hold, one real keyword, intensity', () => {
  const p = normalizePlan({
    title: 'T', intensity: 9, palette: { background: '#101014', surface: '#18181c', text: '#f5f5f7', accent: '#8b5cf6' },
    scenes: [
      { layout: 'title', heading: 'Most teams lose five hours every single week', keyword: 'hours', body: '', items: [], seconds: 2 },
      { layout: 'statement', heading: 'Automation gives them back', keyword: 'not-in-heading', body: '', items: [], seconds: 3 },
      { layout: 'stat', heading: '73%', keyword: '73%', body: 'of them never notice', items: [], seconds: 3 },
      { layout: 'cta', heading: 'Follow for more', keyword: 'Follow', body: '', items: [], seconds: 1 },
    ],
    captions: {},
  });
  assert.equal(p.intensity, 5, 'intensity clamped to 1..5');
  assert.ok(p.scenes[0].seconds >= readSeconds(p.scenes[0]), 'scene stretched to its reading time');
  assert.equal(p.scenes[0].keyword, 'hours');
  assert.equal(p.scenes[1].keyword, '', 'keyword must be a word of the heading');
  assert.equal(p.scenes[2].keyword, '', 'stat scenes have no keyword');
  assert.ok(p.scenes[3].seconds >= 2.5, 'CTA stays at least 2.5 s');
  assert.equal(normalizePlan({ scenes: [{ layout: 'title', heading: 'Hi there', seconds: 3 }] }).intensity, 3, 'default intensity');

  const hot = buildAss({ ...p, scenes: p.scenes.map((s) => (s.layout === 'title' ? { ...s, layout: 'statement' } : s)) });
  assert.match(hot, /\\1c&H00F65C8B\\fscx148\\fscy148\\t\(0,300,\\fscx124\\fscy124\)\}hours/, 'keyword in accent with a punch-in at intensity 5');
  assert.match(hot, /\\move\(540,\d+,540,\d+,0,180\)/, 'fast entrances at intensity 5');
  const calm = buildAss({ ...p, intensity: 1, scenes: p.scenes.map((s) => (s.layout === 'title' ? { ...s, layout: 'statement' } : s)) });
  assert.ok(!/fscx148/.test(calm), 'no punch at intensity 1');
  assert.match(calm, /\\1c&H00F65C8B\}hours/, 'keyword still in accent at intensity 1');
  assert.match(calm, /,0,520\)/, 'slow entrances at intensity 1');
});

test('create_agent validates input and refuses approval-mode keys', async () => {
  let r = await app.api('POST', '/agents', { key: admin, body: { name: 'x', brief: 'too short', account_ids: [ig] } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /brief/);
  r = await app.api('POST', '/agents', { key: admin, body: { name: 'x', brief: BRIEF, account_ids: ['nope'] } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /Unknown account/);
  r = await app.api('POST', '/agents', { key: approver, body: { name: 'x', brief: BRIEF, account_ids: [ig] } });
  assert.equal(r.status, 403);
  r = await app.api('GET', '/agents', { key: admin });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.ready, { claude: true, render: true });
});

test('a run plans with Claude, renders, and creates a post waiting for review with per-channel captions', async () => {
  const before = app.fake.state.claude.calls.length;
  const agent = await createAgent();
  const run = await tickUntil(agent.id, 'review');
  // The request to Claude: model, structured output, refusal fallback, the brief in the prompt.
  const call = app.fake.state.claude.calls[before];
  assert.equal(call.body.model, 'claude-opus-5-5');
  assert.equal(call.body.output_config.format.type, 'json_schema');
  assert.equal(call.body.fallbacks, 'default');
  assert.equal(call.headers['anthropic-version'], '2026-10-21');
  assert.match(call.headers['anthropic-beta'], /server-side-fallback/);
  assert.match(call.body.messages[0].content, /money tips for people in their twenties/);
  assert.match(call.body.messages[0].content, /first video for this channel/);
  assert.equal(call.body.tools, undefined, 'no web search unless research is on');
  // Run and post.
  assert.ok(run.media?.url, 'video stored in the media library');
  assert.equal(run.media.kind, 'video');
  assert.ok(Math.abs(run.cost_usd - 0.0228) < 1e-6, `cost ${run.cost_usd}`);
  assert.match(run.review_url, /\/review\/[0-9a-f-]{36}\.0\.\d+\.[0-9a-f]{40}$/);
  const g = await app.core.posts.getGroup(run.post_id);
  assert.equal(g.status, 'pending_approval');
  assert.ok(g.publish_at > Date.now() + 2 * 3600000 - 60000, 'leaves time to review');
  const byProv = Object.fromEntries(g.targets.map((t) => [t.provider, t]));
  assert.equal(byProv.youtube.settings.title, run.plan.captions.youtube_title);
  assert.equal(byProv.youtube.settings.isShort, true);
  assert.match(byProv.youtube.caption, /#Shorts/);
  assert.equal(byProv.instagram.caption, 'Caption for Instagram #test');
  assert.deepEqual(byProv.instagram.media.map((m) => m.id), [run.media.id]);
  // Alert with the one-tap link.
  const { notifications } = await app.core.notifications.list('', { limit: 20 });
  const n = notifications.find((x) => x.kind === 'agent_review');
  assert.ok(n, 'review alert created');
  assert.match(n.link, /^review\//);
  assert.ok(n.body.includes(run.review_url));
  // Next run is paced by per_week.
  const a = (await app.api('GET', `/agents/${agent.id}`, { key: admin })).json.agent;
  assert.ok(a.next_run_at > Date.now() + 2 * 86400000 - 60000);
  await app.api('PATCH', `/agents/${agent.id}`, { key: admin, body: { status: 'paused' } });
});

test('the review link shows the video without signing in and approves with a form post', async () => {
  const agent = await createAgent({ name: 'Link review' });
  const run = await tickUntil(agent.id, 'review');
  const url = run.review_url.replace(app.cfg.publicUrl, app.base);
  const page = await fetch(url);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<video [^>]*src="\/m\//);
  assert.ok(html.includes(run.title));
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  // A GET (e.g. an email scanner) never decides anything.
  assert.equal((await app.core.agents.getRun(run.id)).state, 'review');
  // A cross-site post is refused.
  let r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' }, body: 'action=approve' });
  assert.match(await r.text(), /use the buttons/);
  assert.equal((await app.core.agents.getRun(run.id)).state, 'review');
  // A tampered signature is a 404.
  r = await fetch(`${url.slice(0, -4)}0000`);
  assert.equal(r.status, 404);
  r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: app.base }, body: 'action=approve' });
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Approved/);
  const after = await app.core.agents.getRun(run.id);
  assert.equal(after.state, 'approved');
  assert.equal(after.decided_by, 'review link');
  const g = await app.core.posts.getGroup(run.post_id);
  assert.equal(g.status, 'scheduled');
  // The link now says it was decided.
  assert.match(await (await fetch(url)).text(), /already|was approved/i);
  await app.api('PATCH', `/agents/${agent.id}`, { key: admin, body: { status: 'paused' } });
});

test('request changes re-plans with the note; reject removes the post and teaches the next plan', async () => {
  const agent = await createAgent({ name: 'Revisions' });
  const first = await tickUntil(agent.id, 'review');
  // Approval-mode keys cannot review.
  let r = await app.api('POST', `/agent-runs/${first.id}/review`, { key: approver, body: { action: 'approve' } });
  assert.equal(r.status, 403);
  r = await app.api('POST', `/agent-runs/${first.id}/review`, { key: admin, body: { action: 'changes' } });
  assert.equal(r.status, 400, 'a note is required');
  const calls = app.fake.state.claude.calls.length;
  r = await app.api('POST', `/agent-runs/${first.id}/review`, { key: admin, body: { action: 'changes', note: 'Open with the number, and make it shorter' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.run.state, 'planning');
  assert.equal(r.json.run.revision, 1);
  assert.equal(await app.core.posts.getGroup(first.post_id), null, 'old draft post removed');
  const revised = await waitFor(async () => { const x = await app.core.agents.getRun(first.id); return x.state === 'review' ? x : null; });
  assert.notEqual(revised.post_id, first.post_id);
  assert.match(revised.review_url, /\.1\.\d+\./);
  const prompt = app.fake.state.claude.calls[calls].body.messages[0].content;
  assert.match(prompt, /You are revising this plan/);
  assert.match(prompt, /Open with the number, and make it shorter/);
  // The first link died with the revision.
  assert.equal((await fetch(first.review_url.replace(app.cfg.publicUrl, app.base))).status, 404);
  // Reject.
  r = await app.api('POST', `/agent-runs/${first.id}/review`, { key: admin, body: { action: 'reject', note: 'Too generic, talk about rent' } });
  assert.equal(r.json.run.state, 'rejected');
  assert.equal(await app.core.posts.getGroup(revised.post_id), null);
  // The next plan sees the verdict.
  const c2 = app.fake.state.claude.calls.length;
  await app.api('POST', `/agents/${agent.id}/run`, { key: admin });
  await waitFor(async () => app.fake.state.claude.calls.length > c2);
  assert.match(app.fake.state.claude.calls[c2].body.messages[0].content, /rejected: "Too generic, talk about rent"/);
  await waitFor(async () => (await app.core.agents.get(agent.id)).runs[0].state === 'review');
  r = await app.api('POST', `/agents/${agent.id}/run`, { key: admin });
  assert.equal(r.status, 200, 'a new run can start while one waits for review');
  await waitFor(async () => (await app.core.agents.get(agent.id)).runs.every((x) => !['planning', 'rendering'].includes(x.state)));
  await app.api('PATCH', `/agents/${agent.id}`, { key: admin, body: { status: 'paused' } });
});

test('budget, refusals, overloaded retries and missing renderer', async () => {
  const agent = await createAgent({ name: 'Edge cases', monthly_budget_usd: 0.5 });
  // Budget used → no run, agent explains.
  await app.core.db.run("INSERT INTO agent_runs(id, workspace_id, agent_id, state, cost_usd, created_at, updated_at) VALUES('spent-1', 'owner', ?, 'approved', 0.6, ?, ?)", agent.id, Date.now(), Date.now());
  await app.root.runAgents();
  let a = await app.core.agents.get(agent.id);
  assert.match(a.last_error, /Monthly budget/);
  assert.equal(a.runs.filter((x) => x.id !== 'spent-1').length, 0);
  let r = await app.api('POST', `/agents/${agent.id}/run`, { key: admin });
  assert.equal(r.status, 409);
  await app.core.db.run("DELETE FROM agent_runs WHERE id = 'spent-1' AND workspace_id = 'owner'");
  // Refusal → failed run with a readable reason.
  app.fake.state.claude.refuse = true;
  r = await app.api('POST', `/agents/${agent.id}/run`, { key: admin });
  assert.equal(r.status, 200);
  const failed = await waitFor(async () => { const x = await app.core.agents.getRun(r.json.run.id); return x.state === 'failed' ? x : null; });
  assert.match(failed.error, /declined/);
  assert.ok(failed.cost_usd > 0, 'tokens of a refused request still count');
  app.fake.state.claude.refuse = false;
  // 529 overloaded is retried.
  app.fake.state.claude.failNext = 1;
  r = await app.api('POST', `/agents/${agent.id}/run`, { key: admin });
  await waitFor(async () => (await app.core.agents.getRun(r.json.run.id)).state === 'review', 8000);
  // No renderer (e.g. Workers, or no ffmpeg) → clear failure.
  delete app.root.runtime.hooks.renderVideo;
  try {
    assert.equal((await app.api('GET', '/agents', { key: admin })).json.ready.render, false);
    r = await app.api('POST', `/agents/${agent.id}/run`, { key: admin });
    const f = await waitFor(async () => { const x = await app.core.agents.getRun(r.json.run.id); return x.state === 'failed' ? x : null; });
    assert.match(f.error, /FFMPEG_PATH/);
    assert.ok(f.plan, 'the plan is kept');
  } finally {
    app.root.runtime.hooks.renderVideo = stubRender;
  }
  await app.api('PATCH', `/agents/${agent.id}`, { key: admin, body: { status: 'paused' } });
});

test('auto_after approves an unreviewed video after the window; review=none publishes without review', async () => {
  const agent = await createAgent({ name: 'Auto', review: 'auto_after', auto_after_hours: 1 });
  const run = await tickUntil(agent.id, 'review');
  const g = await app.core.posts.getGroup(run.post_id);
  assert.ok(g.publish_at > Date.now() + 3600000 - 60000, 'slot after the auto-approve window');
  await app.core.db.run("UPDATE agent_runs SET updated_at = ? WHERE id = ? AND workspace_id = 'owner'", Date.now() - 2 * 3600000, run.id);
  await app.root.runAgents();
  const done = await app.core.agents.getRun(run.id);
  assert.equal(done.state, 'approved');
  assert.match(done.decided_by, /auto-approved after 1 h/);
  assert.equal((await app.core.posts.getGroup(run.post_id)).status, 'scheduled');
  await app.api('PATCH', `/agents/${agent.id}`, { key: admin, body: { status: 'paused' } });

  const free = await createAgent({ name: 'No review', review: 'none' });
  const fr = await tickUntil(free.id, 'approved');
  assert.equal((await app.core.posts.getGroup(fr.post_id)).status, 'scheduled');
  await app.api('PATCH', `/agents/${free.id}`, { key: admin, body: { status: 'paused' } });
});

test('agents are isolated per workspace and deleting keeps the posts', async () => {
  const agent = await createAgent({ name: 'Isolated' });
  const run = await tickUntil(agent.id, 'review');
  assert.equal((await app.api('GET', `/agents/${agent.id}`, { key: keyB })).status, 404);
  assert.equal((await app.api('GET', `/agent-runs/${run.id}`, { key: keyB })).status, 404);
  assert.equal((await app.api('POST', `/agent-runs/${run.id}/review`, { key: keyB, body: { action: 'approve' } })).status, 404);
  assert.deepEqual((await app.api('GET', '/agents', { key: keyB })).json.agents, []);
  const r = await app.api('DELETE', `/agents/${agent.id}`, { key: admin });
  assert.equal(r.status, 200);
  assert.ok(await app.core.posts.getGroup(run.post_id), 'post stays');
  assert.equal((await app.api('GET', `/agents/${agent.id}`, { key: admin })).status, 404);
});
