import {createHash} from 'node:crypto';
import {config, ensure, redact, runStatus} from '../infrastructure/config.mjs';
import {basicTools} from '../infrastructure/tools.mjs';
import {validateAgentsMarkdown, workspaceAgentsMarkdown} from '../infrastructure/project-instructions.mjs';
import {ledgerTools} from './ledger-tools.mjs';
import {isInternalTeamMessage, renderTeamSettings, TEAM_FINAL_REMINDER} from './team-runtime.mjs';
import {COMMAND_HELP, parseCommand} from './commands.mjs';
import {executeNewTask, newTaskFingerprint, validateRequestId} from './new-task-command.mjs';
import {sqliteCommandReceipts} from '../infrastructure/sqlite-command-receipts.mjs';
import {SqliteDispatch} from '../infrastructure/sqlite-dispatch.mjs';
import {setTimeout as delay} from 'node:timers/promises';

const CORE_TOOLS = ['broadcast_to_team', 'send_message_to_team_member', 'reply_message', 'handoff', 'stop_working'];
const GREETING = /^(?:你好|您好|你们好|大家好|嗨|哈喽|哈啰|早上好|下午好|晚上好|hi|hello|hey|good morning|good afternoon|good evening)[\s!！.。~～]*$/iu;

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

export class TeamService {
  constructor({store, ledger, runtime, settingsOf, settingsForAgent, participants, transport, kernelInjected}) {
    ensure(store && ledger && runtime, 'service', 'TeamService缺少依赖');
    ensure(typeof settingsOf === 'function', 'service', 'settingsOf须为函数');
    ensure(Array.isArray(participants) && participants.length, 'service', 'participants不能为空');
    this.store = store;
    this.ledger = ledger;
    this.runtime = runtime;
    this.settingsOf = settingsOf;
    this.settingsForAgent = settingsForAgent;
    this.transport = transport;
    this.executionAvailable = transport || kernelInjected;
    this.broadcastQueue = Promise.resolve();
    this.dispatches = new SqliteDispatch(store);
    this.running = new Map();
    this.draining = new Map();
    this.generation = runtime.generation;
    this.commandReceipts = sqliteCommandReceipts(store);
    const waitMs = Number(process.env.TEAMHARNESS_WAIT_MS);
    this.waitMs = Number.isInteger(waitMs) && waitMs >= 1 && waitMs <= 3_600_000 ? waitMs : 120_000;
  }

  roster() {
    return this.ledger.listRoster().map(entry => entry.agent);
  }

  isMember(agent) {
    return this.roster().includes(agent);
  }

  runStatusFor(agents = this.roster()) {
    if (!this.settingsForAgent) return runStatus(this.settingsOf(), this.executionAvailable);
    const statuses = agents.map(agent => this.agentRunStatus(agent));
    if (statuses.includes('ready')) return 'ready';
    return statuses.includes('missing_credential') ? 'missing_credential' : 'offline';
  }

  agentRunStatus(agent) {
    return runStatus(this.settingsForAgent ? this.settingsForAgent(agent) : this.settingsOf(),
      this.executionAvailable);
  }

  canRunAgent(agent) {
    return this.agentRunStatus(agent) === 'ready';
  }

  baseAgentSettings(agent) {
    return this.settingsForAgent ? this.settingsForAgent(agent) : this.settingsOf();
  }

  toolDefaults(settings) {
    const registered = new Set([
      ...basicTools(settings).registry.keys(), ...ledgerTools(null, {actor: 'team'}).map(tool => tool.name)
    ]);
    return settings.tools.filter(name => registered.has(name) && !CORE_TOOLS.includes(name));
  }

  validateAgentTools(tools, available) {
    ensure(Array.isArray(tools) && new Set(tools).size === tools.length &&
      tools.every(name => available.includes(name)), 'permission', 'tools 须为可用工具的无重复子集');
    return [...tools];
  }

  effectiveAgentTools(override, available) {
    if (override === undefined) return available;
    if (!Array.isArray(override)) return [];
    return [...new Set(override)].filter(name => available.includes(name));
  }

