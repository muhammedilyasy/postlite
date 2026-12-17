// TikTok: Login Kit connect, rotating refresh, creator info, video Direct Post with chunked FILE_UPLOAD, photo posts
// (PULL_FROM_URL), inbox drafts, TikTok's posting rules, failures, recovery after a lost last chunk, analytics,
// the Platform apps test and workspace isolation — all against the fake.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp, makeJpeg, makePng, makeMp4 } from './helpers.js';
import { chunkPlan, classifyTikTok } from '../src/providers/tiktok.js';
import { validatePost } from '../src/shared/validate.js';

const MB = 1024 * 1024;
let app, ttid, session;
before(async () => {
  app = await createTestApp();
  const r = await app.connect('tiktok');
  assert.equal(r.status, 200, r.text);
  ttid = r.accounts[0].id;
  session = await app.login();
});
after(async () => { await app.close(); });

const T = () => app.fake.state.tiktok;
const PUBLIC = { privacy_level: 'PUBLIC_TO_EVERYONE' };
async function publish(content, { media = [], settings = PUBLIC } = {}) {
  const gid = await app.core.posts.saveGroup({ content, media: media.map((m) => m.id), action: 'now', posts: [{ integration_id: ttid, settings }] });
  await app.core.scheduler.drain(20000);
  return (await app.core.posts.getGroup(gid)).targets[0];
}

test('chunk plan follows TikTok\'s media transfer rules', () => {
  assert.deepEqual(chunkPlan(3 * MB), { chunk: 3 * MB, count: 1 }); // under 5 MB: one chunk
  assert.deepEqual(chunkPlan(7763304), { chunk: 7763304, count: 1 }); // 5 MB up to the preferred chunk: one whole chunk, never chunk_size > video_size
  assert.deepEqual(chunkPlan(5 * MB), { chunk: 5 * MB, count: 1 });
  assert.deepEqual(chunkPlan(50000123, 10000000), { chunk: 10000000, count: 5 }); // docs example: last chunk 10,000,123 bytes
  assert.deepEqual(chunkPlan(21 * MB, 10 * MB), { chunk: 10 * MB, count: 2 });
  assert.deepEqual(chunkPlan(12 * MB, 1 * MB), { chunk: 5 * MB, count: 2 }); // never below 5 MB
  const big = chunkPlan(100 * MB, 64 * MB); // over 64 MB needs at least two chunks
  assert.ok(big.count >= 2 && big.chunk <= 64 * MB && 100 * MB - big.chunk * (big.count - 1) <= 128 * MB);
  const huge = chunkPlan(4 * 1024 * MB, 1 * MB);
  assert.ok(huge.count <= 1000 && huge.chunk <= 64 * MB);
});

test('error classification: v2 error objects (also at HTTP 200) and OAuth errors', () => {
  assert.equal(classifyTikTok(JSON.stringify({ error: { code: 'access_token_invalid', message: '' } }), 401).kind, 'auth');
  assert.equal(classifyTikTok(JSON.stringify({ error: { code: 'rate_limit_exceeded' } }), 429).kind, 'transient');
  assert.match(classifyTikTok(JSON.stringify({ error: { code: 'unaudited_client_can_only_post_to_private_accounts' } }), 403).message, /Only me/);
  assert.equal(classifyTikTok(JSON.stringify({ error: { code: 'ok' } }), 200), null);
  assert.equal(classifyTikTok(JSON.stringify({ error: 'invalid_grant', error_description: 'Refresh token is invalid or expired.' }), 400).kind, 'auth');
  assert.equal(classifyTikTok(JSON.stringify({ error: 'invalid_client', error_description: 'bad' }), 401).kind, 'permanent');
});

test('connect: Login Kit (comma scopes, client_key, no PKCE), rotating refresh token stored, profile', async () => {
  const a = await app.core.integrations.get(ttid);
  assert.equal(a.provider, 'tiktok');
  assert.equal(a.name, 'TT Test');
  assert.equal(a.username, 'tttest');
  assert.equal(a.external_id, 'tt-open-1');
  assert.equal(a.status, 'active');
  assert.ok(a.token_expires_at - Date.now() < 2.1 * 3600000);
  const start = app.fake.state.calls.find((c) => c.path === '/ttwww/v2/auth/authorize/');
  assert.equal(start.query.client_key, 'awttclientkey123');
  assert.equal(start.query.response_type, 'code');
  assert.match(start.query.scope, /^user\.info\.basic,.*video\.publish/);
  assert.equal(start.query.code_challenge, undefined);
  const tok = app.fake.state.calls.find((c) => c.path === '/ttapi/v2/oauth/token/' && c.body.grant_type === 'authorization_code');
  assert.equal(tok.body.client_secret, 'tt-client-secret');
  assert.match(tok.body.redirect_uri, /\/oauth\/tiktok\/callback$/);
  const sec = await app.core.integrations.secret(ttid);
  assert.match(sec.refresh_token, /^rft\.tt-/);
  assert.ok(sec.meta.scopes.includes('video.list'));
});

