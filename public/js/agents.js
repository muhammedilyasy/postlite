// Video agents: list, videos waiting for review, agent detail with run history, create/edit dialog.
import { h, mount, api, state, toast, icon, modal, confirmDialog, avatar, PROVIDER_META, fmtDateTime, relTime } from './core.js';
import { pageHeader, emptyState, skeleton, section, idChip } from './ui.js';
import { mediaVisual } from './media.js';

const RUN_LABEL = { planning: ['s-publishing', 'Planning'], rendering: ['s-publishing', 'Rendering'], review: ['s-pending_approval', 'Awaiting review'], approved: ['s-scheduled', 'Approved'], rejected: ['s-draft', 'Rejected'], failed: ['s-failed', 'Failed'] };
const REVIEW_LABEL = { required: 'You review every video', auto_after: 'Auto-approved if not reviewed', none: 'Publishes without review' };
const runBadge = (s) => { const [c, l] = RUN_LABEL[s] || ['s-draft', s]; return h('span', { class: `status ${c}` }, h('i', { class: 'sd', 'aria-hidden': 'true' }), l); };
const money = (n) => `$${(Number(n) || 0).toFixed(2)}`;
const cadence = (a) => `${a.per_week} video${a.per_week > 1 ? 's' : ''} a week`;
const accountOf = (id) => state.accounts.find((x) => x.id === id);

function readiness(ready) {
  if (ready.claude && ready.render) return null;
  return h('div', { class: 'notice warn' }, icon('alert', 16), h('span', {},
    !ready.claude ? 'Agents need a Claude API key: set ANTHROPIC_API_KEY on the server and restart. ' : '',
    !ready.render ? 'Rendering videos needs the Node build with FFMPEG_PATH pointing to an ffmpeg with libass and libx264. Agents can still plan, but runs will stop before the video is made.' : ''));
}

/** A video waiting for a decision: player, why, when, and the three buttons. */
function reviewCard(run, agentName, onDone) {
  const decide = async (action) => {
    let note = '';
    if (action === 'changes') { note = await confirmDialog('The agent will make a new version with your note.', { title: 'Request changes', ok: 'Send to agent', input: 'e.g. Shorter, and open with the number' }); if (note === null) return; if (!note.trim()) { toast('Say what to change', 'error'); return; } }
    if (action === 'reject') { note = await confirmDialog('The post and the video are removed. Your note helps the agent avoid this next time.', { title: 'Reject this video?', ok: 'Reject', danger: true, input: 'Why (optional)' }); if (note === null) return; }
    try {
      await api('POST', `/agent-runs/${run.id}/review`, { action, note });
      toast({ approve: 'Approved. It will go out at its scheduled time.', changes: 'Sent back to the agent', reject: 'Rejected' }[action], 'success');
      onDone();
    } catch (e) { toast(e.message, 'error', 6000); }
  };
  return h('article', { class: 'card ag-review' },
    h('div', { class: 'ag-video' }, run.media ? mediaVisual(run.media, { playable: true }) : h('div', { class: 'ag-novideo muted small' }, 'No video')),
    h('div', { class: 'ag-body' },
      h('div', { class: 'row gap wrap' }, runBadge(run.state), h('span', { class: 'muted small' }, agentName), run.revision ? h('span', { class: 'muted small' }, `· version ${run.revision + 1}`) : null),
      h('h3', { class: 'ag-title' }, run.title || 'Untitled'),
      run.rationale ? h('p', { class: 'muted' }, run.rationale) : null,
      h('dl', { class: 'kv-list' },
        h('dt', {}, 'Length'), h('dd', {}, `${run.seconds || '?'} s`),
        h('dt', {}, 'Cost'), h('dd', {}, money(run.cost_usd)),
        h('dt', {}, 'Post'), h('dd', {}, run.post_id ? h('a', { href: `#/posts/${run.post_id}` }, 'Captions and schedule') : '—')),
      h('div', { class: 'ag-actions' },
        h('button', { class: 'btn primary', onclick: () => decide('approve') }, icon('check-circle', 14), 'Approve'),
        h('button', { class: 'btn', onclick: () => decide('changes') }, icon('edit', 14), 'Request changes'),
        h('button', { class: 'btn ghost danger', onclick: () => decide('reject') }, 'Reject'),
        run.review_url ? h('button', { class: 'btn ghost', title: 'Copy the one-tap review link (works without signing in)', onclick: async () => { try { await navigator.clipboard.writeText(run.review_url); toast('Review link copied', 'success', 1500); } catch { toast(run.review_url, 'info', 8000); } } }, icon('link', 14), 'Link') : null)));
}

