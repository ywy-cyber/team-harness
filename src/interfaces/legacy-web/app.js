const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];

let state = null;
let signature = '';
let searchResult = null;
let refreshing = false;

async function api(route, {method = 'GET', body} = {}) {
  const response = await fetch(`/api/${route}`, {
    method,
    headers: {'Content-Type': 'application/json'},
    ...(body === undefined ? {} : {body: JSON.stringify(body)})
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`${data.error || response.status}: ${data.message || ''}`);
  return data;
}

function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

let toastTimer;
function toast(message, kind = 'info') {
  const box = $('#toast');
  box.textContent = message;
  box.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.className = 'toast'; }, 4000);
}

function clock(value) {
  if (!value) return '';
  return new Date(Number(value)).toLocaleTimeString('zh-CN', {hour: '2-digit', minute: '2-digit'});
}

function statusLabel(status) {
  return {active: '进行中', proposed: '待开始', working: '处理中', review_pending: '待核查',
    done: '已结项', rejected: '已驳回', cancelled: '已取消', idle: '空闲', running: '运行中',
    waiting: '等待中', error: '错误', interrupted: '已停止'}[status] || status;
}

async function refresh(force = false) {
  if (refreshing) return;
  refreshing = true;
  try {
    const next = await api('v2/state');
    const sig = JSON.stringify([
      next.participants,
      next.tasks.map(task => `${task.id}:${task.status}:${task.revision}`),
      next.events.map(event => `${event.id}:${event.status}:${event.revision}`),
      next.stream.at(-1)?.seq, next.messages.at(-1)?.id,
      next.agents.map(agent => `${agent.agent}:${agent.state}`),
      next.running, next.queued
    ]);
    if (!force && sig === signature) return;
    signature = sig;
    state = next;
    $('#connection').textContent = next.can_run ? '模型已就绪' : '离线记录模式';
    $('#connection').classList.toggle('warn', !next.can_run);
    $('#agent-pill').textContent = `${next.participants.length} Agents` +
      (next.running.length ? ` · ${next.running.length} 运行中` : '');
    render();
  } catch (error) {
    $('#connection').textContent = '连接失败';
    $('#connection').classList.add('warn');
    toast(error.message, 'error');
  } finally {
    refreshing = false;
  }
}

function streamText(entry) {
  const kind = entry.kind;
  if (kind === 'system' && entry.payload?.help) return entry.payload.help;
  if (kind === 'user' || kind === 'speech' || kind === 'chat' || kind === 'handoff') {
    return entry.payload?.message?.body || entry.summary;
  }
  return entry.summary;
}

function streamClass(entry) {
  if (entry.kind === 'user') return 'event user';
  if (entry.kind === 'speech' || entry.kind === 'chat') return 'event agent';
  if (entry.kind === 'handoff') return 'event handoff';
  if (entry.kind === 'direct_exchange') return 'event exchange';
  return 'event system';
}

function renderStream() {
  const box = $('#stream');
  const nearBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 40;
  const previous = box.dataset.lastSeq;
  clear(box);
  const entries = state.stream.slice(-200);
  for (const entry of entries) {
    const row = el('div', streamClass(entry));
    const meta = el('div', 'event-meta');
    const who = entry.kind === 'user' ? '你' : entry.kind === 'direct_exchange' ? '交流' :
      entry.kind === 'handoff' ? `${entry.source} → 用户` : entry.source || 'Harness';
    meta.append(el('span', 'who', who), el('span', 'time', clock(entry.at)));
    row.append(meta, el('div', 'event-body', streamText(entry)));
    box.append(row);
  }
  if (!entries.length) box.append(el('p', 'empty', '还没有对话。直接输入需求，或用 /new_task 建立任务。'));
  box.dataset.lastSeq = String(entrySeq(entries));
  if (nearBottom || previous !== box.dataset.lastSeq) box.scrollTop = box.scrollHeight;
}

function entrySeq(entries) {
  return entries.length ? entries.at(-1).seq : 0;
}