test('connect fails clearly when Direct Post (video.publish) was not granted', async () => {
  const keep = T().scope;
  const keepRefresh = T().refresh; // the refused login issued tokens that postlite never stored
  T().scope = 'user.info.basic';
  const st = await app.core.oauth.start('tiktok');
  await assert.rejects(app.core.oauth.callback('tiktok', { code: 'tt-code', state: st.state }), /did not grant: video\.publish/);
  T().scope = keep;
  T().refresh = keepRefresh;
});

test('creator info endpoint: nickname, privacy options, disabled interactions, max duration', async () => {
  const r = await app.api('GET', `/accounts/${ttid}/tiktok-creator-info`, { session });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.creator.nickname, 'TT Test');
  assert.deepEqual(r.json.creator.privacy_level_options, ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'SELF_ONLY']);
  assert.equal(r.json.creator.stitch_disabled, true);
  assert.equal(r.json.creator.max_video_post_duration_sec, 600);
  T().creatorError = 'spam_risk_too_many_posts';
  const blocked = await app.api('GET', `/accounts/${ttid}/tiktok-creator-info`, { session });
  assert.equal(blocked.status, 409);
  assert.match(blocked.json.error.message, /daily posting limit/);
  T().creatorError = null;
  const notTt = await app.api('GET', `/accounts/${await app.seed('youtube')}/tiktok-creator-info`, { session });
  assert.equal(notTt.status, 400);
});

test('small video: one chunk, Direct Post with the caption as title and the chosen interactions', async () => {
  const v = await app.upload(makeMp4({ seconds: 15, mdatBytes: 1 * MB }), 'small.mp4');
  const t = await publish('My first TikTok #postlite', { media: [v], settings: { ...PUBLIC, allow_comment: true, allow_duet: true, cover_timestamp_ms: 1000 } });
  assert.equal(t.status, 'published', t.error);
  assert.match(t.published_url, /^https:\/\/www\.tiktok\.com\/@tttest\/video\/74\d{17}$/, 'int64 post id kept exactly');
  const p = app.fake.state.published.at(-1).data;
  assert.equal(p.count, 1);
  assert.equal(p.post_info.title, 'My first TikTok #postlite');
  assert.equal(p.post_info.privacy_level, 'PUBLIC_TO_EVERYONE');
  assert.equal(p.post_info.disable_comment, false);
  assert.equal(p.post_info.disable_duet, false);
  assert.equal(p.post_info.disable_stitch, true);
  assert.equal(p.post_info.video_cover_timestamp_ms, 1000);
  assert.equal(p.post_info.brand_content_toggle, false);
  assert.ok(app.fake.state.calls.some((c) => c.path === '/ttapi/v2/post/publish/creator_info/query/'), 'creator info checked before posting');
});

test('large video: FILE_UPLOAD in chunks with Content-Range, last chunk takes the remainder', async () => {
  const v = await app.upload(makeMp4({ seconds: 30, mdatBytes: 21 * MB }), 'big.mp4');
  const before = app.fake.state.calls.length;
  const t = await publish('Bigger one', { media: [v] });
  assert.equal(t.status, 'published', t.error);
  const puts = app.fake.state.calls.slice(before).filter((c) => c.path.startsWith('/ttup/'));
  assert.equal(puts.length, 2);
  const size = v.size;
  assert.equal(puts[0].headers['content-range'], `bytes 0-${10 * MB - 1}/${size}`);
  assert.equal(puts[1].headers['content-range'], `bytes ${10 * MB}-${size - 1}/${size}`);
});

test('photos: PULL_FROM_URL from PUBLIC_URL, title + description, comments off by default', async () => {
  const a = await app.upload(makeJpeg(1080, 1350), 'a.jpg');
  const b = await app.upload(makeJpeg(1080, 1080), 'b.jpg');
  const t = await publish('Two photos, one post', { media: [a, b], settings: { privacy_level: 'MUTUAL_FOLLOW_FRIENDS', title: 'Weekend', auto_add_music: false } });
  assert.equal(t.status, 'published', t.error);
  assert.match(t.published_url, /\/@tttest\/photo\/\d+$/);
  const p = app.fake.state.published.at(-1).data;
  assert.equal(p.kind, 'photo');
  assert.equal(p.photos.length, 2);
  assert.ok(p.photos.every((u) => u.startsWith(`${app.base}/m/`)));
  assert.equal(p.pullFailed, false, 'TikTok could download them');
  assert.equal(p.post_info.title, 'Weekend');
  assert.equal(p.post_info.description, 'Two photos, one post');
  assert.equal(p.post_info.disable_comment, true);
  assert.equal(p.post_info.auto_add_music, false);
});