export async function renderAgents(root, id = null) {
  if (id) return renderAgent(root, id);
  const head = (actions) => pageHeader({ title: 'Agents', sub: 'Agents plan, make and post short vertical videos on a schedule. Claude writes each video; you decide what goes out.', actions });
  mount(root, head(), skeleton('cards', 2));
  const [{ ready, agents }, { runs }] = await Promise.all([api('GET', '/agents'), api('GET', '/agent-runs?state=review&limit=50')]);
  const names = Object.fromEntries(agents.map((a) => [a.id, a.name]));
  const refresh = () => renderAgents(root);
  const newBtn = h('button', { class: 'btn primary', onclick: () => openAgentEditor(null, (a) => { location.hash = `#/agents/${a.id}`; }) }, icon('plus', 15), 'New agent');
  mount(root, head(newBtn), readiness(ready),
    runs.length ? section(`Waiting for your review (${runs.length})`, { sub: 'Approve to keep the scheduled time, ask for changes, or reject. Each alert also has a one-tap link you can open on your phone.' },
      h('div', { class: 'stack' }, runs.map((r) => reviewCard(r, names[r.agent_id] || 'Agent', refresh)))) : null,
    agents.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, ['Agent', 'Channels', 'Cadence', 'Review', 'This month', 'Next video', ''].map((t, i) => h('th', { class: [2, 3, 4].includes(i) ? 'ag-wide' : null }, t)))),
      h('tbody', {}, agents.map((a) => h('tr', { class: 'ag-row', onclick: (e) => { if (!e.target.closest('button')) location.hash = `#/agents/${a.id}`; } },
        h('td', {}, h('div', { class: 'ag-name' }, h('a', { href: `#/agents/${a.id}` }, a.name)), a.last_error ? h('div', { class: 'small err-text' }, a.last_error) : a.awaiting_review ? h('div', { class: 'small muted' }, `${a.awaiting_review} waiting for review`) : null),
        h('td', {}, h('div', { class: 'row gap' }, a.account_ids.map((i) => accountOf(i)).filter(Boolean).map((acc) => avatar(acc, 22)))),
        h('td', { class: 'ag-wide' }, cadence(a)),
        h('td', { class: 'muted small ag-wide' }, REVIEW_LABEL[a.review]),
        h('td', { class: 'mono small ag-wide' }, `${money(a.spend_this_month_usd)} / ${money(a.monthly_budget_usd)}`),
        h('td', { class: 'small' }, a.status === 'paused' ? h('span', { class: 'status s-draft' }, h('i', { class: 'sd' }), 'Paused') : a.next_run_at ? relTime(a.next_run_at) : '—'),
        h('td', { class: 'ag-right' }, h('button', { class: 'btn small', onclick: async () => { try { await api('POST', `/agents/${a.id}/run`, {}); toast('Making a video. It usually takes a minute or two.', 'success'); refresh(); } catch (e) { toast(e.message, 'error', 6000); } } }, icon('play', 13), h('span', { class: 'hide-xs' }, 'Make one now'))))))))
      : h('div', { class: 'card' }, emptyState({ icon: 'play', title: 'No agents yet', body: 'Describe a channel once: what it is about, who it is for, how often to post. The agent plans each video with Claude, renders it, and asks you before anything goes out.', action: newBtn.cloneNode(true) })));
  root.querySelector('.empty .btn')?.addEventListener('click', () => openAgentEditor(null, (a) => { location.hash = `#/agents/${a.id}`; }));
}