function renderTasks() {
  const list = $('#task-list');
  const independent = $('#independent');
  clear(list); clear(independent);
  const tasks = state.tasks.slice().sort((left, right) => right.created_at - left.created_at);
  if (!tasks.length) list.append(el('p', 'empty', '没有任务。用 /new_task 目标 @A @B 建立。'));
  for (const task of tasks) {
    const card = el('article', 'task-card');
    const head = el('div', 'task-head');
    head.append(el('strong', '', `${task.id} ${task.title}`),
      el('span', `pill ${task.status}`, statusLabel(task.status)));
    card.append(head);
    card.append(el('p', 'mono', `负责人 ${task.owner} · 优先级 ${task.priority} · 版本 ${task.revision}`));
    card.append(el('p', '', task.goal));
    card.append(el('p', 'muted', `验收：${task.acceptance}`));
    const events = state.events.filter(event => event.task_id === task.id);
    if (events.length) {
      const tree = el('div', 'event-list');
      for (const event of events) tree.append(eventRow(event));
      card.append(tree);
    }
    if (task.status === 'active') {
      card.append(el('p', 'command-line', `结项原语：/satisfy_task ${task.id} 结项证据`));
    } else if (task.close_evidence) {
      card.append(el('p', 'muted', `结项证据：${task.close_evidence}`));
    }
    list.append(card);
  }
  const loose = state.events.filter(event => !event.task_id);
  if (loose.length) {
    independent.append(el('h3', '', '独立事项'));
    for (const event of loose) independent.append(eventRow(event));
  }
}

function eventRow(event) {
  const row = el('div', 'event-row');
  const head = el('div', 'event-row-head');
  head.append(el('span', 'mono', `${event.id} ${event.title}`),
    el('span', `pill ${event.status}`, statusLabel(event.status)));
  row.append(head, el('p', 'muted',
    `${event.kind === 'plan' ? '计划' : '事项'}${event.assignee.length ? ` · ${event.assignee.join('、')}` : ''}`));
  if (event.spec) row.append(el('p', '', event.spec));
  return row;
}

function renderMessages() {
  const list = $('#message-list');
  clear(list);
  const messages = state.messages.filter(message => ['direct', 'reply', 'handoff'].includes(message.kind))
    .slice(-100).reverse();
  if (!messages.length) list.append(el('p', 'empty', '还没有点对点消息。'));
  for (const message of messages) {
    const card = el('article', 'message-card');
    const head = el('div', 'message-head');
    head.append(el('span', 'who', `${message.source} → ${message.targets.join('、')}`),
      el('span', 'time', clock(message.created_at)));
    card.append(head);
    const mounts = [message.task_id, message.event_id].filter(Boolean);
    if (mounts.length) card.append(el('p', 'mono', mounts.join(' · ')));
    for (const point of message.points || []) card.append(el('div', 'point', `${point.id} ${point.text}`));
    card.append(el('p', 'message-body', message.body));
    list.append(card);
  }
}

function renderAgents() {
  const list = $('#agent-list');
  clear(list);
  list.append(el('p', 'muted', '成员由聊天原语增删：/add_agent @C · /remove_agent @C'));
  for (const agent of state.agents) {
    const card = el('article', 'agent-card');
    const head = el('div', 'agent-head');
    head.append(el('strong', '', agent.agent), el('span', `pill ${agent.state}`, statusLabel(agent.state)));
    card.append(head);
    card.append(el('p', 'mono', `chat ${agent.chat_cursor} · inbox ${agent.inbox_cursor}`));
    if (state.can_run && agent.state !== 'running') {
      const run = el('button', 'ghost small', '唤醒一轮');
      run.type = 'button';
      run.onclick = async () => {
        run.disabled = true;
        try {
          await api('v2/run', {method: 'POST', body: {agent: agent.agent}});
          toast(`${agent.agent} 运行结束`);
        } catch (error) { toast(error.message, 'error'); }
        finally { run.disabled = false; await refresh(true); }
      };
      card.append(run);
    }
    list.append(card);
  }
}

