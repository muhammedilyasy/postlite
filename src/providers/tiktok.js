// TikTok provider: Login Kit for Web (OAuth 2.0 code flow, rotating refresh tokens) and the Content Posting API.
//   Video: Direct Post (or "send to inbox" as a draft) with FILE_UPLOAD in chunks, so no domain verification is needed.
//   Photos: PULL_FROM_URL only (TikTok's rule): TikTok downloads them from PUBLIC_URL, which must be a domain or URL
//   prefix verified in the TikTok app (URL properties).
//   Status: /v2/post/publish/status/fetch/ until PUBLISH_COMPLETE / SEND_TO_USER_INBOX / FAILED.
// Docs (checked 2026-12): developers.tiktok.com/doc/login-kit-web, /doc/oauth-user-access-token-management,
// /doc/content-posting-api-reference-direct-post, /doc/content-posting-api-media-transfer-guide,
// /doc/content-posting-api-reference-photo-post, /doc/content-posting-api-reference-get-video-status,
// /doc/content-sharing-guidelines, /doc/tiktok-api-v2-get-user-info, /doc/tiktok-api-v2-video-list.
// Until TikTok audits the app, every post must be private ("SELF_ONLY") and at most 5 creators can post per day.
import { request, qs, ProviderError, classifyHttp } from './http.js';

export const TIKTOK_SCOPES = ['user.info.basic', 'user.info.profile', 'user.info.stats', 'video.publish', 'video.upload', 'video.list'];
const REQUIRED_SCOPES = ['user.info.basic', 'video.publish'];
const MB = 1024 * 1024;
const MIN_CHUNK = 5 * MB;
const MAX_CHUNK = 64 * MB;
const MAX_CHUNKS = 1000;
export const TIKTOK_PRIVACY = {
  PUBLIC_TO_EVERYONE: 'Everyone',
  MUTUAL_FOLLOW_FRIENDS: 'Friends',
  FOLLOWER_OF_CREATOR: 'Followers',
  SELF_ONLY: 'Only me',
};
const FAIL_REASONS = {
  auth_removed: 'the TikTok account removed postlite\'s access',
  duration_check_failed: 'the video is longer than this account may post',
  file_format_check_failed: 'TikTok does not accept this file format',
  frame_rate_check_failed: 'the frame rate must be 23–60 FPS',
  picture_size_check_failed: 'width and height must be 360–4096 px (photos at most 1080p)',
  photo_pull_failed: 'TikTok could not download the photos from PUBLIC_URL (is the domain verified in the TikTok app, and reachable over HTTPS without redirects?)',
  video_pull_failed: 'TikTok could not download the video',
  publish_cancelled: 'the post was cancelled',
  spam_risk: 'TikTok flagged the post as spam risk',
  spam_risk_text: 'TikTok flagged the caption as spam risk',
  spam_risk_too_many_posts: 'this account reached TikTok\'s daily posting limit',
  spam_risk_user_banned_from_posting: 'this account is banned from posting',
  internal: 'TikTok had an internal error; retry the post',
};

/**
 * TikTok errors: v2 API {data, error:{code,message,log_id}} (sometimes at HTTP 200) and OAuth {error, error_description}.
 * @returns {{kind:string, message:string, code?:string}|null}
 */