async function renderAgent(root, id) {
  mount(root, skeleton('detail'));
  const { agent: a } = await api('GET', `/agents/${id}`);
  const refresh = () => renderAgent(root, id);
  const act = (label, ic, fn, cls = 'btn') => h('button', { class: cls, onclick: async () => { try { await fn(); } catch (e) { toast(e.message, 'error', 6000); } } }, ic ? icon(ic, 14) : null, label);
  const waiting = a.runs.filter((r) => r.state === 'review');
  const busy = a.runs.some((r) => r.state === 'planning' || r.state === 'rendering');
  mount(root,
    h('a', { class: 'back-link small', href: '#/agents' }, icon('chevron-left', 14), 'Agents'),
    pageHeader({
      eyebrow: 'Agent', title: a.name,
      meta: h('div', { class: 'row gap wrap' }, a.status === 'paused' ? h('span', { class: 'status s-draft' }, h('i', { class: 'sd' }), 'Paused') : h('span', { class: 'status s-scheduled' }, h('i', { class: 'sd' }), 'Active'), h('span', { class: 'muted small' }, cadence(a)), h('span', { class: 'muted small' }, REVIEW_LABEL[a.review] + (a.review === 'auto_after' ? ` (${a.auto_after_hours} h)` : '')), idChip(a.id)),
      actions: [
        act(busy ? 'Working…' : 'Make one now', 'play', async () => { await api('POST', `/agents/${a.id}/run`, {}); toast('Making a video. It usually takes a minute or two.', 'success'); refresh(); }, 'btn primary'),
        act(a.status === 'paused' ? 'Resume' : 'Pause', a.status === 'paused' ? 'play' : 'pause', async () => { await api('PATCH', `/agents/${a.id}`, { status: a.status === 'paused' ? 'active' : 'paused' }); refresh(); }),
        act('Edit', 'edit', () => openAgentEditor(a, refresh)),
      ],
    }),
    a.last_error ? h('div', { class: 'notice error' }, icon('x-circle', 16), h('span', {}, a.last_error)) : null,
    h('div', { class: 'stack' },
      waiting.length ? section('Waiting for your review', {}, h('div', { class: 'stack' }, waiting.map((r) => reviewCard(r, a.name, refresh)))) : null,
      busy ? h('div', { class: 'notice' }, icon('clock', 16), h('span', {}, 'The agent is making a video. This page updates when you reload it; you also get an alert when it is ready.')) : null,
      section('Brief', { sub: 'What the agent knows about the channel. Claude reads this before every video.' },
        h('p', { class: 'ag-brief' }, a.brief),
        h('dl', { class: 'kv-list' },
          h('dt', {}, 'Channels'), h('dd', {}, h('div', { class: 'row gap wrap' }, a.account_ids.map((i) => accountOf(i)).filter(Boolean).map((acc) => h('span', { class: 'row gap' }, avatar(acc, 20), acc.name)))),
          h('dt', {}, 'Colours'), h('dd', {}, a.style.palette?.length ? h('div', { class: 'row gap' }, a.style.palette.map((c) => h('span', { class: 'ag-swatch', title: c, style: { background: c } }))) : 'Chosen per video'),
          a.style.notes ? [h('dt', {}, 'Style'), h('dd', {}, a.style.notes)] : null,
          h('dt', {}, 'Web research'), h('dd', {}, a.research ? 'On' : 'Off'),
          h('dt', {}, 'Budget'), h('dd', {}, `${money(a.spend_this_month_usd)} of ${money(a.monthly_budget_usd)} this month`),
          h('dt', {}, 'Next video'), h('dd', {}, a.status === 'active' && a.next_run_at ? `${fmtDateTime(a.next_run_at)} (${relTime(a.next_run_at)})` : '—'))),
      section('History', { sub: 'Every video the agent made. Rejections and notes are fed into the next plan.' },
        a.runs.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
          h('thead', {}, h('tr', {}, ['Video', 'State', 'Decided', 'Cost', 'Started'].map((t) => h('th', {}, t)))),
          h('tbody', {}, a.runs.map((r) => h('tr', {},
            h('td', {}, h('div', { class: 'ag-name' }, r.post_id ? h('a', { href: `#/posts/${r.post_id}` }, r.title || 'Untitled') : r.title || h('span', { class: 'muted' }, 'Planning…')), r.error ? h('div', { class: 'small err-text' }, r.error) : r.feedback ? h('div', { class: 'small muted' }, `Note: ${r.feedback}`) : null),
            h('td', {}, runBadge(r.state)),
            h('td', { class: 'small muted' }, r.decided_by ? `${r.decided_by}, ${relTime(r.decided_at)}` : '—'),
            h('td', { class: 'mono small' }, money(r.cost_usd)),
            h('td', { class: 'small muted' }, relTime(r.created_at)))))))
          : emptyState({ icon: 'clock', title: 'No videos yet', body: 'The first one starts within a minute of creating the agent.', compact: true })),
      section('Delete', { sub: 'Removes the agent and its history. Posts it made stay.' },
        h('div', { class: 'row end' }, act('Delete agent', null, async () => {
          if (!(await confirmDialog(`Delete the agent “${a.name}”?`, { ok: 'Delete', danger: true }))) return;
          await api('DELETE', `/agents/${a.id}`); toast('Agent deleted'); location.hash = '#/agents';
        }, 'btn danger-outline')))));
}