  async agentConfiguration(agent, patch) {
    const key = `agent-settings:${agent}`;
    const validateMember = () => {
      ensure(this.isMember(agent), 'not_found', '会话中没有该 Agent');
      const settings = this.baseAgentSettings(agent);
      ensure(settings, 'not_found', 'Agent 预设不存在');
      return settings;
    };
    const settings = validateMember();
    const defaults = {tools: this.toolDefaults(settings), agents_md: await workspaceAgentsMarkdown(settings.workspace)};
    const overrides = this.store.transaction(() => {
      validateMember();
      const current = this.store.get(key) ?? {};
      if (patch === undefined) return current;
      ensure(patch && typeof patch === 'object' && !Array.isArray(patch) &&
        Object.keys(patch).every(field => ['tools', 'agents_md'].includes(field)),
      'config', '仅接受 tools 和 agents_md');
      if (Object.hasOwn(patch, 'tools')) {
        if (patch.tools === null) delete current.tools;
        else current.tools = this.validateAgentTools(patch.tools, defaults.tools);
      }
      if (Object.hasOwn(patch, 'agents_md')) {
        if (patch.agents_md === null) delete current.agents_md;
        else current.agents_md = validateAgentsMarkdown(patch.agents_md);
      }
      this.store.put(key, current);
      return current;
    });
    const tools = this.effectiveAgentTools(overrides.tools, defaults.tools);
    return {tools, available_tools: defaults.tools, core_tools: [...CORE_TOOLS],
      agents_md: overrides.agents_md ?? defaults.agents_md, defaults};
  }

  latestSession(agent) {
    return this.store.list('session:').filter(session => session.actor === agent)
      .sort((left, right) => (right.created_at || 0) - (left.created_at || 0))[0];
  }

  stop(reason = '用户硬停止', onStop = () => {}) {
    const stopped = this.runtime.hardStop(reason, generation => {
      this.dispatches.discardBefore(generation);
      for (const agent of this.roster()) {
        this.ledger.clearAgentWait(agent);
        if (this.ledger.agentState(agent).state === 'running') this.ledger.putAgentState(agent, {state: 'idle'});
      }
      onStop(generation);
    });
    this.armWaitTimer();
    return stopped;
  }

  async chat(text, {targets = [], run = true} = {}) {
    ensure(typeof text === 'string' && text.trim(), 'chat', '用户消息不能为空');
    if (text.trim().startsWith('/')) return this.command(text, {run});
    let message;
    const isGreeting = GREETING.test(text.trim());
    let generation;
    let status;
    const stopped = this.stop('用户消息硬停止', next => {
      generation = next;
      const roster = this.roster();
      ensure(Array.isArray(targets) && targets.every(agent => roster.includes(agent)), 'targets',
        '目标不是队伍成员');
      status = this.runStatusFor(roster);
      message = this.ledger.userBroadcast({text: text.trim(), targets: roster});
      if (run) for (const agent of roster) {
        const replyMode = isGreeting ? 'greeting' : 'user_chat';
        this.dispatches.enqueue(next, agent, {replyMode});
      }
    });
    const deferred = !(run && status === 'ready');
    if (!deferred) this.scheduleDispatch(generation);
    return {message, grant: null, stopped, deferred, run_status: status};
  }