test('photos from an unverified domain fail with what to do', async () => {
  T().verifiedPrefix = 'https://verified.example/';
  const a = await app.upload(makeJpeg(800, 800), 'c.jpg');
  const t = await publish('Not verified', { media: [a] });
  T().verifiedPrefix = null;
  assert.equal(t.status, 'failed');
  assert.match(t.error, /verify the domain of PUBLIC_URL/);
});

test('"Only me" posts complete without a public link; drafts go to the inbox', async () => {
  const v = await app.upload(makeMp4({ seconds: 10, mdatBytes: 500000 }), 'p.mp4');
  const priv = await publish('Private one', { media: [v], settings: { privacy_level: 'SELF_ONLY' } });
  assert.equal(priv.status, 'published', priv.error);
  assert.equal(priv.published_url, 'https://www.tiktok.com/@tttest');
  assert.match(priv.warning, /Only me/);
  const draft = await publish('Finish in the app', { media: [v], settings: { mode: 'draft' } });
  assert.equal(draft.status, 'published', draft.error);
  assert.match(draft.warning, /inbox/);
  const last = app.fake.state.published.at(-1);
  assert.equal(last.mode, 'inbox');
  assert.ok(app.fake.state.calls.some((c) => c.path === '/ttapi/v2/post/publish/inbox/video/init/'));
});

test('rules: privacy has no default, disclosure needs a choice, branded content cannot be private, photo formats', async () => {
  const v = await app.upload(makeMp4({ seconds: 5, mdatBytes: 200000 }), 'r.mp4');
  await assert.rejects(app.core.posts.saveGroup({ content: 'x', media: [v.id], action: 'now', posts: [{ integration_id: ttid }] }), (e) => /Choose who can view/.test(JSON.stringify(e.extra || e.message)));
  const errs = (settings, media = [{ kind: 'video', mime: 'video/mp4', size: 1000, duration: 10 }]) => validatePost('tiktok', { caption: 'hi', media, settings }).errors.join(' ');
  assert.match(errs({ privacy_level: 'PUBLIC_TO_EVERYONE', disclose: true }), /promotes yourself, a third party, or both/);
  assert.match(errs({ privacy_level: 'SELF_ONLY', disclose: true, brand_content: true }), /cannot be set to private/);
  assert.equal(errs({ mode: 'draft' }), '', 'drafts need no privacy');
  assert.match(errs(PUBLIC, []), /one video or 1–35 photos/);
  assert.match(errs(PUBLIC, [{ kind: 'image', mime: 'image/png', size: 1000 }]), /JPEG and WebP/);
  assert.match(errs(PUBLIC, [{ kind: 'video', mime: 'video/mp4', size: 1000, duration: 700 }]), /at most 10 minutes/);
  assert.match(errs({ ...PUBLIC, title: 'x'.repeat(91) }, [{ kind: 'image', mime: 'image/jpeg', size: 1000 }]), /titles are limited to 90/);
  const png = await app.upload(makePng(800, 600), 'x.png');
  const r = await app.api('POST', '/posts/validate', { session, body: { content: 'png', media_ids: [png.id], targets: [{ account_id: ttid, settings: PUBLIC }] } });
  assert.match(r.json.results[0].errors.join(' '), /JPEG and WebP/);
});

test('posting checks the creator info: offered privacy and the account\'s longest video', async () => {
  T().creator.privacy_level_options = ['SELF_ONLY'];
  const v = await app.upload(makeMp4({ seconds: 20, mdatBytes: 200000 }), 'o.mp4');
  const t1 = await publish('Public not offered', { media: [v] });
  assert.equal(t1.status, 'failed');
  assert.match(t1.error, /TikTok offers Only me/);
  T().creator.privacy_level_options = ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'SELF_ONLY'];
  T().creator.max_video_post_duration_sec = 10;
  const t2 = await publish('Too long for this account', { media: [v] });
  T().creator.max_video_post_duration_sec = 600;
  assert.equal(t2.status, 'failed');
  assert.match(t2.error, /up to 10 seconds/);
});

