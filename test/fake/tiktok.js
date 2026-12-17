// Fake TikTok (www.tiktok.com consent, open.tiktokapis.com, upload URLs) for tests and local verification.
// Never talks to real platforms. Path prefixes: /ttwww (consent)  /ttapi (v2 API + OAuth)  /ttup (upload_url)

const MB = 1024 * 1024;
const json = (res, status, obj) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
};
const ok = (res, data) => json(res, 200, { data, error: { code: 'ok', message: '', log_id: 'fake-log' } });
const okFinal = (res, d) => {
  const { _id, ...data } = d;
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ data, error: { code: 'ok', message: '', log_id: 'fake-log' } }).replace('"@@ID@@"', String(_id)));
};
const err = (res, status, code, message = '') => json(res, status, { data: {}, error: { code, message, log_id: 'fake-log' } });

export function tiktokState() {
  return {
    tokens: new Set(), expired: new Set(), refresh: null, seq: 0, refreshCalls: 0,
    // What the fake grants at the consent screen (comma-separated, like TikTok).
    scope: 'user.info.basic,user.info.profile,user.info.stats,video.publish,video.upload,video.list',
    creator: {
      creator_avatar_url: 'https://example.invalid/tt.jpg', creator_username: 'tttest', creator_nickname: 'TT Test',
      privacy_level_options: ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'SELF_ONLY'],
      comment_disabled: false, duet_disabled: false, stitch_disabled: true, max_video_post_duration_sec: 600,
    },
    creatorError: null,     // e.g. 'spam_risk_too_many_posts' (returned at HTTP 200, like TikTok)
    unaudited: false,       // true: only SELF_ONLY is accepted (unaudited_client_can_only_post_to_private_accounts)
    verifiedPrefix: null,   // photo URLs must start with this (url_ownership_unverified otherwise); null = anything
    processingPolls: 1,     // status polls that answer PROCESSING_* before the final state
    failReason: null,       // next publish ends FAILED with this fail_reason
    hangLastChunk: false,   // drop the connection after receiving the last chunk (unknown outcome)
    publishes: {},          // publish_id -> { kind, mode, size, chunk, count, received, chunks:[], post_info, photos, polls, status, post_id }
    videos: [],             // public posts: { id, title, create_time }
  };
}

