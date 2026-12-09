import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {basicTools, ToolPool, objectSchema} from '../src/infrastructure/tools.mjs';
import {runAgent} from '../src/application/agent.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {Runtime} from '../src/application/runtime.mjs';
import {reply, callReply} from './accept.mjs';

export async function executionTests(stage, test, settings, directory) {
  const allowed = {...settings, tools: ['read', 'write', 'edit', 'exec']};
  if (stage === 'P2' || stage === 'all') {
    await test('P2 参数先验、路径/链接越界、旧内容不匹配不覆盖', async () => {
      const pool = basicTools(allowed);
      assert.equal((await pool.invoke('write', {path: 'fixture.txt', content: 'old'})).ok, true);
      assert.equal((await pool.invoke('edit', {path: 'fixture.txt', old: 'missing', replacement: 'wrong'})).ok, false);
      assert.equal(fs.readFileSync(path.join(directory, 'fixture.txt'), 'utf8'), 'old');
      assert.equal((await pool.invoke('read', {path: '../README.md'})).error.code, 'path_escape');
      fs.symlinkSync(path.dirname(directory), path.join(directory, 'outside'));
      assert.equal((await pool.invoke('read', {path: 'outside/README.md'})).error.code, 'symlink');
      let called = false;
      const custom = new ToolPool({...settings, tools: ['custom']});
      custom.register('custom', 'test', objectSchema({name: {type: 'string'}}), () => { called = true; });
      assert.equal((await custom.invoke('custom', {name: 42})).ok, false);
      assert.equal(called, false);
      const hanging = new ToolPool({...settings, timeout_ms: 10, tools: ['wait']});
      hanging.register('wait', 'test timeout', objectSchema({}), async () => new Promise(() => {}));
      const timeout = await hanging.invoke('wait', {});
      assert.equal(timeout.error.code, 'tool_timeout');
      assert.equal(timeout.unknown, true);
    });
    await test('P2 exec拒绝shell、非零失败、取消不写、输出限长', async () => {
      const pool = basicTools(allowed);
      assert.equal((await pool.invoke('exec', {command: '/bin/sh', args: ['-c', 'echo unsafe']})).ok, false);
      assert.equal((await pool.invoke('exec', {command: '/usr/bin/false', args: []})).ok, false);
      assert.equal((await pool.invoke('exec', {command: '/bin/echo', args: ['ok']})).ok, true);
      const controller = new AbortController(); controller.abort();
      assert.equal((await pool.invoke('write', {path: 'cancelled.txt', content: 'x'}, {signal: controller.signal})).ok, false);
      assert(!fs.existsSync(path.join(directory, 'cancelled.txt')));
      fs.writeFileSync(path.join(directory, 'large.txt'), 'x'.repeat(30000));
      const result = await pool.invoke('read', {path: 'large.txt'});
      assert(result.result.length <= 20000);
      assert(result.truncated);
    });
  }
  if (stage === 'P3' || stage === 'all') {
    await test('P3 Pi本地循环 read→edit→read→final，核对落盘结果', async () => {
      fs.writeFileSync(path.join(directory, 'loop.txt'), '2+2=5');
      const calls = [['read', {path: 'loop.txt'}], ['edit', {path: 'loop.txt', old: '5', replacement: '4'}],
        ['read', {path: 'loop.txt'}]];
      let index = 0;
      let wireTools;
      const result = await runAgent(allowed, '修正并核对fixture', {
        tools: basicTools(allowed).agentTools(), transport: async (url, request) => {
          wireTools = JSON.parse(request.body).tools;
          if (index < calls.length) {
            const [name, args] = calls[index++];
            return callReply(name, args, `call-${index}`);
          }
          return reply('已核对')();
        }});
      assert.equal(result.status, 'ended');
      assert(wireTools.some(tool => tool.function.name === 'read'));
      assert.equal(fs.readFileSync(path.join(directory, 'loop.txt'), 'utf8'), '2+2=4');
      assert.equal(result.messages.filter(message => message.role === 'toolResult').length, 3);
    });
    await test('P3 读失败停止、无限调用受max_turns限制、上下文显式停止', async () => {
      const failed = await runAgent(allowed, 'read', {tools: basicTools(allowed).agentTools(),
        transport: async () => callReply('read', {path: 'nonexistent'})});
      assert.equal(failed.status, 'error');
      let invalidCalls = 0;
      const invalid = await runAgent(allowed, 'bad args', {tools: basicTools(allowed).agentTools(),
        transport: async () => invalidCalls++ === 0 ?
          callReply('edit', {path: 'loop.txt', old: '4', new: '5'}) : reply('伪装成功')()});
      assert.equal(invalid.status, 'error');
      assert.equal(invalidCalls, 1);
      assert.equal(fs.readFileSync(path.join(directory, 'loop.txt'), 'utf8'), '2+2=4');
      const limited = await runAgent({...allowed, max_turns: 2}, 'loop', {tools: basicTools(allowed).agentTools(),
        transport: async () => callReply('read', {path: 'loop.txt'}, `id-${Math.random()}`)});
      assert.equal(limited.status, 'error');
      assert(limited.error.includes('turn_limit'));
      const context = await runAgent({...settings, max_context_chars: 10}, 'too long', {transport: reply()});
      assert.equal(context.status, 'error');
      assert(context.error.includes('context_limit'));
    });
  }
  if (stage === 'P4' || stage === 'all') {
    await test('P4 重开保留会话/工具证据且不重放写入，两会话隔离', async () => {
      const filename = path.join(directory, 'sessions.sqlite');
      let store = new Store(filename);
      let runtime = new Runtime(store);
      const first = runtime.session(allowed);
      const second = runtime.session(settings);
      let index = 0;
      await runtime.prompt(first.id, 'write once', {transport: async () =>
        index++ === 0 ? callReply('write', {path: 'once.txt', content: 'one'}) : reply()()});
      store.close();
      fs.writeFileSync(path.join(directory, 'once.txt'), 'externally checked');
      store = new Store(filename); runtime = new Runtime(store);
      assert(runtime.view(first.id).messages.some(message => message.role === 'toolResult'));
      assert.equal(runtime.view(second.id).messages.length, 0);
      await runtime.prompt(first.id, 'new turn', {transport: reply()});
      assert.equal(fs.readFileSync(path.join(directory, 'once.txt'), 'utf8'), 'externally checked');
      const uncertain = runtime.get(second.id);
      uncertain.status = 'running'; uncertain.pendingTools = ['unknown-write'];
      store.put(`session:${second.id}`, uncertain);
      await assert.rejects(runtime.prompt(second.id, 'retry', {transport: reply()}), /未知操作/);
      assert.throws(() => runtime.reconcile(second.id, ''), /证据/);
      runtime.reconcile(second.id, '人工比对输出文件，未见写入；进程已停');
      assert.equal(runtime.get(second.id).status, 'idle');
      store.close();
    });
  }
}
