import assert from 'node:assert/strict';
import {existsSync, mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {config, loadProfiles} from '../src/infrastructure/config.mjs';
import {ledgerTools} from '../src/application/ledger-tools.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {callReply, reply} from './accept.mjs';

const BASE = '/api/v2/conversations';

export async function conversationTests(stage, test, settings, directory, root) {
  if (!['all', 'conversations'].includes(stage)) return;
  const tools = ledgerTools(null, {actor: 'A'}).map(tool => tool.name);
  const fixture = (name, transport, configuration) => {
    const databasePath = path.join(directory, `${name}.sqlite`);
    const profiles = {record: settings,
      alpha: {...settings, model: 'alpha-fixture', tools, system_prompt: 'alpha system', timeout_ms: 2000},
      beta: {...settings, model: 'beta-fixture', tools, system_prompt: 'beta system', timeout_ms: 2000}};
    const store = new Store(databasePath);
    const app = new ConversationApplication(store, settings, {databasePath, profiles, defaultProfile: 'record',
      presets: {A: 'alpha', B: 'beta', C: 'record'}, ...configuration, transport});
    return {app, get: endpoint => app.dispatch('GET', endpoint),
      post: (endpoint, body) => app.dispatch('POST', endpoint, body),
      async close() {
        await app.waitForTeamWork();
        app.closeConversations();
        store.close();
      }};
  };

  await test('会话设置：分会话和成员持久化，固定信道始终可用，禁用工具不执行', async () => {
    const workspace = path.join(directory, 'agent-config-workspace');
    mkdirSync(workspace);
    writeFileSync(path.join(workspace, 'AGENTS.md'), 'workspace instructions marker');
    const profile = {...settings, workspace, tools: ['team_event', 'review_item', 'write', 'unregistered_fixture']};
    const configuration = {profiles: {record: profile, alpha: profile,
      beta: {...profile, model: 'beta-settings-fixture', tools: ['view']}}};
    const calls = [];
    const revocationStarted = Promise.withResolvers();
    const releaseRevocation = Promise.withResolvers();
    const stop = () => callReply('stop_working', {action: 'stop', reason: '完成'}, 'settings-stop');
    const transport = async (url, request) => {
      const wire = JSON.parse(request.body);
      calls.push(wire);
      const input = wire.messages.filter(message => message.role === 'user').at(-1).content;
      if (input === 'empty and broadcast' && !wire.messages.some(message => message.role === 'tool')) {
        return callReply('broadcast_to_team', {text: 'settings announcement', audience: 'user'}, 'settings-announce');
      }
      if (input === 'deny native') return callReply('team_event',
        {action: 'create', title: 'must not exist'}, 'settings-denied-native');
      if (input === 'deny basic') return callReply('write',
        {path: 'must-not-exist.txt', content: 'denied'}, 'settings-denied-basic');
      if (input === 'empty send' && !wire.messages.some(message => message.role === 'tool')) {
        return callReply('send_message_to_team_member',
          {action: 'send', targets: ['B'], text: 'send with only core'}, 'settings-send');
      }
      if (input === 'revoke in flight') {
        revocationStarted.resolve();
        await releaseRevocation.promise;
        return callReply('team_event',
          {action: 'create', kind: 'item', title: 'must not be written after revoke'}, 'settings-revoked');
      }
      return stop();
    };
    let handle = fixture('agent-config', transport, configuration);
    const endpoint = (id, agent) => `${BASE}/${id}/agents/${agent}/settings`;
    const patch = (id, agent, body) => handle.app.dispatch('PATCH', endpoint(id, agent), body);
    const run = (id, agent, prompt) => handle.post(`${BASE}/${id}/run`, {agent, prompt});
    try {
      const left = (await handle.post(BASE, {title: '配置左侧', agents: ['A', 'B']})).id;
      const right = (await handle.post(BASE, {title: '配置右侧', agents: ['A']})).id;
      const defaults = await handle.get(endpoint(left, 'A'));
      const core = ['broadcast_to_team', 'send_message_to_team_member', 'reply_message', 'handoff', 'stop_working'];
      assert.deepEqual(defaults, {tools: ['team_event', 'review_item', 'write'],
        available_tools: ['team_event', 'review_item', 'write'], core_tools: core,
        agents_md: 'workspace instructions marker',
        defaults: {tools: ['team_event', 'review_item', 'write'], agents_md: 'workspace instructions marker'}});
      for (const tools of [['view'], ['unregistered_fixture'], ['stop_working'], ['write', 'write']]) {
        await assert.rejects(patch(left, 'A', {tools}), {code: 'permission'});
      }
      await assert.rejects(patch(left, 'A', {agents_md: 42}), {code: 'instructions'});
      await assert.rejects(patch(right, 'B', {tools: []}), {code: 'not_found'});
      assert.deepEqual(await handle.get(endpoint(left, 'A')), defaults);
      await patch(left, 'A', {tools: [], agents_md: 'custom instructions marker'});
      await patch(right, 'A', {tools: ['review_item']});
      await patch('default', 'A', {tools: ['write']});
      await handle.close();
      handle = fixture('agent-config', transport, configuration);
      assert.deepEqual((await handle.get(endpoint(left, 'A'))).tools, []);
      assert.equal((await handle.get(endpoint(left, 'A'))).agents_md, 'custom instructions marker');
      assert.deepEqual((await handle.get(endpoint(left, 'B'))).tools, ['view']);
      assert.deepEqual((await handle.get(endpoint(right, 'A'))).tools, ['review_item']);
      assert.deepEqual((await handle.get(endpoint('default', 'A'))).tools, ['write']);
      const enabledNames = wire => wire.tools.map(tool => tool.function.name).sort();
      const fixed = [...core].sort();
      assert.equal((await run(left, 'A', 'empty and broadcast')).status, 'ended');
      assert.equal(calls.length, 2);
      for (const wire of calls) {
        assert.deepEqual(enabledNames(wire), fixed);
        assert.match(wire.messages[0].content, /custom instructions marker/);
        assert.doesNotMatch(wire.messages[0].content, /workspace instructions marker/);
      }
      const state = await handle.get(`${BASE}/${left}/state`);
      assert.deepEqual(state.queued, []);
      assert.deepEqual(state.messages.map(message => message.body), ['settings announcement']);
      assert.equal(state.agents.find(agent => agent.agent === 'A').state, 'idle');
      assert.equal((await run(left, 'A', 'deny native')).status, 'error');
      assert.equal((await run(left, 'A', 'deny basic')).status, 'error');
      assert.deepEqual((await handle.get(`${BASE}/${left}/state`)).events, []);
      assert.equal(existsSync(path.join(workspace, 'must-not-exist.txt')), false);
      assert.equal((await run(left, 'B', 'other agent')).status, 'ended');
      assert.deepEqual(enabledNames(calls.at(-1)), [...fixed, 'view'].sort());
      assert.match(calls.at(-1).messages[0].content, /workspace instructions marker/);
      assert.equal((await run(right, 'A', 'other session')).status, 'ended');
      assert.deepEqual(enabledNames(calls.at(-1)), [...fixed, 'review_item'].sort());
      const rootRun = await run('default', 'A', 'default session');
      assert.deepEqual(enabledNames(calls.at(-1)), [...fixed, 'write'].sort());
      await assert.rejects(handle.post(`/api/sessions/${rootRun.session}/prompt`, {prompt: 'must be denied'}),
        {code: 'permission'});
      assert.equal((await run(left, 'A', 'empty send')).status, 'ended');
      await handle.app.waitForTeamWork();
      let leftState = await handle.get(`${BASE}/${left}/state`);
      assert.equal(leftState.agents.find(agent => agent.agent === 'A').state, 'idle');
      assert(calls.some(wire => wire.model === 'beta-settings-fixture' &&
        wire.messages.some(message => message.role === 'user' && message.content.includes('send with only core'))));
      await handle.post(`${BASE}/${left}/stop`);
      assert.deepEqual((await patch(left, 'A', {agents_md: null})).tools, []);
      assert.deepEqual(await patch(left, 'A', {tools: null}), defaults);
      await patch(left, 'A', {tools: ['team_event']});
      const revokingRun = run(left, 'A', 'revoke in flight');
      await Promise.race([revocationStarted.promise,
        revokingRun.then(() => assert.fail('revocation fixture did not reach provider'))]);
      try {
        assert(enabledNames(calls.at(-1)).includes('team_event'));
        await patch(left, 'A', {tools: []});
      } finally { releaseRevocation.resolve(); }
      assert.equal((await revokingRun).status, 'error');
      leftState = await handle.get(`${BASE}/${left}/state`);
      assert.deepEqual(leftState.events, []);
    } finally {
      releaseRevocation.resolve();
      await handle.close();
    }
  });

  await test('会话设置：预设收紧后，旧选择按当前上限过滤且固定信道可用', async () => {
    const profile = {...settings, tools: ['view']};
    const configuration = {profiles: {record: profile, alpha: profile, beta: profile}};
    const requests = [];
    const transport = async (url, request) => {
      const wire = JSON.parse(request.body);
      requests.push(wire);
      const input = wire.messages.filter(message => message.role === 'user').at(-1).content;
      if (input === 'try retired tool') return callReply('view', {query: 'denied'}, 'retired-view');
      if (!wire.messages.some(message => message.role === 'tool')) {
        return callReply('broadcast_to_team', {text: 'still connected', audience: 'user'}, 'core-broadcast');
      }
      return callReply('stop_working', {action: 'stop', reason: '完成'}, 'core-stop');
    };
    let handle = fixture('agent-narrowed-preset', transport, configuration);
    try {
      const {id} = await handle.post(BASE, {title: '工具预设变更', agents: ['A']});
      const session = `${BASE}/${id}`;
      const endpoint = `${session}/agents/A/settings`;
      const patch = body => handle.app.dispatch('PATCH', endpoint, body);
      assert.deepEqual((await patch({tools: ['view']})).tools, ['view']);
      await handle.close();
      const tightened = {...profile, tools: ['team_event']};
      handle = fixture('agent-narrowed-preset', transport,
        {profiles: {...configuration.profiles, alpha: tightened}});
      const current = await handle.get(endpoint);
      assert.deepEqual(current.tools, []);
      assert.deepEqual(current.defaults.tools, ['team_event']);
      await assert.rejects(patch({tools: ['view']}), {code: 'permission'});
      const run = await handle.post(`${session}/run`, {agent: 'A', prompt: 'use only fixed tools'});
      assert.equal(run.status, 'ended');
      assert.equal(requests.length, 2);
      const state = await handle.get(`${session}/state`);
      assert.deepEqual(state.messages.map(message => message.body), ['still connected']);
      assert.equal(state.agents[0].state, 'idle');
      const denied = await handle.post(`${session}/run`, {agent: 'A', prompt: 'try retired tool'});
      assert.equal(denied.status, 'error');
      assert.equal(requests.length, 3);
      for (const wire of requests) {
        assert.deepEqual(wire.tools.map(tool => tool.function.name).sort(), [...current.core_tools].sort());
      }
    } finally { await handle.close(); }
  });

  await test('会话任务权限：旧配置与覆盖不注册任务原语，伪造调用未写入，用户命令可用', async () => {
    const legacyTools = [...tools, 'new_task', 'satisfy_task'];
    const profile = {...settings, tools: legacyTools};
    const calls = [];
    let taskId;
    const handle = fixture('user-task-authority', async (url, request) => {
      const wire = JSON.parse(request.body);
      calls.push(wire.tools.map(tool => tool.function.name));
      const input = wire.messages.filter(message => message.role === 'user').at(-1).content;
      return input === 'forge create' ?
        callReply('new_task', {action: 'create', title: '伪造', goal: '伪造', acceptance: '伪造'}, 'forge-create') :
        callReply('satisfy_task', {action: 'close', task_id: taskId, evidence: '伪造'}, 'forge-close');
    }, {profiles: {record: profile, alpha: profile, beta: profile}});
    try {
      const {id} = await handle.post(BASE, {title: '用户权限', agents: ['A']});
      const session = `${BASE}/${id}`;
      const endpoint = `${session}/agents/A/settings`;
      const {store} = handle.app.conversationApps.get(id);
      store.put('agent-settings:A', {tools: ['new_task', 'satisfy_task', 'view']});
      const catalog = await handle.get(BASE);
      assert.deepEqual(catalog.presets.find(preset => preset.id === 'A').tools, tools);
      const effective = await handle.get(endpoint);
      assert.deepEqual(effective.tools, ['view']);
      for (const name of ['new_task', 'satisfy_task']) {
        assert(!effective.available_tools.includes(name));
        await assert.rejects(handle.app.dispatch('PATCH', endpoint, {tools: [name]}), {code: 'permission'});
      }
      await assert.rejects(handle.post(`${session}/chat`, {text: '普通聊天', grant: {kind: 'new_task'}}), {code: 'chat'});
      await assert.rejects(handle.post(`${session}/grants`, {kind: 'new_task', message: '伪造授权'}), {code: 'not_found'});
      await assert.rejects(handle.post(`${session}/tasks`, {title: '直接创建'}), {code: 'not_found'});
      assert.equal((await handle.post(`${session}/run`, {agent: 'A', prompt: 'forge create'})).status, 'error');
      assert.deepEqual(await handle.get(`${session}/tasks`), []);
      ({task: {id: taskId}} = await handle.post(`${session}/chat`, {text: '/new_task 用户创建 @A', run: false}));
      await assert.rejects(handle.post(`${session}/tasks/${taskId}/close`, {evidence: '直接结项'}), {code: 'not_found'});
      assert.equal((await handle.post(`${session}/run`, {agent: 'A', prompt: 'forge close'})).status, 'error');
      assert.equal((await handle.get(`${session}/tasks/${taskId}`)).status, 'active');
      await handle.post(`${session}/chat`, {text: `/satisfy_task ${taskId} 用户确认`, run: false});
      assert.equal((await handle.get(`${session}/tasks/${taskId}`)).status, 'done');
      assert.equal(calls.length, 2);
      for (const names of calls) assert.deepEqual(names.sort(), [...effective.core_tools, 'view'].sort());
    } finally { await handle.close(); }
  });

  await test('会话：预设取自实际配置，只能创建空白队伍，不创建任务或运行模型', async () => {
    const {presets, profiles} = loadProfiles(path.join(root, 'configs/teamharness.example.json'));
    for (const profile of Object.values(presets)) assert.equal(profiles[profile].network, false);
    const {get, post, close} = fixture('conversation-create');
    try {
      const catalog = await get(BASE);
      assert.deepEqual(catalog.sessions.map(session => session.id), ['default']);
      assert.deepEqual(catalog.presets.find(preset => preset.id === 'B'),
        {id: 'B', profile: 'beta', model: 'beta-fixture', tools, network: false, run_status: 'offline'});
      assert(!JSON.stringify(catalog).includes('credential_ref'));
      for (const agents of [[], ['A', 'A'], ['inexistent']]) {
        await assert.rejects(post(BASE, {title: '非法', agents}), {code: 'agent'});
      }
      await assert.rejects(post(BASE, {title: '非法', agents: ['A'], task: '不可建任务'}), {code: 'conversation'});
      const created = await post(BASE, {title: ' 新队伍 ', agents: ['B', 'C']});
      assert.equal(created.title, '新队伍');
      const state = await get(`${BASE}/${created.id}/state`);
      assert.deepEqual(state.participants, ['B', 'C']);
      for (const area of ['tasks', 'events', 'stream', 'messages', 'running', 'queued']) {
        assert.deepEqual(state[area], [], area);
      }
      assert.equal(state.can_run, false);
      await assert.rejects(post(`${BASE}/${created.id}/run`, {agent: 'B'}), {code: 'network'});
      await assert.rejects(post(`${BASE}/${created.id}/chat`, {text: '/add_agent @D'}), {code: 'agent'});
      await assert.rejects(get(`${BASE}/not-a-session/state`), {code: 'not_found'});
    } finally { await close(); }
  });

  await test('会话：线上预设缺凭据时记录消息并报告原因', async () => {
    const {presets, profiles, active} = loadProfiles(path.join(root, 'configs/teamharness.example.json'));
    const online = 'fixture-online';
    const fixtureKey = 'HARNESS_CONVERSATION_TEST_MISSING_CREDENTIAL';
    assert.equal(process.env[fixtureKey], undefined);
    const {get, post, close} = fixture('conversation-live-status', undefined, {
      profiles: {...profiles, [online]: config({...settings, network: true, tools, credential_ref: `env:${fixtureKey}`})},
      presets: {...presets, 'DeepSeek-A': online, 'DeepSeek-B': online},
      defaultProfile: active,
    });
    try {
      const catalog = await get(BASE);
      assert(!JSON.stringify(catalog).includes(fixtureKey));
      assert.equal(catalog.presets.find(preset => preset.id === 'DeepSeek-A').run_status, 'missing_credential');
      assert.equal(catalog.presets.find(preset => preset.id === 'A').run_status, 'offline');
      const session = await post(BASE, {title: '线上队伍', agents: ['DeepSeek-A']});
      const endpoint = `${BASE}/${session.id}`;
      const result = await post(`${endpoint}/chat`, {text: 'save without dispatch'});
      assert.equal(result.deferred, true);
      assert.equal(result.run_status, 'missing_credential');
      const state = await get(`${endpoint}/state`);
      assert.equal(state.run_status, 'missing_credential');
      assert.equal(state.agents[0].can_run, false);
      assert.deepEqual(state.queued.map(([agent]) => agent), ['DeepSeek-A']);
      assert.deepEqual(state.messages.map(message => message.body), ['save without dispatch']);
      await assert.rejects(post(`${endpoint}/run`, {agent: 'DeepSeek-A'}), {code: 'missing_key'});
    } finally { await close(); }
  });

  await test('会话：聊天、任务、事项、点对点、成员和倒排检索不串库，重开保留默认和新会话', async () => {
    let handle = fixture('conversation-data');
    try {
      const left = await handle.post(BASE, {title: '甲', agents: ['A', 'B']});
      const right = await handle.post(BASE, {title: '乙', agents: ['B']});
      const leftPath = `${BASE}/${left.id}`;
      const rightPath = `${BASE}/${right.id}`;
      await handle.post('/api/v2/chat', {text: 'legacy-only-marker', run: false});
      await handle.post(leftPath + '/chat', {text: 'left-only-marker', run: false});
      const task = await handle.post(leftPath + '/chat', {text: '/new_task 甲专属任务 @A', run: false});
      const event = await handle.post(leftPath + '/chat', {text: `/event 甲专属事项 @B --task ${task.task.id}`, run: false});
      assert.equal(event.event.task_id, task.task.id);
      await handle.post(leftPath + '/chat', {text: '/add_agent @C'});
      const ledger = handle.app.conversationApps.get(left.id).application.ledger;
      const send = ledgerTools(ledger, {actor: 'A', participants: ['A', 'B', 'C']})
        .find(tool => tool.name === 'send_message_to_team_member');
      const sent = await send.execute('conversation-direct', {
        action: 'send', targets: ['B'], text: 'private-marker',
      });
      assert.equal(sent.details.ok, true, sent.content[0].text);
      await handle.close();
      handle = fixture('conversation-data');
      const {get, post} = handle;
      assert.equal((await get(BASE)).sessions.length, 3);
      const legacy = await get('/api/v2/state');
      assert.deepEqual(await get(`${BASE}/default/state`), legacy);
      assert.deepEqual(legacy.messages.map(message => message.body), ['legacy-only-marker']);
      const leftState = await get(leftPath + '/state');
      const rightState = await get(rightPath + '/state');
      assert.deepEqual(leftState.participants, ['A', 'B', 'C']);
      assert.deepEqual(rightState.participants, ['B']);
      assert.equal(leftState.tasks.length, 1);
      assert.equal(leftState.events.length, 1);
      assert(leftState.messages.some(message => message.kind === 'direct' && message.body === 'private-marker'));
      assert(leftState.stream.some(row => row.kind === 'direct_exchange'));
      for (const area of ['tasks', 'events', 'stream', 'messages']) assert.deepEqual(rightState[area], []);
      for (const query of ['left-only-marker', '甲专属任务', '甲专属事项']) {
        assert((await post(leftPath + '/view', {query})).hits.length);
        assert.deepEqual((await post(rightPath + '/view', {query})).hits, []);
      }
      assert.deepEqual((await post(leftPath + '/view', {query: 'private-marker'})).hits, []);
      await assert.rejects(get(`${rightPath}/tasks/${task.task.id}`), {code: 'not_found'});
      await assert.rejects(get(`${rightPath}/events/${event.event.id}`), {code: 'not_found'});
    } finally { await handle.close(); }
  });

  await test('会话：并行执行只停止当前会话，按 Agent 使用 profile，运行历史单独检索', async () => {
    const requests = [];
    let bothStarted;
    const started = new Promise(resolve => { bothStarted = resolve; });
    const handle = fixture('conversation-runtime', async (url, request) => {
      if (requests.length >= 2) return reply('right result repeated')();
      return new Promise((resolve, reject) => {
        requests.push({wire: JSON.parse(request.body), finish: () => resolve(reply('right result')())});
        request.signal.addEventListener('abort', () => reject(request.signal.reason), {once: true});
        if (requests.length === 2) bothStarted();
      });
    });
    try {
      const {post, get} = handle;
      const left = await post(BASE, {title: '左', agents: ['A', 'B']});
      const right = await post(BASE, {title: '右', agents: ['B']});
      const leftPath = `${BASE}/${left.id}`;
      const rightPath = `${BASE}/${right.id}`;
      const runs = Promise.all([
        post(leftPath + '/run', {agent: 'A', prompt: 'left runtime marker'}),
        post(rightPath + '/run', {agent: 'B', prompt: 'right runtime marker'})
      ]);
      void runs.catch(() => {});
      await Promise.race([started, runs.then(() => assert.fail('transport was not reached for both runs'))]);
      try {
        assert.deepEqual((await get(leftPath + '/state')).running, ['A']);
        assert.deepEqual((await get(rightPath + '/state')).running, ['B']);
        const stopped = await post(leftPath + '/stop', {});
        assert.equal(stopped.stopped.length, 1);
        assert.deepEqual((await get(rightPath + '/state')).running, ['B']);
      } finally {
        for (const request of requests) request.finish();
        await runs;
      }
      for (const [prefix, model] of [['alpha', 'alpha-fixture'], ['beta', 'beta-fixture']]) {
        const {wire} = requests.find(request => request.wire.model === model);
        assert(wire.messages.some(message => message.role === 'system' &&
          message.content.includes(`${prefix} system`)));
        assert.equal(wire.tools.length, tools.length);
      }
      const result = await post(rightPath + '/view', {include_session: ['B']});
      assert.doesNotMatch(JSON.stringify(result.sessions), /right result|Harness 内部提醒/);
      await assert.rejects(post(leftPath + '/view', {include_session: ['B']}), {code: 'not_found'});
      assert.deepEqual((await get('/api/v2/state')).running, []);
    } finally { await handle.close(); }
  });
}