  async command(text, {run = true, requestId, fingerprint} = {}) {
    const parsed = parseCommand(text);
    if (requestId !== undefined) {
      validateRequestId(requestId);
      ensure(parsed.name === 'new_task', 'request_id', 'request_id 仅支持 /new_task');
    }
    if (parsed.name === 'new_task') {
      return executeNewTask({
        ledger: this.ledger, receipts: this.commandReceipts,
        stop: (reason, onStop) => this.stop(reason, onStop),
        persistDispatch: (members, context, generation) => this.persistDispatch(members, context, generation),
        scheduleDispatch: generation => this.scheduleDispatch(generation),
        runStatusFor: members => this.runStatusFor(members),
      }, {parsed, requestId, fingerprint: requestId === undefined ? undefined :
        fingerprint ?? newTaskFingerprint(text, run), run});
    }
    if (parsed.name === 'stop') return {kind: 'stop', stopped: this.stop(), deferred: false, dispatched: false};
    if (parsed.name === 'help' || parsed.name === 'list_agent') {
      const roster = parsed.name === 'list_agent' ? this.roster() : null;
      const summary = roster ? `当前会话成员（${roster.length}）` : '原语帮助';
      const help = roster ? `${summary}：\n${roster.map(agent => `@${agent}`).join('\n')}` : COMMAND_HELP;
      this.ledger.writeStream({kind: 'system', refId: parsed.name, source: 'user',
        summary, indexText: help, payload: {help}});
      return {kind: parsed.name, help, ...(roster ? {participants: roster} : {}),
        stopped: [], deferred: false, dispatched: false};
    }

    if (parsed.name === 'add_agent' && this.settingsForAgent) {
      for (const agent of parsed.agents) ensure(this.settingsForAgent(agent), 'agent',
        `没有已配置的 Agent 预设: ${agent}`);
    }
    if (parsed.name === 'event') {
      let receipt;
      let generation;
      const stopped = this.stop('用户消息硬停止', next => {
        generation = next;
        const roster = this.roster();
        const members = parsed.agents.length ? parsed.agents : roster;
        ensure(members.length, 'agent', '队伍中没有可用的Agent');
        for (const agent of members) ensure(roster.includes(agent), 'targets', `目标不是队伍成员: ${agent}`);
        const message = this.ledger.userBroadcast({text: text.trim(), targets: members});
        const event = this.ledger.createEvent({kind: 'item', taskId: parsed.taskId,
          title: parsed.title, spec: parsed.spec, assignee: members, createdBy: 'user'});
        const status = this.runStatusFor(members);
        const deferred = !(run && status === 'ready');
        if (!deferred) this.persistDispatch(members, {taskId: event.task_id, eventId: event.id}, next);
        receipt = {kind: 'event', message, event, agents: members, deferred,
          dispatched: !deferred, run_status: status};
      });
      if (!receipt.deferred) this.scheduleDispatch(generation);
      return {...receipt, stopped};
    }
    const stopped = this.stop('用户消息硬停止');
    const userMessage = (targets = []) => this.ledger.userBroadcast({text: text.trim(), targets});
    const roster = this.roster();
    if (parsed.name === 'add_agent') {
      const message = userMessage();
      const added = parsed.agents.map(agent => this.ledger.addAgent(agent).agent);
      return {kind: 'add_agent', message, agents: added, participants: this.roster(),
        stopped, deferred: false, dispatched: false};
    }

    if (parsed.name === 'remove_agent') {
      for (const agent of parsed.agents) ensure(roster.includes(agent), 'not_found',
        `队伍中没有 ${agent}`);
      ensure(roster.length > parsed.agents.length, 'agent', '不能移除队伍的最后一名Agent');
      const message = userMessage();
      for (const agent of parsed.agents) {
        this.ledger.putAgentState(agent, {state: 'idle'});
        this.ledger.removeAgent(agent);
      }
      return {kind: 'remove_agent', message, agents: parsed.agents,
        participants: this.roster(), stopped, deferred: false, dispatched: false};
    }

    if (parsed.name === 'satisfy_task') {
      const message = userMessage();
      const grant = this.ledger.issueGrant({kind: 'satisfy_task', taskId: parsed.taskId,
        message: text.trim()});
      const task = this.ledger.closeTask(parsed.taskId, {evidence: parsed.evidence,
        by: 'user', grantId: grant.id});
      return {kind: 'satisfy_task', message, task, grant, stopped, deferred: false,
        dispatched: false};
    }

    ensure(false, 'command', `未实现的原语：/${parsed.name}`);
  }

  persistDispatch(agents, context, generation) {
    this.generation.requireCurrent(generation);
    for (const agent of agents) if (this.isMember(agent) &&
      (context.inboxSeq || !this.settingsForAgent || this.canRunAgent(agent))) {
      this.dispatches.enqueue(generation, agent, context);
    }
  }