export function makeTikTokHandler(state, getBase) {
  const T = state.tiktok;

  function issue() {
    const n = ++T.seq;
    const t = { access_token: `act.tt-${n}`, refresh_token: `rft.tt-${n}`, open_id: 'tt-open-1', expires_in: 7200, refresh_expires_in: 15552000, scope: T.scope, token_type: 'Bearer' };
    T.tokens.add(t.access_token);
    T.refresh = t.refresh_token;
    return t;
  }

  async function token(req, res, body) {
    const a = state.apps.tiktok;
    // Like the real endpoint: any Content-Type other than the bare form type (e.g. with ";charset=UTF-8") is rejected, with HTTP 200.
    if (String(req.headers['content-type'] || '').trim().toLowerCase() !== 'application/x-www-form-urlencoded') return json(res, 200, { error: 'invalid_request', error_description: 'The request parameters are malformed.', log_id: 'fake' });
    if (body.client_key !== a.id || body.client_secret !== a.secret) return json(res, 401, { error: 'invalid_client', error_description: 'Client key or secret is incorrect.', log_id: 'fake' });
    if (body.grant_type === 'client_credentials') return json(res, 200, { access_token: 'clt.fake', expires_in: 7200, token_type: 'Bearer' });
    if (body.grant_type === 'authorization_code') {
      if (body.code !== 'tt-code' || !body.redirect_uri) return json(res, 400, { error: 'invalid_grant', error_description: 'Authorization code is expired.', log_id: 'fake' });
      return json(res, 200, issue());
    }
    if (body.grant_type === 'refresh_token') {
      T.refreshCalls++;
      if (body.refresh_token !== T.refresh) return json(res, 400, { error: 'invalid_grant', error_description: 'Refresh token is invalid or expired.', log_id: 'fake' });
      return json(res, 200, issue());
    }
    return json(res, 400, { error: 'unsupported_grant_type', error_description: body.grant_type, log_id: 'fake' });
  }

  function checkVideoChunks(si) {
    const size = Number(si.video_size), chunk = Number(si.chunk_size), count = Number(si.total_chunk_count);
    if (!size || !chunk || !count) return 'video_size, chunk_size and total_chunk_count are required';
    if (size < 5 * MB) return chunk === size && count === 1 ? null : 'videos under 5 MB are uploaded as one chunk';
    if (chunk > size) return 'The chunk size is invalid';
    if (chunk < 5 * MB || chunk > 64 * MB) return 'chunk_size must be 5–64 MB';
    if (count !== Math.floor(size / chunk)) return 'total_chunk_count must be floor(video_size / chunk_size)';
    if (size - chunk * (count - 1) > 128 * MB) return 'last chunk over 128 MB';
    return null;
  }

  function checkPostInfo(res, pi, { photo = false } = {}) {
    if (!pi || !pi.privacy_level) { err(res, 400, 'invalid_param', 'privacy_level is required'); return false; }
    if (typeof pi.brand_content_toggle !== 'boolean' || typeof pi.brand_organic_toggle !== 'boolean') { err(res, 400, 'invalid_param', 'brand toggles are required'); return false; }
    if (T.unaudited && pi.privacy_level !== 'SELF_ONLY') { err(res, 403, 'unaudited_client_can_only_post_to_private_accounts', 'Please review our integration guidelines'); return false; }
    if (!T.creator.privacy_level_options.includes(pi.privacy_level)) { err(res, 403, 'privacy_level_option_mismatch', 'privacy_level not in options'); return false; }
    if (pi.brand_content_toggle && pi.privacy_level === 'SELF_ONLY') { err(res, 400, 'invalid_param', 'branded content cannot be private'); return false; }
    if (photo ? String(pi.title || '').length > 90 : String(pi.title || '').length > 2200) { err(res, 400, 'invalid_param', 'title too long'); return false; }
    return true;
  }

  async function ttapi(req, res, url, q, body) {
    const path = url.pathname.slice('/ttapi'.length);
    if (path === '/v2/oauth/token/' && req.method === 'POST') return token(req, res, body);
    const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!T.tokens.has(tok) || T.expired.has(tok)) return err(res, 401, 'access_token_invalid', 'The access token is invalid or not found in the request.');
    const scopes = T.scope.split(',');

    if (path === '/v2/user/info/' && req.method === 'GET') {
      const fields = String(q.get('fields') || '').split(',');
      const all = { open_id: 'tt-open-1', union_id: 'tt-union-1', avatar_url: 'https://example.invalid/tt.jpg', display_name: 'TT Test', username: 'tttest', is_verified: false, profile_deep_link: 'https://vm.tiktok.com/x', follower_count: 1200 + T.videos.length, following_count: 33, likes_count: 9000, video_count: 7 + T.videos.length };
      const needs = { username: 'user.info.profile', is_verified: 'user.info.profile', profile_deep_link: 'user.info.profile', follower_count: 'user.info.stats', following_count: 'user.info.stats', likes_count: 'user.info.stats', video_count: 'user.info.stats' };
      for (const f of fields) if (needs[f] && !scopes.includes(needs[f])) return err(res, 401, 'scope_not_authorized', `${f} needs ${needs[f]}`);
      return ok(res, { user: Object.fromEntries(fields.filter((f) => f in all).map((f) => [f, all[f]])) });
    }
    if (path === '/v2/post/publish/creator_info/query/' && req.method === 'POST') {
      if (!scopes.includes('video.publish')) return err(res, 401, 'scope_not_authorized', 'video.publish');
      if (T.creatorError) return err(res, 200, T.creatorError, 'creator cannot post now');
      return ok(res, T.creator);
    }
    if ((path === '/v2/post/publish/video/init/' || path === '/v2/post/publish/inbox/video/init/') && req.method === 'POST') {
      const inbox = path.includes('/inbox/');
      if (!scopes.includes(inbox ? 'video.upload' : 'video.publish')) return err(res, 401, 'scope_not_authorized', 'scope');
      const si = body.source_info || {};
      if (si.source !== 'FILE_UPLOAD') return err(res, 400, 'invalid_param', 'fake supports FILE_UPLOAD only');
      const bad = checkVideoChunks(si);
      if (bad) return err(res, 400, 'invalid_param', bad);
      if (!inbox && !checkPostInfo(res, body.post_info)) return;
      const id = `v_pub_file~v2-1.${7000000000 + ++T.seq}`;
      T.publishes[id] = { kind: 'video', mode: inbox ? 'inbox' : 'direct', size: Number(si.video_size), chunk: Number(si.chunk_size), count: Number(si.total_chunk_count), received: 0, chunks: [], post_info: body.post_info || null, polls: 0, status: 'PROCESSING_UPLOAD' };
      return ok(res, { publish_id: id, upload_url: `${getBase()}/ttup/${encodeURIComponent(id)}?upload_token=fake` });
    }
    if (path === '/v2/post/publish/content/init/' && req.method === 'POST') {
      const inbox = body.post_mode === 'MEDIA_UPLOAD';
      if (body.media_type !== 'PHOTO' || !['DIRECT_POST', 'MEDIA_UPLOAD'].includes(body.post_mode)) return err(res, 400, 'invalid_param', 'media_type/post_mode');
      const si = body.source_info || {};
      const imgs = si.photo_images || [];
      if (si.source !== 'PULL_FROM_URL' || !imgs.length || imgs.length > 35 || !Number.isInteger(si.photo_cover_index)) return err(res, 400, 'invalid_param', 'photo source_info');
      if (T.verifiedPrefix && imgs.some((u) => !u.startsWith(T.verifiedPrefix))) return err(res, 403, 'url_ownership_unverified', 'verify the domain');
      if (!inbox && !checkPostInfo(res, body.post_info, { photo: true })) return;
      const id = `p_pub_url~v2.${8000000000 + ++T.seq}`;
      // TikTok pulls the photos: the fake downloads them to prove PUBLIC_URL serves them.
      let fetched = true;
      for (const u of imgs) { try { const r = await fetch(u, { signal: AbortSignal.timeout(5000) }); await r.arrayBuffer(); if (!r.ok) fetched = false; } catch { fetched = false; } }
      T.publishes[id] = { kind: 'photo', mode: inbox ? 'inbox' : 'direct', photos: imgs, post_info: body.post_info, is_aigc: !!body.is_aigc, polls: 0, status: 'PROCESSING_DOWNLOAD', pullFailed: !fetched };
      return ok(res, { publish_id: id });
    }
    if (path === '/v2/post/publish/status/fetch/' && req.method === 'POST') {
      const p = T.publishes[body.publish_id];
      if (!p) return err(res, 400, 'invalid_publish_id', 'unknown publish_id');
      if (p.kind === 'video' && p.received < p.size) return ok(res, { status: 'PROCESSING_UPLOAD', uploaded_bytes: p.received });
      p.polls++;
      if (p.status === 'PUBLISH_COMPLETE' || p.status === 'SEND_TO_USER_INBOX' || p.status === 'FAILED') return okFinal(res, final(p));
      if (p.polls <= T.processingPolls) return ok(res, { status: p.kind === 'photo' ? 'PROCESSING_DOWNLOAD' : 'PROCESSING_UPLOAD', uploaded_bytes: p.received || 0 });
      if (p.pullFailed) { p.status = 'FAILED'; p.fail_reason = 'photo_pull_failed'; return okFinal(res, final(p)); }
      if (T.failReason) { p.status = 'FAILED'; p.fail_reason = T.failReason; T.failReason = null; return okFinal(res, final(p)); }
      if (p.mode === 'inbox') p.status = 'SEND_TO_USER_INBOX';
      else {
        p.status = 'PUBLISH_COMPLETE';
        if (p.post_info.privacy_level !== 'SELF_ONLY') {
          p.post_id = 7400000000000000000n + BigInt(++T.seq);
          T.videos.unshift({ id: String(p.post_id), title: p.post_info.title || p.post_info.description || '', create_time: Math.floor(Date.now() / 1000) });
        }
      }
      state.published.push({ platform: 'tiktok', kind: p.kind, mode: p.mode, id: body.publish_id, data: p });
      return okFinal(res, final(p));
    }
    if (path === '/v2/video/list/' && req.method === 'POST') {
      if (!scopes.includes('video.list')) return err(res, 401, 'scope_not_authorized', 'video.list');
      const old = { id: '7300000000000000001', title: 'Older video', video_description: 'Older video', create_time: Math.floor(Date.now() / 1000) - 5 * 86400 };
      const videos = [...T.videos, old].slice(0, Number(body.max_count) || 10).map((v, i) => ({ ...v, cover_image_url: 'https://example.invalid/c.jpg', share_url: `https://www.tiktok.com/@tttest/video/${v.id}`, view_count: 1000 + i, like_count: 50, comment_count: 4, share_count: 2 }));
      return ok(res, { videos, cursor: 0, has_more: false });
    }
    if (path === '/v2/video/query/' && req.method === 'POST') {
      const ids = body.filters?.video_ids || [];
      return ok(res, { videos: ids.filter((id) => /^\d+$/.test(id)).map((id) => ({ id, view_count: 321, like_count: 12, comment_count: 3, share_count: 1 })) });
    }
    return err(res, 404, 'not_found', `fake: unknown TikTok route ${path}`);
  }

  /** Status answer. Post ids are int64 JSON numbers, as TikTok sends them (beyond Number precision). */
  function final(p) {
    return { status: p.status, ...(p.fail_reason ? { fail_reason: p.fail_reason } : {}), publicaly_available_post_id: p.post_id ? ['@@ID@@'] : [], uploaded_bytes: p.received || 0, _id: p.post_id };
  }

  async function ttup(req, res, url, buf) {
    const id = decodeURIComponent(url.pathname.slice('/ttup/'.length));
    const p = T.publishes[id];
    if (!p || req.method !== 'PUT') { res.writeHead(404); return res.end(); }
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(req.headers['content-range'] || ''));
    if (!m || Number(m[3]) !== p.size || Number(m[2]) - Number(m[1]) + 1 !== buf.length) { res.writeHead(400); return res.end(); }
    if (Number(m[1]) !== p.received) { res.writeHead(416, { 'content-range': `bytes 0-${p.received - 1}/${p.size}` }); return res.end(); }
    if (!/^video\/(mp4|quicktime|webm)$/.test(String(req.headers['content-type'] || ''))) { res.writeHead(400); return res.end(); }
    const last = p.chunks.length === p.count - 1;
    if (!last && buf.length !== p.chunk) { res.writeHead(400); return res.end(); }
    p.chunks.push(buf.length);
    p.received += buf.length;
    if (last && p.received !== p.size) { res.writeHead(400); return res.end(); }
    if (last && T.hangLastChunk) { T.hangLastChunk = false; req.socket.destroy(); return; } // received, but the answer is lost
    res.writeHead(last ? 201 : 206, { 'content-range': `bytes 0-${p.received - 1}/${p.size}` });
    return res.end();
  }

  return async function handle(seg, req, res, url, q, body, buf) {
    if (seg === 'ttwww') {
      const loc = new URL(q.get('redirect_uri'));
      loc.searchParams.set('code', 'tt-code');
      loc.searchParams.set('scopes', T.scope);
      loc.searchParams.set('state', q.get('state'));
      res.writeHead(302, { location: loc.toString() });
      res.end();
      return true;
    }
    if (seg === 'ttapi') { await ttapi(req, res, url, q, body); return true; }
    if (seg === 'ttup') { await ttup(req, res, url, buf); return true; }
    return false;
  };
}
