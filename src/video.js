// Video plans: the JSON shape Claude fills in, its clean-up, and the ASS subtitle script that the Node
// renderer (src/node/render.js) burns onto a solid background with ffmpeg + libass. Portable, no I/O.
//
// A plan is a short vertical video (1080x1920) made of scenes. Each scene has a layout that decides how
// its text is placed and animated; Claude picks the layouts, the words, the timing and the colours, one
// keyword per scene and an intensity (1 restrained … 5 hyper) that sets animation speed and emphasis.
// Timing and intensity rules come from the motion-video-director skill (skills/motion-video-director).

export const W = 1080;
export const H = 1920;
export const LAYOUTS = ['title', 'statement', 'stat', 'list', 'quote', 'cta'];
export const MAX_SECONDS = 60;

const s = (description) => ({ type: 'string', description });
export const PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'hook', 'intensity', 'palette', 'scenes', 'captions', 'rationale'],
  properties: {
    title: s('Working title, 3–9 words. Also used as the YouTube title.'),
    intensity: { type: 'integer', enum: [1, 2, 3, 4, 5], description: 'Editing intensity from the video type: 1 restrained (corporate, finance, health), 2 clarity-first (SaaS, product), 3 medium (educational), 4 high (social ads), 5 hyper (showcase, hooks).' },
    hook: s('The promise of the first 2 seconds, in one sentence.'),
    palette: {
      type: 'object', additionalProperties: false, required: ['background', 'surface', 'text', 'accent'],
      properties: { background: s('Hex colour, e.g. #101014'), surface: s('Second background hex colour for alternate scenes'), text: s('Hex colour with strong contrast on both backgrounds'), accent: s('Hex accent colour for numbers, highlights and the progress bar') },
    },
    scenes: {
      type: 'array',
      description: '4 to 9 scenes, 2 to 8 seconds each, 15 to 45 seconds in total.',
      items: {
        type: 'object', additionalProperties: false, required: ['layout', 'heading', 'keyword', 'body', 'items', 'seconds'],
        properties: {
          layout: { type: 'string', enum: LAYOUTS, description: 'title: big opening line. statement: one idea. stat: a number in heading, what it means in body. list: up to 3 short items revealed one by one. quote: a line in heading, who said it in body. cta: closing line.' },
          heading: s('Main text, at most 60 characters (stat: just the number, e.g. "73%").'),
          keyword: s('One word copied exactly from the heading that carries the idea; shown in the accent colour. Empty string for none (and for stat scenes).'),
          body: s('Supporting text, at most 110 characters. Empty string if none.'),
          items: { type: 'array', items: { type: 'string' }, description: 'list layout only: up to 3 items of at most 40 characters. Empty array otherwise.' },
          seconds: { type: 'number', description: 'How long the scene stays on screen, 2 to 8. At least 0.3 s per word on screen plus 0.5 s; the CTA at least 2.5 s.' },
        },
      },
    },
    captions: {
      type: 'object', additionalProperties: false,
      required: ['youtube_title', 'youtube_description', 'youtube_tags', 'instagram', 'facebook', 'linkedin', 'x'],
      properties: {
        youtube_title: s('At most 90 characters, no < or >.'),
        youtube_description: s('2–4 short paragraphs, hashtags at the end, include #Shorts.'),
        youtube_tags: { type: 'array', items: { type: 'string' }, description: 'Up to 8 tags.' },
        instagram: s('Caption, hook first, at most 5 hashtags at the end.'),
        facebook: s('Caption for a Facebook Reel.'),
        linkedin: s('Professional framing, short paragraphs, at most 3 hashtags.'),
        x: s('At most 260 characters including hashtags.'),
      },
    },
    rationale: s('Two sentences for the reviewer: why this topic and angle, and what you learned from earlier videos.'),
  },
};