  enqueueBroadcast({agent, generation, sessionId, callId, body, audience, taskId, eventId, requirePermission,
    observedBroadcastCursor}) {
    const broadcast = this.broadcastQueue.then(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return this.generation.commit(generation, () => {
            requirePermission?.();
            const roster = this.roster();
            ensure(roster.includes(agent), 'permission', '广播需要当前会话成员身份');
            if (audience === 'user') {
              const [winner] = this.ledger.broadcastEntries(agent, observedBroadcastCursor, true);
              if (winner) return {channelConflict: {source: winner.source, message: winner.message}};
              const normalized = redact(body).trim();
              const digest = createHash('sha256').update(normalized).digest('hex');
              return this.ledger.appendMessage({kind: 'speech', source: agent,
                targets: roster.filter(name => name !== agent),
                taskId, eventId, text: normalized, externalId: JSON.stringify(['announcement', sessionId, digest])});
            }
            return this.ledger.appendMessage({kind: 'team_broadcast', source: agent,
              targets: roster.filter(name => name !== agent), text: body,
              externalId: JSON.stringify(['team_broadcast', sessionId, callId])});
          });
        } catch (error) {
          const busy = [5, 6].includes(error.errcode & 255);
          if (!busy || attempt >= 2) throw error;
          await delay(15 * (attempt + 1));
        }
      }
    });
    this.broadcastQueue = broadcast.catch(() => {});
    return broadcast;
  }

  recoverDispatch() {
    const generation = this.store.transaction(() => {
      const current = this.generation.current();
      this.dispatches.discardBefore(current);
      this.dispatches.recover(processIsAlive);
      return current;
    });
    this.ledger.expireWaits();
    this.armWaitTimer();
    this.scheduleDispatch(generation);
  }

  armWaitTimer() {
    clearTimeout(this.waitTimer);
    const deadline = this.ledger.nextWaitDeadline();
    if (deadline === null) return;
    this.waitTimer = setTimeout(() => {
      if (!this.store.database.isOpen) return;
      this.ledger.expireWaits();
      this.armWaitTimer();
      this.scheduleDispatch(this.generation.current());
    }, Math.max(1, deadline - Date.now())).unref();
  }

  scheduleDispatch(generation) {
    if (!this.generation.isCurrent(generation)) return;
    if (this.draining.has(generation)) {
      this.draining.get(generation)?.resolve();
    } else if (this.dispatches.pending(generation).length) {
      this.draining.set(generation, null);
      const drain = Promise.resolve().then(() => this.drain(generation));
      this.work = this.work ? Promise.all([this.work, drain]).then(() => undefined) : drain;
    }
  }

  async drain(generation) {
    const active = new Set();
    try {
      while (this.generation.isCurrent(generation)) {
        const wake = Promise.withResolvers();
        this.draining.set(generation, wake);
        const next = this.store.transaction(() => {
          if (!this.generation.isCurrent(generation)) return [];
          this.ledger.expireWaits();
          return this.dispatches.pending(generation).filter(({id, agent, context}) => {
            if (context.inboxSeq && context.inboxSeq <= this.ledger.agentState(agent).inbox_cursor) {
              this.dispatches.finishDelivered(id, generation);
              return false;
            }
            return !this.ledger.agentWait(agent) && this.isMember(agent) && this.canRunAgent(agent) &&
              this.dispatches.claim(id, generation);
          });
        });
        for (const {agent, context, id} of next) {
          const execution = this.run(agent, context, generation, id)
            .finally(() => active.delete(execution));
          active.add(execution);
        }
        if (!active.size) break;
        await Promise.race([...active, wake.promise]);
      }
    } finally {
      this.draining.delete(generation);
      await Promise.all(active);
    }
  }

  recordRunError(agent, {taskId, eventId}, message, session = null) {
    const error = redact(message || '运行结束，未返回错误详情');
    this.ledger.writeStream({kind: 'system', refId: session || agent, source: 'harness', taskId, eventId,
      summary: `${agent} 运行失败：${error}`, indexText: ['agent', agent, 'error', error].join('\n'),
      payload: {agent, error, ...(session ? {session_id: session} : {})}});
  }

  defaultPrompt(agent, replyMode) {
    if (replyMode === 'greeting') return `你是 Agent ${agent}。每位 Agent 都要单独回应用户刚发出的问候，队友的答复不能代替你的。调用 broadcast_to_team（audience=user），用用户的语言简短回应，成功后调用 stop_working。`;
    return [
      `你是Agent ${agent}。请根据当前上下文推进工作。`,
      replyMode === 'user_chat' ? '用户直接向你提问时，用 broadcast_to_team（audience=user）显式作答，再结束本轮。' : '',
      '需要队友核对或补充时，用 send_message_to_team_member 点对点发送；',
      '需要用户裁决时，先用 broadcast_to_team（audience=user）说明要裁决的内容，再用 handoff 交还控制权。无事可做时调用 stop_working。',
      '所有面向用户的发言都通过 broadcast_to_team（audience=user）发送。共享给队友时用 audience=team。'
    ].join('');
  }

  async run(agent, {prompt = null, taskId = null, eventId = null, replyMode} = {}, generation = this.generation.current(),
    dispatchId = null) {
    ensure(this.isMember(agent), 'permission', `不是队伍成员: ${agent}`);
    const status = this.agentRunStatus(agent);
    ensure(status !== 'missing_credential', 'missing_key', `Agent ${agent} 缺少服务端模型凭据`);
    if (this.settingsForAgent) ensure(status === 'ready', 'network', `Agent ${agent} 的预设不可在线运行`);
    const manual = dispatchId === null;
    const baseSettings = this.baseAgentSettings(agent);
    const settingsKey = `agent-settings:${agent}`;
    const overrides = this.store.get(settingsKey) ?? {};
    const permissionSnapshot = JSON.stringify(overrides);
    const presetSnapshot = JSON.stringify(baseSettings);
    const requirePermission = () => {
      ensure(this.isMember(agent) &&
        JSON.stringify(this.store.get(settingsKey) ?? {}) === permissionSnapshot &&
        JSON.stringify(this.baseAgentSettings(agent)) === presetSnapshot, 'permission', 'Agent 设置已改变，须重新派发');
    };
    const effectiveSettings = () => {
      if (!this.conversationConfig && !this.settingsForAgent) this.requireTeamTools(baseSettings);
      const defaults = this.toolDefaults(baseSettings);
      const optionalTools = this.effectiveAgentTools(overrides.tools, defaults);
      return config({...baseSettings, tools: [...CORE_TOOLS, ...optionalTools]});
    };
    const manualSettings = manual ? effectiveSettings() : undefined;
    if (manual) {
      dispatchId = this.generation.commit(generation, () => {
        this.ledger.expireWaits();
        if (this.ledger.agentWait(agent) || this.dispatches.hasOutstanding(generation, agent)) return null;
        const id = this.dispatches.enqueue(generation, agent, {prompt, taskId, eventId});
        ensure(this.dispatches.claim(id, generation), 'session_busy', 'Agent 派发已被占用');
        return id;
      });
      if (dispatchId === null) {
        this.scheduleDispatch(generation);
        return {status: 'busy', agent};
      }
    }
    this.running.set(agent, generation);
    let session;
    try {
      const settings = await renderTeamSettings(manualSettings ?? effectiveSettings(), overrides.agents_md);
      const state = this.ledger.agentState(agent);
      const seenKey = `team-broadcast-seen:${agent}`;
      const preloaded = this.ledger.preload(agent, {chatCursor: state.chat_cursor,
        inboxCursor: state.inbox_cursor, broadcastCursor: this.store.get(seenKey) ?? 0});
      let inboxCursor = preloaded.inboxCursor;
      let broadcastCursor = preloaded.broadcastCursor;
      let observedBroadcastCursor = this.store.get(seenKey) ?? 0;
      let repliedToUser = false;
      let remindedBeforeStop = false;
      const tools = ledgerTools(this.ledger, {actor: agent, participants: this.roster(),
        messageExternalId: callId => JSON.stringify(['direct', session.id, callId]),
        sessions: {latest: name => this.latestSession(name)},
        commit: write => this.generation.commit(generation, () => {
          requirePermission();
          return write();
        }),
        broadcast: async (body, callId, audience) => {
          const message = await this.enqueueBroadcast({agent, generation,
            sessionId: session.id, callId, body, audience, taskId, eventId, requirePermission,
            observedBroadcastCursor});
          if (audience === 'user' && !message.channelConflict) repliedToUser = true;
          return message;
        },
        beforeStop: () => {
          if (replyMode !== 'greeting' || repliedToUser || remindedBeforeStop) return;
          remindedBeforeStop = true;
          ensure(false, 'greeting_reply_required', '先调用 broadcast_to_team（audience=user）简短回应用户问候，再停止。');
        },
        waitDeadline: () => Date.now() + this.waitMs,
        persistMessageDispatch: (targets, context) => this.persistDispatch(targets, context, generation),
        onMessage: () => {
          this.armWaitTimer();
          this.scheduleDispatch(generation);
        }});
      session = this.generation.commit(generation, () => {
        requirePermission();
        const record = this.runtime.session(settings);
        record.actor = agent;
        record.teamRun = true;
        record.teamTaskId = taskId;
        record.created_at = Date.now();
        this.store.put(`session:${record.id}`, record);
        if (dispatchId !== null) this.dispatches.bindSession(dispatchId, record.id);
        this.ledger.putAgentState(agent, {state: 'running'});
        return record;
      });
      const result = await this.runtime.prompt(session.id,
        prompt || this.defaultPrompt(agent, replyMode), {transport: this.transport,
          preloaded: preloaded.messages, extraTools: tools, generation,
          terminalTools: ['stop_working'],
          bareFinalReminder: TEAM_FINAL_REMINDER, requireTeamPermission: requirePermission,
          onProviderContext: context => {
            for (const message of context.messages) {
              if (message.role === 'user' && Number.isInteger(message.teamBroadcastSeq)) {
                observedBroadcastCursor = Math.max(observedBroadcastCursor, message.teamBroadcastSeq);
              }
            }
          },
          preloadNext: () => {
            const pending = this.ledger.preloadInterAgent(agent, inboxCursor, broadcastCursor);
            inboxCursor = pending.inboxCursor;
            broadcastCursor = pending.broadcastCursor;
            return pending.messages;
          }});
      return this.generation.commit(generation, () => {
        if (result.status !== 'ended') this.ledger.clearAgentWait(agent);
        this.ledger.expireWaits();
        const nextState = result.status === 'ended' ? (this.ledger.agentWait(agent) ? 'waiting' : 'idle') : 'error';
        this.ledger.putAgentState(agent, {state: nextState,
          chat_cursor: preloaded.chatCursor, inbox_cursor: result.status === 'ended' ? inboxCursor : state.inbox_cursor});
        if (result.status === 'ended') this.store.put(seenKey, observedBroadcastCursor);
        if (result.status === 'error') this.recordRunError(agent, {taskId, eventId}, result.error, session.id);
        const unresolved = this.runtime.get(session.id).pendingTools.length || result.status === 'unknown';
        this.dispatches.finish(dispatchId, unresolved ? 'needs_check' : 'finished');
        return {agent, session: session.id, status: result.status, speech: null, tools: tools.length,
          ...(result.status === 'error' && result.error ? {error: result.error} : {})};
      });
    } catch (error) {
      if (this.generation.isCurrent(generation)) {
        this.generation.commit(generation, () => {
          this.ledger.clearAgentWait(agent);
          this.ledger.putAgentState(agent, {state: 'error'});
          this.recordRunError(agent, {taskId, eventId}, error.message, session?.id);
          this.dispatches.finish(dispatchId, session ? 'needs_check' : 'finished');
        });
        if (manual) throw error;
        return {agent, status: 'error'};
      }
      return {agent, ...(session ? {session: session.id} : {}), status: 'interrupted', speech: null, tools: 0};
    } finally {
      if (this.running.get(agent) === generation) this.running.delete(agent);
      this.armWaitTimer();
      if (manual) this.scheduleDispatch(generation);
    }
  }

  requireTeamTools(settings) {
    const missing = ledgerTools(null, {actor: 'team'}).filter(tool => tool.name !== 'broadcast_to_team' &&
      !settings.tools.includes(tool.name)).map(tool => tool.name);
    ensure(!missing.length, 'tools_not_granted',
      `团队运行缺少原生工具授权: ${missing.join(', ')}；请在配置tools中列出`);
  }

  search({query = '', kinds = null, taskId = null, eventId = null, agent = null,
    includeSession = [], limit = 20, cursor = null} = {}) {
    const result = this.ledger.view({query, kinds, taskId, eventId, agent, limit, cursor});
    if (!includeSession.length) return result;
    const sessions = includeSession.map(name => {
      const session = this.latestSession(name);
      ensure(session, 'not_found', `没有 ${name} 的会话`);
      return {agent: name, session_id: session.id,
        messages: session.messages.filter(message => !session.teamRun || !isInternalTeamMessage(message)).map(message => {
          const blocks = Array.isArray(message.content) ? message.content : [];
          return {role: message.role, text: blocks.filter(block => block.type === 'text')
            .map(block => block.text).join('\n')};
        }).filter(message => message.text).slice(-10)};
    });
    return {...result, sessions};
  }

  state() {
    if (this.ledger.expireWaits()) this.scheduleDispatch(this.generation.current());
    const participants = this.roster();
    const status = this.runStatusFor(participants);
    const generation = this.generation.current();
    return {
      participants,
      can_run: status === 'ready',
      run_status: status,
      running: [...this.running].filter(([, epoch]) => epoch === generation).map(([agent]) => agent),
      queued: this.dispatches.pending(generation).map(({agent, context}) => [agent, context]),
      dispatch_needs_check: this.dispatches.needsCheck(),
      tasks: this.ledger.listTasks(),
      events: this.ledger.listEvents(),
      stream: this.ledger.recentStream({limit: 200}),
      messages: this.ledger.listMessages({limit: 200}),
      reviews: this.ledger.listReviews(),
      agents: participants.map(agent => {
        const status = this.agentRunStatus(agent);
        return {...this.ledger.agentState(agent), wait: this.ledger.agentWait(agent) ?? null,
          can_run: status === 'ready', run_status: status};
      })
    };
  }
}