test('unaudited app: public posts are refused with what to do; failed processing is explained', async () => {
  T().unaudited = true;
  const v = await app.upload(makeMp4({ seconds: 8, mdatBytes: 200000 }), 'u.mp4');
  const t = await publish('Unaudited', { media: [v] });
  T().unaudited = false;
  assert.equal(t.status, 'failed');
  assert.match(t.error, /not audited yet/);
  T().failReason = 'frame_rate_check_failed';
  const f = await publish('Bad frame rate', { media: [v] });
  assert.equal(f.status, 'failed');
  assert.match(f.error, /23–60 FPS/);
});

test('lost answer to the last chunk: recovery asks TikTok and does not upload twice', async () => {
  T().hangLastChunk = true;
  const v = await app.upload(makeMp4({ seconds: 9, mdatBytes: 300000 }), 'lost.mp4');
  const inits = () => app.fake.state.calls.filter((c) => c.path === '/ttapi/v2/post/publish/video/init/').length;
  const n = inits();
  const t = await publish('Lost answer', { media: [v] });
  assert.equal(t.status, 'published', t.error);
  assert.equal(inits(), n + 1, 'one upload, no second post');
});

test('expired access token: rotating refresh, then publish', async () => {
  const sec = await app.core.integrations.secret(ttid);
  T().expired.add(sec.access_token);
  const v = await app.upload(makeMp4({ seconds: 6, mdatBytes: 100000 }), 'e.mp4');
  const t = await publish('After refresh', { media: [v] });
  assert.equal(t.status, 'published', t.error);
  const now = await app.core.integrations.secret(ttid);
  assert.notEqual(now.refresh_token, sec.refresh_token, 'refresh token rotated');
});

test('revoked refresh token marks the account for reconnect; reconnect repairs it', async () => {
  const sec = await app.core.integrations.secret(ttid);
  T().expired.add(sec.access_token);
  T().refresh = 'not-this-one';
  const v = await app.upload(makeMp4({ seconds: 6, mdatBytes: 100000 }), 'rv.mp4');
  const t = await publish('Will fail', { media: [v] });
  assert.equal(t.status, 'failed');
  assert.equal((await app.core.integrations.get(ttid)).status, 'needs_reconnect');
  const r = await app.connect('tiktok', { reconnect: ttid });
  assert.equal(r.status, 200, r.text);
  assert.equal((await app.core.integrations.get(ttid)).status, 'active');
});

test('analytics: follower snapshot, recent public videos with counts', async () => {
  const r = await app.core.analytics.syncIntegration(ttid, { restart: true });
  assert.equal(r.ok, true, r.error);
  const to = Date.now();
  const sum = await app.core.analytics.summary(ttid, to - 86400000, to);
  assert.ok(sum.followers.value >= 1200);
  const top = await app.core.analytics.topPosts({ integrationId: ttid, from: 0, to: to + 1000 });
  assert.ok(top.length >= 2);
  assert.ok(top.some((p) => p.via_postlite && p.metrics.views >= 1000));
});

test('Platform apps: TikTok card, credential test via client_credentials', async () => {
  const list = await app.api('GET', '/platform-apps', { session });
  const card = list.json.platform_apps.find((a) => a.app === 'tiktok');
  assert.equal(card.status, 'configured_env');
  assert.equal(card.redirect_uris[0].uri, `${app.base}/oauth/tiktok/callback`);
  assert.ok(card.scopes.includes('video.publish'));
  const ok = await app.api('POST', '/platform-apps/tiktok/test', { session });
  assert.equal(ok.json.result.ok, true, ok.text);
  assert.equal(ok.json.result.verified, true);
  await app.api('POST', '/platform-apps/tiktok', { session, body: { client_id: 'awwrongkey999', client_secret: 'wrong-secret-123' } });
  const bad = await app.api('POST', '/platform-apps/tiktok/test', { session });
  assert.equal(bad.json.result.ok, false, bad.text);
  assert.match(bad.json.result.message, /rejected the client/);
  await app.api('DELETE', '/platform-apps/tiktok', { session });
});

test('workspace isolation: another workspace cannot see, post to or ask about this TikTok account', async () => {
  const w = await app.root.workspaces.forEmail('tt-other@example.com');
  const other = app.root.scope(w.workspace_id);
  assert.equal((await other.integrations.list()).filter((a) => a.provider === 'tiktok').length, 0);
  assert.equal(await other.integrations.secret(ttid), null);
  await assert.rejects(other.posts.saveGroup({ content: 'not yours', action: 'now', posts: [{ integration_id: ttid, settings: PUBLIC }] }), /not found|unknown|account/i);
  const st = await app.core.oauth.start('tiktok');
  await assert.rejects(other.oauth.callback('tiktok', { code: 'tt-code', state: st.state }), /invalid or expired/);
});
