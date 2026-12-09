import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {ensure, HarnessError} from './config.mjs';

export function validate(schema, value, label = '参数') {
  const kind = schema.type;
  if (kind === 'object') {
    ensure(value && typeof value === 'object' && !Array.isArray(value), 'arguments', `${label}须为对象`);
    for (const field of schema.required || []) ensure(Object.hasOwn(value, field), 'arguments', `缺少 ${label}.${field}`);
    for (const field of Object.keys(value)) {
      ensure(schema.properties?.[field] || schema.additionalProperties !== false, 'arguments', `未知 ${label}.${field}`);
      if (schema.properties?.[field]) validate(schema.properties[field], value[field], `${label}.${field}`);
    }
  } else if (kind === 'array') {
    ensure(Array.isArray(value), 'arguments', `${label}须为数组`);
    value.forEach(item => validate(schema.items, item, label));
  } else if (kind) ensure(typeof value === kind, 'arguments', `${label}须为${kind}`);
  if (schema.enum) ensure(schema.enum.includes(value), 'arguments', `${label}不在允许值中`);
}

export const objectSchema = properties => ({type: 'object', properties,
  required: Object.keys(properties), additionalProperties: false});
const string = {type: 'string'};
const toolLimit = 20000;

export function runProcess(command, args, {cwd, signal, timeout_ms, maxBuffer = toolLimit}) {
  ensure(process.platform !== 'win32', 'exec_denied', '进程组停止仅支持POSIX');
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {cwd, env: {PATH: '/usr/bin:/bin'}, detached: true,
      shell: false, stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '';
    let stderr = '';
    let failure;
    let spawnError;
    const stop = reason => {
      failure ||= reason;
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') spawnError = error; }
      }
    };
    const abort = () => stop('exec_cancelled');
    const timer = setTimeout(() => stop('tool_timeout'), timeout_ms);
    signal?.addEventListener('abort', abort, {once: true});
    if (signal?.aborted) abort();
    child.on('error', error => { spawnError = error; });
    for (const [stream, label] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) {
      stream.on('data', chunk => {
        if (label === 'stdout') stdout += chunk;
        else stderr += chunk;
        if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > maxBuffer) stop('output_limit');
      });
    }
    child.on('close', async code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      let stopped = !spawnError;
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') stopped = false; }
        for (let attempt = 0; attempt < 100; attempt++) {
          try { process.kill(-child.pid, 0); }
          catch (error) { stopped = error.code === 'ESRCH'; break; }
          stopped = false;
          await new Promise(done => setTimeout(done, 10));
        }
      }
      if (failure || spawnError || code !== 0 || !stopped) {
        const error = new HarnessError(failure || 'exec_failed', `进程结束: ${failure || code}; 进程组停止已核对:${stopped}`);
        error.stopped = stopped;
        reject(error);
      } else resolve({stdout, stderr, exit: 0, stopped: true});
    });
  });
}

export class ToolPool {
  constructor(settings) {
    this.settings = settings;
    this.registry = new Map();
  }
  register(name, description, schema, handler, {waitForStop = false} = {}) {
    ensure(!this.registry.has(name), 'tool', `重复工具 ${name}`);
    this.registry.set(name, {name, description, schema, handler, waitForStop});
  }
  async invoke(name, args, {signal} = {}) {
    let started = false;
    let timer;
    try {
      ensure(this.settings.tools.includes(name), 'permission', `工具未授权: ${name}`);
      const tool = this.registry.get(name);
      ensure(tool, 'tool', `未知工具: ${name}`);
      validate(tool.schema, args);
      signal?.throwIfAborted();
      const controller = new AbortController();
      const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const limit = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          if (!tool.waitForStop) reject(new HarnessError('tool_timeout', '工具超时；未知副作用需核对，未声称已撤销'));
        }, this.settings.timeout_ms);
      });
      started = true;
      const result = await Promise.race([tool.handler(args, combined), limit]);
      const serialized = typeof result === 'string' ? result : JSON.stringify(result);
      return {ok: true, result: serialized.slice(0, toolLimit), truncated: serialized.length > toolLimit};
    } catch (error) {
      return {ok: false, stopped: error.stopped === true,
        unknown: started && (error.stopped === false || error.stopped !== true && (signal?.aborted ||
          ['tool_timeout', 'AbortError', 'exec_cancelled'].includes(error.code || error.name))),
        error: {code: typeof error.code === 'string' ? error.code : error.name, message: error.message}};
    } finally { clearTimeout(timer); }
  }
  agentTools() {
    return [...this.registry.values()].filter(tool => this.settings.tools.includes(tool.name)).map(tool => ({
      name: tool.name, label: tool.name, description: tool.description, parameters: tool.schema,
      execute: async (id, args, signal) => {
        const result = await this.invoke(tool.name, args, {signal});
        return {content: [{type: 'text', text: JSON.stringify(result)}], details: result};
      }
    }));
  }
}