export function classifyTikTok(body, status) {
  let j = null;
  try { j = typeof body === 'string' ? JSON.parse(body) : body; } catch {}
  if (!j) return status >= 500 ? { kind: 'transient', message: `TikTok error (HTTP ${status}).` } : null;
  if (typeof j.error === 'string') {
    const d = j.error_description || j.error;
    if (j.error === 'invalid_client' || j.error === 'unauthorized_client') return { kind: 'permanent', code: j.error, message: `TikTok rejected the app credentials (${d}). Check the Client key and Client secret in Platform apps.` };
    if (j.error === 'invalid_grant' || /refresh_token|token.*(expired|invalid)/i.test(d)) return { kind: 'auth', code: j.error, message: 'TikTok refresh token is invalid or expired; reconnect the TikTok account.' };
    if (j.error === 'access_denied') return { kind: 'auth', code: j.error, message: 'TikTok access was denied; reconnect and approve every permission.' };
    return { kind: status >= 500 ? 'transient' : 'permanent', code: j.error, message: `TikTok: ${d}` };
  }
  const e = j.error && typeof j.error === 'object' ? j.error : (j.code && j.message !== undefined ? j : null);
  const code = String(e?.code || '');
  if (!code || code === 'ok') return status >= 500 ? { kind: 'transient', message: `TikTok error (HTTP ${status}).` } : null;
  const m = e.message ? ` (${e.message})` : '';
  const out = (kind, message) => ({ kind, code, message });
  switch (code) {
    case 'access_token_invalid': return out('auth', 'TikTok access token expired or was revoked.');
    case 'scope_not_authorized':
    case 'scope_permission_missed': return out('auth', `TikTok did not grant a needed permission${m}. Reconnect TikTok and approve every permission (and check the scopes are added to your TikTok app).`);
    case 'rate_limit_exceeded': return out('transient', 'TikTok rate limit reached; will retry.');
    case 'internal_error': return out('transient', `TikTok internal error${m}; will retry.`);
    case 'spam_risk_too_many_posts': return out('permanent', 'This TikTok account reached TikTok\'s daily posting limit (about 15 posts a day across all apps). Try again tomorrow.');
    case 'spam_risk_user_banned_from_posting': return out('permanent', 'TikTok has banned this account from posting.');
    case 'spam_risk_too_many_pending_share': return out('permanent', 'Too many TikTok drafts are waiting in this account\'s inbox (at most 5 a day). Finish or delete them in the TikTok app.');
    case 'reached_active_user_cap': return out('permanent', 'Your TikTok app reached its daily limit of creators who can post (5 a day before the Content Posting API audit).');
    case 'unaudited_client_can_only_post_to_private_accounts': return out('permanent', 'Your TikTok app is not audited yet, so it can only post as "Only me" to a private TikTok account. Set the post to Only me and make the account private in TikTok (Settings → Privacy), or request the Content Posting API audit.');
    case 'privacy_level_option_mismatch': return out('permanent', 'TikTok does not offer this "Who can view" option for this account right now; pick another one.');
    case 'url_ownership_unverified': return out('permanent', 'TikTok only downloads photos from a verified domain. In your TikTok app → URL properties, verify the domain of PUBLIC_URL (DNS TXT record), then retry.');
    case 'app_version_check_failed': return out('permanent', 'Sending drafts to the TikTok inbox needs TikTok app version 31.8 or newer on the creator\'s phone.');
    case 'invalid_publish_id':
    case 'token_not_authorized_for_specified_publish_id': return out('permanent', `TikTok does not know this upload${m}.`);
    case 'invalid_param':
    case 'invalid_params':
    case 'invalid_file_upload': return out('permanent', `TikTok rejected the request${m}.`);
    default: return out(status >= 500 ? 'transient' : status === 401 ? 'auth' : 'permanent', `TikTok: ${e.message || code}`);
  }
}

const authz = (token) => ({ authorization: `Bearer ${token}` });
const api = (cfg, path) => `${cfg.urls.tiktokApi}${path}`;
const wait = (ctx, ms) => Math.min(ms, ctx.cfg.scheduler?.pollMs ?? ms);
const granted = (integration) => integration.meta?.scopes || TIKTOK_SCOPES;

/** v2 call: JSON body (or none), then the error object is checked even on HTTP 200. */
async function tt(token, url, { body, method = 'POST', irreversible = false, label = '' } = {}) {
  const opts = { method, headers: { ...authz(token) }, classifier: classifyTikTok, irreversible, label };
  if (body !== undefined) opts.json = body;
  else if (method === 'POST') opts.headers['content-type'] = 'application/json; charset=UTF-8';
  const r = await request(url, opts);
  const c = r?.error && r.error.code && r.error.code !== 'ok' ? classifyTikTok(r, 200) : null;
  if (c) throw new ProviderError(c.kind, c.message, { status: 200, body: r, code: c.code });
  return r?.data ?? {};
}

/**
 * Post status. The post id is an int64 JSON number (beyond Number precision), so it is read from the raw text.
 * @returns {Promise<object>} data + post_id (string or null)
 */