function renderSearchAgents() {
  const box = $('#search-agents');
  const checked = new Set($$('#search-agents input:checked').map(input => input.value));
  clear(box);
  for (const agent of state.participants) {
    const label = el('label', 'check');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = agent;
    input.checked = checked.has(agent);
    label.append(input, document.createTextNode(` ${agent} 会话`));
    box.append(label);
  }
}

function render() {
  if (!state) return;
  const active = state.tasks.filter(task => task.status === 'active').length;
  $('#task-pill').textContent = active ? `${active} 个进行中的任务` : '没有进行中的任务';
  renderStream();
  renderTasks();
  renderMessages();
  renderAgents();
  renderSearchAgents();
  if (searchResult) renderSearch();
}

function renderSearch() {
  const box = $('#search-results');
  clear(box);
  if (!searchResult) return;
  if (!searchResult.hits.length && !searchResult.sessions?.length) {
    box.append(el('p', 'empty', '没有命中。中文两字词会降级为包含匹配。'));
    return;
  }
  for (const hit of searchResult.hits) {
    const row = el('article', 'hit');
    row.append(el('div', 'hit-head', `${hit.kind} · ${hit.ref_id || ''}`));
    row.append(el('p', '', hit.summary));
    box.append(row);
  }
  for (const session of searchResult.sessions || []) {
    const row = el('article', 'hit');
    row.append(el('div', 'hit-head', `会话 ${session.agent} · ${session.session_id}`));
    for (const message of session.messages) {
      row.append(el('p', 'session-line', `${message.role}: ${message.text}`));
    }
    box.append(row);
  }
}

const COMMAND_LABELS = {
  new_task: '任务已建立',
  satisfy_task: '任务已结项',
  event: '事项已建立',
  add_agent: 'Agent 已加入',
  remove_agent: 'Agent 已移出',
  help: '帮助已写入对话'
};

async function sendMessage(event) {
  event.preventDefault();
  const textarea = $('#message');
  const text = textarea.value.trim();
  if (!text) return;
  try {
    const result = await api('v2/chat', {method: 'POST', body: {text, run: true}});
    textarea.value = '';
    const label = COMMAND_LABELS[result.kind] || '已发送';
    toast(result.deferred ? `${label}（记录模式，未唤醒模型）` : label);
    await refresh(true);
  } catch (error) { toast(error.message, 'error'); }
}

async function search(event) {
  event?.preventDefault();
  const query = $('#search-query').value.trim();
  const include = $$('#search-agents input:checked').map(input => input.value);
  try {
    searchResult = await api('v2/view', {method: 'POST',
      body: {query, include_session: include, limit: 30}});
    renderSearch();
  } catch (error) { toast(error.message, 'error'); }
}

function setTab(name) {
  for (const button of $$('.tab')) button.classList.toggle('active', button.dataset.tab === name);
  for (const panel of ['tasks', 'search', 'messages', 'agents']) {
    $(`#panel-${panel}`).hidden = panel !== name;
  }
}

function bind() {
  $('#composer').addEventListener('submit', sendMessage);
  $('#message').addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); sendMessage(event); }
  });
  $('#stop').onclick = async () => {
    try {
      const result = await api('v2/stop', {method: 'POST', body: {}});
      toast(`已停止 ${result.stopped.length} 个会话`);
      await refresh(true);
    } catch (error) { toast(error.message, 'error'); }
  };
  $('#drawer-open').onclick = () => {
    const open = $('#shell').classList.toggle('side-open');
    $('#drawer-open').setAttribute('aria-expanded', String(open));
  };
  $('#drawer-close').onclick = () => {
    $('#shell').classList.remove('side-open');
    $('#drawer-open').setAttribute('aria-expanded', 'false');
  };
  $('#search-form').addEventListener('submit', search);
  for (const button of $$('.tab')) button.onclick = () => setTab(button.dataset.tab);
}

bind();
refresh(true);
setInterval(() => refresh(), 2500);