/** Create or edit an agent. onSaved(agent). */
export function openAgentEditor(a, onSaved) {
  const isNew = !a;
  const usable = state.accounts.filter((x) => ['youtube', 'instagram', 'instagram-standalone', 'facebook', 'linkedin', 'linkedin-page', 'x'].includes(x.provider));
  const chosen = new Set(a?.account_ids || usable.filter((x) => ['youtube', 'instagram', 'instagram-standalone'].includes(x.provider)).map((x) => x.id));
  const name = h('input', { class: 'input', value: a?.name || '', placeholder: 'e.g. Money tips for students', maxlength: 80 });
  const brief = h('textarea', { class: 'input', rows: 6, maxlength: 4000, placeholder: 'What the channel is about, who it is for, the voice, what to avoid.\n\nExample: Practical money tips for students in India. Friendly and plain, one idea per video, real numbers in rupees. No crypto, no "get rich" angles.' });
  brief.value = a?.brief || '';
  const perWeek = h('input', { class: 'input', type: 'number', min: 1, max: 21, value: a?.per_week ?? 3 });
  const review = h('select', { class: 'input' }, Object.entries(REVIEW_LABEL).map(([v, l]) => h('option', { value: v, selected: (a?.review || 'required') === v }, l)));
  const hours = h('input', { class: 'input', type: 'number', min: 1, max: 168, value: a?.auto_after_hours ?? 12 });
  const hoursField = h('label', { class: 'field' }, h('span', {}, 'Approve automatically after (hours)'), hours);
  const palette = h('input', { class: 'input mono', value: (a?.style?.palette || []).join(', '), placeholder: '#101014, #a78bfa (optional)' });
  const notes = h('input', { class: 'input', value: a?.style?.notes || '', placeholder: 'e.g. calm, no exclamation marks (optional)', maxlength: 300 });
  const research = h('input', { type: 'checkbox', checked: !!a?.research });
  const budget = h('input', { class: 'input', type: 'number', min: 0.5, max: 1000, step: 0.5, value: a?.monthly_budget_usd ?? 10 });
  const warn = h('div', { class: 'notice warn small', hidden: true }, icon('alert', 14), h('span', {}, 'Videos will be published without anyone looking at them first. You can still delete them afterwards.'));
  const syncReview = () => { hoursField.style.display = review.value === 'auto_after' ? '' : 'none'; warn.style.display = review.value === 'none' ? '' : 'none'; };
  review.addEventListener('change', syncReview);
  syncReview();
  const channels = usable.length ? h('div', { class: 'plist' }, usable.map((acc) => h('label', { class: 'plist-row check-row' },
    avatar(acc, 26),
    h('div', { class: 'plist-text' }, h('div', { class: 'plist-name' }, acc.name), h('div', { class: 'plist-desc' }, PROVIDER_META[acc.provider]?.label, acc.status !== 'active' ? ' · needs reconnect' : '')),
    h('input', { type: 'checkbox', checked: chosen.has(acc.id), 'aria-label': acc.name, onchange: (e) => { if (e.target.checked) chosen.add(acc.id); else chosen.delete(acc.id); } }))))
    : h('p', { class: 'muted' }, 'Connect an account first (Accounts).');
  const save = h('button', { class: 'btn primary' }, isNew ? 'Create agent' : 'Save');
  const m = modal(h('div', { class: 'ag-editor' },
    h('h3', { class: 'confirm-title' }, isNew ? 'New agent' : `Edit ${a.name}`),
    h('p', { class: 'muted small' }, 'Each video is 15–45 seconds of animated text, planned by Claude and rendered on this server. It is posted at your next free posting slot.'),
    h('label', { class: 'field' }, h('span', {}, 'Name'), name),
    h('label', { class: 'field' }, h('span', {}, 'Brief'), brief),
    h('div', { class: 'field' }, h('span', {}, 'Post to'), channels),
    h('div', { class: 'grid2' }, h('label', { class: 'field' }, h('span', {}, 'Videos per week'), perWeek), h('label', { class: 'field' }, h('span', {}, 'Monthly budget (USD, Claude usage)'), budget)),
    h('label', { class: 'field' }, h('span', {}, 'Review'), review), hoursField, warn,
    h('details', { class: 'ag-more' }, h('summary', {}, 'Style and research'),
      h('label', { class: 'field' }, h('span', {}, 'Brand colours (hex, comma-separated)'), palette),
      h('label', { class: 'field' }, h('span', {}, 'Style notes'), notes),
      h('label', { class: 'check' }, research, 'Let Claude search the web for timely angles (a few cents more per video)')),
    h('div', { class: 'row end gap' }, h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'), save)), { label: isNew ? 'New agent' : 'Edit agent' });
  save.addEventListener('click', async () => {
    const body = {
      name: name.value.trim(), brief: brief.value.trim(), account_ids: [...chosen], per_week: Number(perWeek.value), review: review.value,
      ...(review.value === 'auto_after' ? { auto_after_hours: Number(hours.value) } : {}),
      style: { palette: palette.value.split(/[\s,]+/).filter(Boolean), ...(notes.value.trim() ? { notes: notes.value.trim() } : {}) },
      research: research.checked, monthly_budget_usd: Number(budget.value),
    };
    save.disabled = true;
    try {
      const r = isNew ? await api('POST', '/agents', body) : await api('PATCH', `/agents/${a.id}`, body);
      m.close();
      toast(isNew ? 'Agent created. Its first video starts within a minute.' : 'Saved', 'success');
      onSaved?.(r.agent);
    } catch (e) { toast(e.message, 'error', 6000); save.disabled = false; }
  });
  name.focus();
}