async function safePath(root, requested) {
  ensure(typeof requested === 'string' && requested.length > 0, 'path', '路径不能为空');
  const resolved = path.resolve(root, requested);
  const relative = path.relative(root, resolved);
  ensure(!relative.startsWith('..') && !path.isAbsolute(relative), 'path_escape', '路径越出授权工作区');
  let current = root;
  for (const piece of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, piece);
    try { ensure(!(await fs.lstat(current)).isSymbolicLink(), 'symlink', '拒绝符号链接路径'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return resolved;
}

export function basicTools(settings) {
  const pool = new ToolPool(settings);
  pool.register('read', '读取授权工作区内文本文件（限长）', objectSchema({path: string}), async ({path: requested}, signal) => {
    const filename = await safePath(settings.workspace, requested);
    const handle = await fs.open(filename, 'r');
    try {
      const buffer = Buffer.alloc(toolLimit + 1);
      signal?.throwIfAborted();
      const {bytesRead} = await handle.read(buffer, 0, buffer.length, 0);
      return {text: buffer.subarray(0, Math.min(bytesRead, toolLimit)).toString(), truncated: bytesRead > toolLimit};
    } finally { await handle.close(); }
  });
  pool.register('write', '创建或覆盖授权工作区的文本文件', objectSchema({path: string, content: string}),
    async ({path: requested, content}, signal) => {
      ensure(Buffer.byteLength(content) <= toolLimit, 'output_limit', '写入超过限长');
      const filename = await safePath(settings.workspace, requested);
      signal?.throwIfAborted();
      await fs.writeFile(filename, content, {signal, flag: 'w'});
      return {path: requested, bytes: Buffer.byteLength(content)};
    });
  pool.register('edit', '旧内容精确且唯一匹配时编辑文件', objectSchema({path: string, old: string, replacement: string}),
    async ({path: requested, old, replacement}, signal) => {
      ensure(old.length > 0, 'edit', 'old不能为空');
      const filename = await safePath(settings.workspace, requested);
      ensure((await fs.stat(filename)).size <= toolLimit, 'output_limit', '待编辑文件超过限长');
      const original = await fs.readFile(filename, 'utf8');
      ensure(original.split(old).length === 2, 'edit_mismatch', '旧内容不存在或不唯一；未覆盖');
      const result = original.replace(old, replacement);
      ensure(Buffer.byteLength(result) <= toolLimit, 'output_limit', '编辑后超过限长');
      signal?.throwIfAborted();
      await fs.writeFile(filename, result, {signal});
      return {path: requested, changed: true};
    });
  pool.register('exec', '无OS沙箱：只允许固定绝对路径的pwd/echo/true/false，不支持shell',
    objectSchema({command: string, args: {type: 'array', items: string}}), async ({command, args}, signal) => {
      ensure(['/bin/pwd', '/bin/echo', '/usr/bin/true', '/usr/bin/false'].includes(command),
        'exec_denied', '无可验证OS沙箱，拒绝任意shell/程序；仅允许固定无副作用命令');
      ensure(args.join('').length < 2000, 'arguments', 'exec参数过长');
      if (command !== '/bin/echo') ensure(args.length === 0, 'exec_denied', '此命令不允许参数');
      return runProcess(command, args, {cwd: settings.workspace, signal, timeout_ms: settings.timeout_ms});
    }, {waitForStop: true});
  return pool;
}