const HEX = /^#?([0-9a-f]{6})$/i;
const hex = (v, d) => { const m = HEX.exec(String(v || '').trim()); return m ? `#${m[1].toLowerCase()}` : d; };
const clip = (v, n) => { const t = String(v ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
const lum = (h) => { const n = parseInt(h.slice(1), 16); const c = [n >> 16, (n >> 8) & 255, n & 255].map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
const words = (t) => String(t || '').split(/\s+/).filter(Boolean).length;
const bare = (w) => String(w || '').toLowerCase().replace(/[^\p{L}\p{N}%$€£]+/gu, '');
/** Seconds a viewer needs to read a scene: 0.3 s per word + 0.5 s (motion-video-director §3). */
export const readSeconds = (sc) => 0.3 * (words(sc.heading) + words(sc.body) + sc.items.reduce((n, i) => n + words(i), 0)) + 0.5;
export const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

/** Clamp and repair whatever came back so the renderer can rely on it. Throws when nothing usable is left. */
export function normalizePlan(p) {
  if (!p || typeof p !== 'object') throw new Error('Empty plan.');
  const pal = p.palette || {};
  const background = hex(pal.background, '#101014');
  const surface = hex(pal.surface, background);
  let text = hex(pal.text, '#f5f5f7');
  if (Math.min(contrast(text, background), contrast(text, surface)) < 4.5) text = lum(background) > 0.4 ? '#111111' : '#f5f5f7';
  const accent = hex(pal.accent, '#8b5cf6');
  const intensity = Math.min(5, Math.max(1, Math.round(Number(p.intensity)) || 3));
  let scenes = (Array.isArray(p.scenes) ? p.scenes : []).filter((x) => x && LAYOUTS.includes(x.layout) && String(x.heading || '').trim()).slice(0, 9).map((x) => {
    const heading = clip(x.heading, x.layout === 'stat' ? 12 : 60);
    // The keyword must be one word of the heading, or the renderer has nothing to highlight.
    const kw = bare(String(x.keyword || '').split(/\s+/)[0]);
    const keyword = x.layout !== 'stat' && kw && heading.split(/\s+/).some((w) => bare(w) === kw) ? kw : '';
    const sc = { layout: x.layout, heading, keyword, body: clip(x.body, 110), items: x.layout === 'list' ? (Array.isArray(x.items) ? x.items : []).map((i) => clip(i, 40)).filter(Boolean).slice(0, 3) : [] };
    const min = Math.max(readSeconds(sc), x.layout === 'cta' ? 2.5 : 2);
    return { ...sc, seconds: Math.round(Math.min(8, Math.max(min, Number(x.seconds) || 4)) * 10) / 10 };
  });
  if (!scenes.length) throw new Error('The plan has no usable scenes.');
  let total = scenes.reduce((n, x) => n + x.seconds, 0);
  if (total > MAX_SECONDS) { const k = MAX_SECONDS / total; scenes = scenes.map((x) => ({ ...x, seconds: Math.max(2, Math.floor(x.seconds * k * 10) / 10) })); total = scenes.reduce((n, x) => n + x.seconds, 0); }
  const c = p.captions || {};
  const title = clip(p.title, 90) || clip(scenes[0].heading, 90);
  return {
    title, hook: clip(p.hook, 200), intensity, palette: { background, surface, text, accent }, scenes, seconds: Math.round(total * 10) / 10,
    captions: {
      youtube_title: clip(String(c.youtube_title || title).replace(/[<>]/g, ''), 90),
      youtube_description: String(c.youtube_description || '').slice(0, 4500),
      youtube_tags: (Array.isArray(c.youtube_tags) ? c.youtube_tags : []).map((t) => clip(String(t).replace(/[<>,]/g, ''), 30)).filter(Boolean).slice(0, 8),
      instagram: String(c.instagram || '').slice(0, 2100),
      facebook: String(c.facebook || c.instagram || '').slice(0, 5000),
      linkedin: String(c.linkedin || '').slice(0, 2900),
      x: clip(c.x || title, 275),
    },
    rationale: clip(p.rationale, 600),
  };
}

// ---------------------------------------------------------------- ASS script

/** "#rrggbb" → ASS "&HAABBGGRR" (alpha 00 = opaque). */
export function assColor(h, alpha = 0) {
  const m = HEX.exec(h) || [0, 'ffffff'];
  const [r, g, b] = [m[1].slice(0, 2), m[1].slice(2, 4), m[1].slice(4, 6)];
  return `&H${alpha.toString(16).padStart(2, '0').toUpperCase()}${b}${g}${r}`.toUpperCase();
}
const ts = (sec) => { const cs = Math.max(0, Math.round(sec * 100)); const h = Math.floor(cs / 360000), m = Math.floor(cs / 6000) % 60, s2 = Math.floor(cs / 100) % 60; return `${h}:${String(m).padStart(2, '0')}:${String(s2).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`; };
// Override blocks start with "{" and "\" starts a tag inside them; keep viewer text out of both.
const assText = (t) => String(t).replace(/\\/g, '/').replace(/[{}]/g, (c) => (c === '{' ? '(' : ')')).replace(/\r?\n/g, ' ');

/** Greedy word wrap by an estimated character budget (libass wraps too, but we want balanced lines). */
export function wrap(text, size, width = W - 180) {
  const max = Math.max(8, Math.floor(width / (size * 0.56)));
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (!cur) cur = w;
    else if ((`${cur} ${w}`).length <= max) cur += ` ${w}`;
    else { lines.push(cur); cur = w; }
  }
  if (cur) lines.push(cur);
  return lines;
}
const join = (lines) => lines.map(assText).join('\\N');
const rect = (x, y, w, h) => `m ${x} ${y} l ${x + w} ${y} ${x + w} ${y + h} ${x} ${y + h}`;

/**
 * The full ASS script for a normalized plan. Backgrounds, a drifting accent shape, the text of every
 * scene with fade/slide-in animations, and a progress bar along the bottom.
 */
export function buildAss(plan, { font = 'DejaVu Sans' } = {}) {
  const { palette: P } = plan;
  const fontName = String(font).replace(/[,\r\n]/g, ' ');
  const style = (name, size, bold, color, align = 5, outline = 0) => `Style: ${name},${fontName},${size},${assColor(color)},${assColor(color)},${assColor('#000000')},${assColor('#000000', 255)},${bold ? -1 : 0},0,0,0,100,100,0,0,1,${outline},0,${align},90,90,120,1`;
  const head = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${W}`, `PlayResY: ${H}`, 'WrapStyle: 2', 'ScaledBorderAndShadow: yes', 'YCbCr Matrix: TV.709', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    style('Shape', 10, false, P.text, 7),
    style('Head', 104, true, P.text),
    style('Huge', 280, true, P.accent),
    style('Body', 54, false, P.text),
    style('Item', 66, true, P.text, 4),
    style('Small', 38, true, P.accent),
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  const ev = [];
  const dlg = (layer, a, b, st, text) => ev.push(`Dialogue: ${layer},${ts(a)},${ts(b)},${st},,0,0,0,,${text}`);
  const total = plan.scenes.reduce((n, x) => n + x.seconds, 0);
  // Intensity sets the motion language: entrance length, travel and fade (skill §4/§7: 200–500 ms
  // entrances, exits faster than entrances), and how loud the keyword is.
  const lvl = Math.min(5, Math.max(1, plan.intensity || 3));
  const MOVE = [520, 420, 320, 240, 180][lvl - 1], FADE = [400, 320, 260, 180, 120][lvl - 1], TRAVEL = [40, 50, 70, 90, 110][lvl - 1];
  const kwScale = [100, 100, 108, 116, 124][lvl - 1];
  const discAlpha = ['&HE6&', '&HDC&', '&HC8&', '&HB4&', '&HA0&'][lvl - 1];
  // Heading lines with the scene's keyword in the accent colour. From intensity 3 it is larger; from 4 it
  // lands with a punch-in (starts bigger, settles) as the heading arrives.
  const kwTags = kwScale === 100 ? '' : lvl >= 4 ? `\\fscx${kwScale + 24}\\fscy${kwScale + 24}\\t(0,${MOVE + 120},\\fscx${kwScale}\\fscy${kwScale})` : `\\fscx${kwScale}\\fscy${kwScale}`;
  const hl = (lines, kw) => lines.map((line) => line.split(' ').map((w) => (kw && bare(w) === kw
    ? `{\\1c${assColor(P.accent)}${kwTags}}${assText(w)}{\\1c${assColor(P.text)}\\fscx100\\fscy100}`
    : assText(w))).join(' ')).join('\\N');
  let t = 0;
  plan.scenes.forEach((sc, i) => {
    const a = t, b = t + sc.seconds;
    t = b;
    const last = i === plan.scenes.length - 1;
    // The background colour of each scene comes from ffmpeg (sceneBackgrounds); full-screen shapes in
    // libass are expensive per frame. A large accent disc sits behind the text, alternating sides.
    const side = i % 2 ? 1 : -1;
    const cx = W / 2 + side * 420, cy = i % 3 === 0 ? 420 : 1520;
    dlg(1, a, b, 'Shape', `{\\an7\\bord0\\shad0\\1c${assColor(P.accent)}\\1a${discAlpha}\\pos(${cx - 300},${cy - 300})\\fad(400,0)\\p1}m 300 0 b 466 0 600 134 600 300 b 600 466 466 600 300 600 b 134 600 0 466 0 300 b 0 134 134 0 300 0{\\p0}`);
    // Scene counter, top left.
    dlg(3, a, b, 'Small', `{\\an7\\pos(90,140)\\fad(200,0)}${String(i + 1).padStart(2, '0')} / ${String(plan.scenes.length).padStart(2, '0')}`);
    const fadeOut = last ? 400 : 120;
    const inMove = (x, y, dy = TRAVEL) => `\\move(${x},${y + dy},${x},${y},0,${MOVE})\\fad(${FADE},${fadeOut})`;
    if (sc.layout === 'stat') {
      dlg(4, a, b, 'Huge', `{\\an5${inMove(W / 2, 820, 0)}\\fscx70\\fscy70\\t(0,360,\\fscx100\\fscy100)}${assText(sc.heading)}`);
      if (sc.body) dlg(4, a + 0.35, b, 'Body', `{\\an8${inMove(W / 2, 1060)}}${join(wrap(sc.body, 54))}`);
    } else if (sc.layout === 'list') {
      const lines = wrap(sc.heading, 84);
      dlg(4, a, b, 'Head', `{\\an1\\fs84${inMove(90, 560 + (lines.length - 1) * 10)}}${hl(lines, sc.keyword)}`);
      const step = Math.min(1.1, Math.max(0.5, (sc.seconds - 1) / Math.max(1, sc.items.length + 1)));
      sc.items.forEach((it, k) => {
        const y = 760 + k * 230;
        const at = a + 0.5 + k * step;
        dlg(4, at, b, 'Item', `{\\an4\\pos(90,${y})\\fad(200,${fadeOut})\\1c${assColor(P.accent)}}${k + 1}`);
        dlg(4, at, b, 'Item', `{\\an4\\move(220,${y},180,${y},0,260)\\fad(200,${fadeOut})}${join(wrap(it, 66, W - 300))}`);
      });
    } else if (sc.layout === 'quote') {
      dlg(4, a, b, 'Huge', `{\\an7\\pos(70,330)\\fad(300,${fadeOut})\\1a&H40&}“`);
      dlg(4, a + 0.1, b, 'Head', `{\\an4\\fs88${inMove(90, 900)}}${hl(wrap(sc.heading, 88), sc.keyword)}`);
      if (sc.body) dlg(4, a + 0.5, b, 'Small', `{\\an4\\fs46${inMove(90, 1300, 40)}}— ${assText(sc.body)}`);
    } else {
      // title / statement / cta: big centred heading, body below. The heading builds word by word on title.
      const size = sc.layout === 'title' ? 112 : sc.layout === 'cta' ? 96 : 98;
      const lines = wrap(sc.heading, size);
      const y = 880 - (lines.length - 1) * size * 0.55;
      if (sc.layout === 'title') {
        // Karaoke fill: words light up in the accent colour one after another.
        const words = lines.join(' \n ').split(' ');
        const per = Math.max(8, Math.round(Math.min(90, (sc.seconds * 100 * 0.6) / Math.max(1, words.length))));
        const k = words.map((w) => (w === '\n' ? '\\N' : `{\\kf${per}}${assText(w)} `)).join('');
        dlg(4, a, b, 'Head', `{\\an5\\fs${size}${inMove(W / 2, y)}\\1c${assColor(P.accent)}\\2c${assColor(P.text)}}${k.trim()}`);
      } else {
        dlg(4, a, b, 'Head', `{\\an5\\fs${size}${inMove(W / 2, y)}}${hl(lines, sc.keyword)}`);
      }
      if (sc.body) dlg(4, a + 0.4, b, 'Body', `{\\an8${inMove(W / 2, y + lines.length * size * 0.62 + 70)}}${join(wrap(sc.body, 54))}`);
      if (sc.layout === 'cta') dlg(4, a + 0.6, b, 'Shape', `{\\an7\\bord0\\shad0\\1c${assColor(P.accent)}\\move(${W / 2 - 60},${y + lines.length * size * 0.62 + 30},${W / 2 - 60},${y + lines.length * size * 0.62 + 10},0,300)\\fad(200,${fadeOut})\\p1}${rect(0, 0, 120, 10)}{\\p0}`);
    }
  });
  // Progress bar: a full-width bar whose clip rectangle grows over the whole video.
  dlg(6, 0, total, 'Shape', `{\\an7\\pos(0,0)\\bord0\\shad0\\1c${assColor(P.text)}\\1a&HB4&\\p1}${rect(0, H - 14, W, 14)}{\\p0}`);
  dlg(7, 0, total, 'Shape', `{\\an7\\pos(0,0)\\bord0\\shad0\\1c${assColor(P.accent)}\\clip(0,${H - 14},1,${H})\\t(0,${Math.round(total * 1000)},\\clip(0,${H - 14},${W},${H}))\\p1}${rect(0, H - 14, W, 14)}{\\p0}`);
  return `${head.join('\n')}\n${ev.join('\n')}\n`;
}

/** Background colour and length of every scene, in order (the renderer turns these into colour clips). */
export const sceneBackgrounds = (plan) => plan.scenes.map((sc, i) => ({ color: i % 2 ? plan.palette.surface : plan.palette.background, seconds: sc.seconds }));