async function statusOf(ctx, publishId) {
  const res = await request(api(ctx.cfg, '/v2/post/publish/status/fetch/'), { json: { publish_id: publishId }, headers: authz(ctx.token), classifier: classifyTikTok, raw: true });
  const text = await res.text();
  let j = {};
  try { j = JSON.parse(text); } catch {}
  const c = res.status >= 200 && res.status < 300 ? (j.error?.code && j.error.code !== 'ok' ? classifyTikTok(j, res.status) : null) : classifyHttp(res.status, text, classifyTikTok);
  if (c) throw new ProviderError(c.kind, c.message, { status: res.status, body: text, code: c.code });
  const m = /"publicaly_available_post_id"\s*:\s*\[\s*"?(\d+)/.exec(text) || /"publicly_available_post_id"\s*:\s*\[\s*"?(\d+)/.exec(text);
  return { ...(j.data || {}), post_id: m ? m[1] : null };
}

async function tokenRequest(cfg, form) {
  // TikTok rejects "application/x-www-form-urlencoded;charset=UTF-8" (what fetch sets for a URLSearchParams body) with
  // invalid_request "The request parameters are malformed.", so the bare type is set here.
  const t = await request(api(cfg, '/v2/oauth/token/'), { classifier: classifyTikTok, headers: { 'content-type': 'application/x-www-form-urlencoded' }, form: { client_key: cfg.tiktok.clientKey, client_secret: cfg.tiktok.clientSecret, ...form } });
  if (t.error && typeof t.error === 'string') { const c = classifyTikTok(t, 400); throw new ProviderError(c.kind, c.message, { body: t, code: c.code }); }
  if (!t.access_token) throw new ProviderError('permanent', 'TikTok did not return an access token.', { body: t });
  const now = Date.now();
  return {
    access_token: t.access_token, refresh_token: t.refresh_token || '', open_id: t.open_id || '',
    token_expires_at: now + (Number(t.expires_in) || 7200) * 1000,
    refresh_expires_at: t.refresh_expires_in ? now + Number(t.refresh_expires_in) * 1000 : null,
    scopes: String(t.scope || '').split(/[,\s]+/).filter(Boolean),
  };
}

/** Fields of /v2/user/info/ allowed by the granted scopes. */
function userFields(scopes) {
  const f = ['open_id', 'union_id', 'avatar_url', 'display_name'];
  if (scopes.includes('user.info.profile')) f.push('username', 'is_verified', 'profile_deep_link');
  if (scopes.includes('user.info.stats')) f.push('follower_count', 'following_count', 'likes_count', 'video_count');
  return f.join(',');
}
async function userInfo(cfg, token, scopes) {
  const d = await tt(token, api(cfg, '/v2/user/info/?') + qs({ fields: userFields(scopes) }), { method: 'GET' });
  return d.user || {};
}

/** Chunk plan for FILE_UPLOAD: every chunk 5–64 MB, the last one absorbs the remainder (≤ 128 MB), ≤ 1000 chunks. */
export function chunkPlan(size, preferred = 10 * MB) {
  if (size < MIN_CHUNK) return { chunk: size, count: 1 };
  let chunk = Math.max(MIN_CHUNK, Math.min(MAX_CHUNK, preferred));
  // A video no bigger than one chunk goes up whole: chunk_size must never exceed video_size (TikTok: "The chunk size is invalid").
  if (size <= chunk) return { chunk: size, count: 1 };
  if (Math.floor(size / chunk) > MAX_CHUNKS) chunk = Math.ceil(size / MAX_CHUNKS);
  if (size > MAX_CHUNK && Math.floor(size / chunk) < 2) chunk = Math.ceil(size / 2); // over 64 MB: at least two chunks
  return { chunk, count: Math.max(1, Math.floor(size / chunk)) };
}

const isPublic = (id) => /^\d+$/.test(String(id || ''));
const profileUrl = (ctx) => `https://www.tiktok.com/@${ctx.integration.username || ''}`;

/** postlite settings → TikTok post_info (shared by video and photo posts). */
function postInfo(ctx, kind) {
  const s = ctx.post.settings || {};
  const caption = String(ctx.post.caption || '');
  const info = {
    privacy_level: s.privacy_level,
    disable_comment: !s.allow_comment,
    brand_content_toggle: !!(s.disclose && s.brand_content),
    brand_organic_toggle: !!(s.disclose && s.brand_organic),
  };
  if (kind === 'video') {
    Object.assign(info, { title: caption, disable_duet: !s.allow_duet, disable_stitch: !s.allow_stitch, is_aigc: !!s.is_aigc });
    if (Number.isInteger(s.cover_timestamp_ms) && s.cover_timestamp_ms >= 0) info.video_cover_timestamp_ms = s.cover_timestamp_ms;
  } else {
    Object.assign(info, { title: String(s.title || ''), description: caption, auto_add_music: s.auto_add_music !== false });
  }
  return info;
}

export const tiktok = {
  id: 'tiktok',
  label: 'TikTok',
  scopes: TIKTOK_SCOPES,
  canRefresh: true,
  refreshMarginMs: 10 * 60000, // access tokens are short-lived (2 hours per the docs)
  classifier: classifyTikTok,
  isConfigured: (cfg) => !!(cfg.tiktok?.clientKey && cfg.tiktok?.clientSecret),

  authUrl(cfg, { state, redirectUri }) {
    // Login Kit for Web: no PKCE (TikTok's code_challenge is for desktop/mobile apps); state guards the flow.
    return `${cfg.urls.tiktokWww}/v2/auth/authorize/?` + qs({ client_key: cfg.tiktok.clientKey, scope: TIKTOK_SCOPES.join(','), response_type: 'code', redirect_uri: redirectUri, state });
  },

  async exchange(cfg, { code, redirectUri }) {
    const t = await tokenRequest(cfg, { code, grant_type: 'authorization_code', redirect_uri: redirectUri });
    const scopes = t.scopes.length ? t.scopes : TIKTOK_SCOPES;
    const missing = REQUIRED_SCOPES.filter((s) => !scopes.includes(s));
    if (missing.length) throw new ProviderError('permanent', `TikTok did not grant: ${missing.join(', ')}. Add the Content Posting API (Direct Post) to your TikTok app, connect again and approve every permission.`);
    if (!t.refresh_token) throw new ProviderError('permanent', 'TikTok did not return a refresh token. Connect again.');
    const u = await userInfo(cfg, t.access_token, scopes);
    const openId = String(u.open_id || t.open_id || '');
    if (!openId) throw new ProviderError('permanent', 'TikTok did not return the account id (open_id).');
    return [{
      external_id: openId, name: u.display_name || u.username || 'TikTok account', username: u.username || '', picture: u.avatar_url || '',
      access_token: t.access_token, refresh_token: t.refresh_token, token_expires_at: t.token_expires_at,
      meta: { scopes, has_refresh: true, refresh_expires_at: t.refresh_expires_at, verified: !!u.is_verified },
    }];
  },

  /** TikTok rotates refresh tokens: the new one replaces the old (integrations.refresh is single-flight per account). */
  async refresh(cfg, integration) {
    if (!integration.refresh_token) throw new ProviderError('auth', 'No TikTok refresh token stored; reconnect the TikTok account.');
    const t = await tokenRequest(cfg, { grant_type: 'refresh_token', refresh_token: integration.refresh_token });
    return { access_token: t.access_token, refresh_token: t.refresh_token || integration.refresh_token, token_expires_at: t.token_expires_at };
  },

  async healthCheck(ctx) {
    const u = await userInfo(ctx.cfg, ctx.token, ['user.info.basic']);
    if (u.open_id && String(u.open_id) !== String(ctx.integration.external_id)) throw new ProviderError('disconnect', 'The TikTok login now belongs to a different account; reconnect.');
  },

  /** What this creator may post right now (TikTok requires showing it before every post). */
  async creatorInfo(ctx) {
    const d = await tt(ctx.token, api(ctx.cfg, '/v2/post/publish/creator_info/query/'));
    return {
      nickname: d.creator_nickname || '', username: d.creator_username || '', avatar_url: d.creator_avatar_url || '',
      privacy_level_options: Array.isArray(d.privacy_level_options) ? d.privacy_level_options : [],
      comment_disabled: !!d.comment_disabled, duet_disabled: !!d.duet_disabled, stitch_disabled: !!d.stitch_disabled,
      max_video_post_duration_sec: Number(d.max_video_post_duration_sec) || null,
    };
  },

  // ---- publishing ------------------------------------------------------------------------------
  async publishStart(ctx) {
    const media = ctx.post.media || [];
    const s = ctx.post.settings || {};
    const kind = media.some((m) => m.kind === 'video') ? 'video' : 'photo';
    const draft = s.mode === 'draft';
    const scopes = granted(ctx.integration);
    if (draft && !scopes.includes('video.upload')) throw new ProviderError('auth', 'Sending drafts needs the video.upload permission: add it to your TikTok app and reconnect TikTok.');
    if (!draft) {
      // Check what the creator may post now (TikTok can refuse posting for a while: spam risk, caps).
      const info = await tiktok.creatorInfo(ctx);
      if (!info.privacy_level_options.includes(s.privacy_level)) {
        throw new ProviderError('permanent', `"Who can view" is ${TIKTOK_PRIVACY[s.privacy_level] || s.privacy_level || 'not set'}, but TikTok offers ${info.privacy_level_options.map((p) => TIKTOK_PRIVACY[p] || p).join(', ') || 'nothing'} for this account right now.`);
      }
      const v = media.find((m) => m.kind === 'video');
      if (v?.duration && info.max_video_post_duration_sec && v.duration > info.max_video_post_duration_sec + 0.5) {
        throw new ProviderError('permanent', `This account can post videos up to ${info.max_video_post_duration_sec} seconds on TikTok (the video is ${Math.round(v.duration)} s).`);
      }
    }
    return { status: 'pending', delayMs: 0, data: { stage: 'init', kind, draft, publish_id: null, upload_url: null, size: 0, chunk: 0, count: 0, idx: 0, sent: 0, polls: 0, post_id: null, done: null } };
  },

  async publishCheck(ctx, data) {
    if (data.stage !== 'poll') return { status: 'ready', data };
    const d = await statusOf(ctx, data.publish_id);
    const out = { ...data, polls: data.polls + 1 };
    if (d.status === 'FAILED') {
      const why = FAIL_REASONS[d.fail_reason] || d.fail_reason || 'publishing failed';
      throw new ProviderError(d.fail_reason === 'auth_removed' ? 'disconnect' : 'permanent', `TikTok could not publish the post: ${why}.`);
    }
    if (d.status === 'SEND_TO_USER_INBOX') return { status: 'ready', data: { ...out, stage: 'done', done: 'inbox' } };
    if (d.status === 'PUBLISH_COMPLETE') {
      const id = d.post_id;
      // Public posts get their id after moderation; give it a few polls, never block the post on it.
      const priv = ctx.post.settings?.privacy_level === 'SELF_ONLY';
      if (!id && !priv && (out.waitedForId || 0) < 3) return { status: 'pending', delayMs: wait(ctx, 10000), data: { ...out, waitedForId: (out.waitedForId || 0) + 1 } };
      return { status: 'ready', data: { ...out, stage: 'done', done: 'published', post_id: id ? String(id) : null } };
    }
    // PROCESSING_UPLOAD / PROCESSING_DOWNLOAD (or anything new): keep polling (status API: 30 requests/min).
    return { status: 'pending', delayMs: wait(ctx, Math.min(30000, 5000 + out.polls * 1000)), data: out };
  },

  async publishFinalize(ctx, data) {
    const { cfg } = ctx;
    const out = { ...data };
    const s = ctx.post.settings || {};
    const media = ctx.post.media || [];

    if (out.stage === 'init' && out.kind === 'photo') {
      const images = media.filter((m) => m.kind === 'image');
      const body = {
        media_type: 'PHOTO',
        post_mode: out.draft ? 'MEDIA_UPLOAD' : 'DIRECT_POST',
        post_info: postInfo(ctx, 'photo'),
        source_info: { source: 'PULL_FROM_URL', photo_cover_index: 0, photo_images: images.map((m) => ctx.mediaUrl(m)) },
      };
      if (out.draft) body.post_info = { title: body.post_info.title, description: body.post_info.description };
      if (s.is_aigc) body.is_aigc = true;
      const label = out.draft ? 'sending the photos to the TikTok inbox' : 'creating the TikTok photo post';
      await ctx.irreversible(label);
      const d = await tt(ctx.token, api(cfg, '/v2/post/publish/content/init/'), { body, irreversible: true, label });
      if (!d.publish_id) throw new ProviderError('permanent', 'TikTok did not return a publish id.');
      return { status: 'pending', delayMs: wait(ctx, 5000), data: { ...out, stage: 'poll', publish_id: d.publish_id } };
    }

    if (out.stage === 'init') {
      const v = media.find((m) => m.kind === 'video');
      const size = ctx.mediaSize(v);
      const plan = chunkPlan(size, cfg.tiktokChunkBytes);
      const source_info = { source: 'FILE_UPLOAD', video_size: size, chunk_size: plan.chunk, total_chunk_count: plan.count };
      const path = out.draft ? '/v2/post/publish/inbox/video/init/' : '/v2/post/publish/video/init/';
      // Nothing goes live until the last chunk arrives, so init is safe to repeat.
      const d = await tt(ctx.token, api(cfg, path), { body: out.draft ? { source_info } : { post_info: postInfo(ctx, 'video'), source_info } });
      if (!d.publish_id || !d.upload_url) throw new ProviderError('transient', 'TikTok did not return an upload URL.');
      Object.assign(out, { stage: 'upload', publish_id: d.publish_id, upload_url: d.upload_url, upload_started: Date.now(), size, chunk: plan.chunk, count: plan.count, idx: 0, sent: 0 });
      // Persist the publish id before any bytes go out, so recover() can ask TikTok about this upload later.
      return { status: 'pending', delayMs: 0, data: out };
    }

    if (out.stage === 'upload') {
      const v = media.find((m) => m.kind === 'video');
      // upload_url is valid for one hour: start over with a new init well before that.
      if (Date.now() - (out.upload_started || 0) > 50 * 60000) return { status: 'pending', delayMs: 0, data: { ...out, stage: 'init', publish_id: null, upload_url: null } };
      const started = Date.now();
      while (out.idx < out.count) {
        if (ctx.budgetLow?.() || Date.now() - started > (cfg.scheduler?.stepBudgetMs ?? 240000)) return { status: 'pending', delayMs: 0, data: out };
        const last = out.idx === out.count - 1;
        const first = out.sent;
        const end = last ? out.size - 1 : first + out.chunk - 1;
        const bytes = await new Response(await ctx.openMedia(v, first, end)).arrayBuffer();
        const label = last ? 'uploading the last part of the video to TikTok' : 'uploading the video to TikTok';
        if (last && !out.draft) await ctx.irreversible(label); // the last chunk starts publishing
        try {
          await request(out.upload_url, {
            method: 'PUT', body: bytes, classifier: classifyTikTok, irreversible: last && !out.draft, label, timeoutMs: Math.max(cfg.fetchTimeoutMs || 120000, 300000),
            headers: { 'content-type': v.mime === 'video/quicktime' ? 'video/quicktime' : v.mime === 'video/webm' ? 'video/webm' : 'video/mp4', 'content-range': `bytes ${first}-${end}/${out.size}` },
          });
        } catch (e) {
          // 403 = upload URL expired, 416 = TikTok has a different offset: start this upload over.
          if (e.status === 403 || e.status === 416 || e.status === 404) return { status: 'pending', delayMs: 0, data: { ...out, stage: 'init', publish_id: null, upload_url: null } };
          throw e;
        }
        out.sent = end + 1;
        out.idx++;
        await ctx.heartbeat?.();
      }
      return { status: 'pending', delayMs: wait(ctx, 5000), data: { ...out, stage: 'poll', upload_url: null } };
    }

    if (out.stage === 'poll') return { status: 'pending', delayMs: wait(ctx, 5000), data: out };

    if (out.stage === 'done') {
      const priv = s.privacy_level === 'SELF_ONLY';
      if (out.done === 'inbox') {
        return { status: 'completed', externalId: out.publish_id, url: profileUrl(ctx), warning: 'Sent to the TikTok inbox as a draft: open TikTok on the phone (notifications) to edit and post it.' };
      }
      if (out.post_id) {
        return { status: 'completed', externalId: out.post_id, url: `${profileUrl(ctx)}/${out.kind === 'photo' ? 'photo' : 'video'}/${out.post_id}`, warning: priv ? 'Posted as "Only me" (private).' : undefined };
      }
      return {
        status: 'completed', externalId: out.publish_id, url: profileUrl(ctx),
        warning: priv ? 'Posted as "Only me" (private): TikTok gives no link for private posts.' : 'Published; TikTok has not shared the post link yet (it may still be in review). It can take a few minutes to show on the profile.',
      };
    }
    return { status: 'ready', data: out };
  },

  /** After a lost response on the last chunk / photo init: ask TikTok about the upload before anything else. */
  async recover(ctx, data) {
    if (!data?.publish_id) return null; // photo init without an answer: TikTok cannot be asked
    let d;
    try {
      d = await statusOf(ctx, data.publish_id);
    } catch (e) {
      if (e.code === 'invalid_publish_id') return { status: 'ready', data: { ...data, stage: 'init', publish_id: null, upload_url: null } };
      throw e;
    }
    if (d.status === 'PROCESSING_UPLOAD' && data.kind === 'video' && Number(d.uploaded_bytes || 0) < data.size) {
      // The last chunk never arrived, so nothing was published: upload again from the start.
      return { status: 'ready', data: { ...data, stage: 'init', publish_id: null, upload_url: null } };
    }
    return { status: 'ready', data: { ...data, stage: 'poll', upload_url: null } };
  },

  // ---- analytics ------------------------------------------------------------------------------
  async accountAnalytics(ctx) {
    const out = { daily: [], snapshot: {}, unavailable: {}, sources: {}, notices: [] };
    const scopes = granted(ctx.integration);
    if (!scopes.includes('user.info.stats')) {
      out.unavailable.followers = 'TikTok: add the user.info.stats scope to your TikTok app and reconnect';
      return out;
    }
    const u = await userInfo(ctx.cfg, ctx.token, scopes);
    if (u.follower_count !== undefined) out.snapshot.followers = Number(u.follower_count);
    if (u.following_count !== undefined) out.snapshot.following = Number(u.following_count);
    if (u.video_count !== undefined) out.snapshot.media_count = Number(u.video_count);
    // No daily series in the API: net followers come from the daily snapshots; views are summed from recent videos.
    out.derived = { net_followers: 'followers' };
    out.rollup = { post_views: 'views' };
    return out;
  },

  /** Latest public videos with their counts (video.list; private posts are not listed by TikTok). */
  async recentPosts(ctx, limit) {
    if (!granted(ctx.integration).includes('video.list')) return [];
    const fields = 'id,title,video_description,create_time,cover_image_url,share_url,view_count,like_count,comment_count,share_count';
    const d = await tt(ctx.token, api(ctx.cfg, '/v2/video/list/?') + qs({ fields }), { body: { max_count: Math.max(1, Math.min(20, limit || 20)) } });
    return (d.videos || []).map((v) => ({
      external_id: String(v.id), caption: v.video_description || v.title || '', permalink: v.share_url || `${profileUrl(ctx)}/video/${v.id}`,
      published_at: v.create_time ? Number(v.create_time) * 1000 : null, thumbnail: v.cover_image_url || '', kind: 'video', counts: v,
    }));
  },

  async postAnalytics(ctx, item) {
    const metrics = {};
    const unavailable = {};
    const put = (v) => {
      if (!v) return;
      if (v.view_count !== undefined) metrics.views = Number(v.view_count);
      if (v.like_count !== undefined) metrics.likes = Number(v.like_count);
      if (v.comment_count !== undefined) metrics.comments = Number(v.comment_count);
      if (v.share_count !== undefined) metrics.shares = Number(v.share_count);
    };
    if (item.counts) put(item.counts);
    else if (!isPublic(item.external_id)) unavailable.views = 'TikTok shares stats only for public posts';
    else if (!granted(ctx.integration).includes('video.list')) unavailable.views = 'TikTok: add the video.list scope to your TikTok app and reconnect';
    else {
      const d = await tt(ctx.token, api(ctx.cfg, '/v2/video/query/?') + qs({ fields: 'id,view_count,like_count,comment_count,share_count' }), { body: { filters: { video_ids: [String(item.external_id)] } } });
      const v = (d.videos || [])[0];
      if (v) put(v);
      else unavailable.views = 'TikTok: video not found (deleted or private)';
    }
    return { metrics, unavailable };
  },
};
