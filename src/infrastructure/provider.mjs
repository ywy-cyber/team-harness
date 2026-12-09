import {createHash} from 'node:crypto';
import {ensure, HarnessError, resolveCredential} from './config.mjs';

const text = content => typeof content === 'string' ? content :
  (content || []).filter(block => block.type === 'text').map(block => block.text).join('\n');

function requestContext(settings, context) {
  const internalNames = new Map();
  const wireNames = new Map();
  const encode = name => {
    ensure(typeof name === 'string' && name.length > 0, 'tool_name', '工具名称须为非空字符串');
    if (internalNames.has(name)) return internalNames.get(name);
    const wire = /^[A-Za-z0-9_-]{1,64}$/.test(name) && !name.startsWith('fn_') ? name :
      `fn_${createHash('sha256').update(name).digest('hex').slice(0, 61)}`;
    ensure(!wireNames.has(wire) || wireNames.get(wire) === name, 'tool_name_collision', '工具名称映射冲突');
    internalNames.set(name, wire);
    wireNames.set(wire, name);
    return wire;
  };
  const toolMap = new Map();
  for (const message of context.messages.filter(message => message.role === 'system')) {
    for (const name of message.toolsRemoved || []) toolMap.delete(name);
    const added = new Set();
    for (const tool of message.toolsAdded || []) {
      ensure(!added.has(tool.name), 'tool_name_duplicate', '同批工具名称重复');
      added.add(tool.name);
      encode(tool.name);
      toolMap.set(tool.name, tool);
    }
  }
  const messages = context.messages.map(message => {
    if (message.role === 'system') return {role: 'system', content: text(message.content)};
    if (message.role === 'toolResult') return {role: 'tool', tool_call_id: message.toolCallId, content: text(message.content)};
    if (message.role === 'assistant') {
      const calls = message.content.filter(block => block.type === 'toolCall').map(block => ({
        id: block.id, type: 'function', function: {name: encode(block.name), arguments: JSON.stringify(block.arguments)}
      }));
      return {role: 'assistant', content: text(message.content) || null, ...(calls.length ? {tool_calls: calls} : {})};
    }
    return {role: 'user', content: text(message.content)};
  });
  const tools = [...toolMap.values()].map(tool => ({type: 'function',
    function: {name: encode(tool.name), description: tool.description, parameters: tool.parameters}}));
  const names = new Map([...toolMap.keys()].map(name => [encode(name), name]));
  return {names, request: {model: settings.model, messages, max_tokens: settings.max_output, stream: false,
    ...(tools.length ? {tools} : {})}};
}

export function wireRequest(settings, context) {
  return requestContext(settings, context).request;
}

export function assistant(settings, message = {}, stopReason = 'stop', names = new Map()) {
  const content = [];
  if (message.content) content.push({type: 'text', text: String(message.content)});
  if (stopReason === 'length' && message.tool_calls?.length) {
    const error = new HarnessError('truncated_tool_call', '模型达到输出上限，整批工具未执行');
    error.toolName = names.get(message.tool_calls[0]?.function?.name);
    throw error;
  }
  for (const call of message.tool_calls || []) {
    ensure(names.has(call.function?.name), 'unknown_tool', 'provider回调了未声明的工具名称');
    const name = names.get(call.function.name);
    const invalid = () => Object.assign(
      new HarnessError('malformed_tool_arguments', `${name} 的工具参数须为 JSON 对象字符串，整批工具未执行`),
      {toolName: name});
    if (typeof call.function.arguments !== 'string') throw invalid();
    let args;
    try { args = JSON.parse(call.function.arguments); } catch { throw invalid(); }
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid();
    content.push({type: 'toolCall', id: call.id, name, arguments: args});
  }
  return {role: 'assistant', content, api: settings.api, provider: settings.provider_id, model: settings.model,
    stopReason: content.some(block => block.type === 'toolCall') ? 'toolUse' : stopReason,
    usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}, timestamp: Date.now()};
}

export async function complete(settings, context, signal, transport) {
  ensure(transport || settings.network, 'network_denied', '默认禁止真实网络；需授权后显式配置 network');
  const key = transport ? 'injected-test-key' : resolveCredential(settings);
  ensure(key, 'missing_key', '服务端缺少所引用的模型凭据');
  const timeout = AbortSignal.timeout(settings.timeout_ms);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const {request, names} = requestContext(settings, context);
  const retryOutput = Math.min(request.max_tokens * 2, settings.length_retry_max_output ?? request.max_tokens);
  const send = async maxOutput => {
    combined.throwIfAborted();
    const response = await (transport || fetch)(settings.base_url.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST', headers: {'Content-Type': 'application/json', Authorization: `Bearer ${key}`},
      body: JSON.stringify({...request, max_tokens: maxOutput}), signal: combined, redirect: 'error'
    });
    ensure(response.ok, `http_${response.status}`, `provider HTTP ${response.status}；响应正文未写入日志`);
    const body = await response.json();
    combined.throwIfAborted();
    ensure(body.choices?.[0]?.message, 'response', '缺少 choices[0].message');
    return body.choices[0];
  };
  let choice = await send(request.max_tokens);
  if (choice.finish_reason === 'length' && retryOutput > request.max_tokens) {
    choice = await send(retryOutput);
  }
  return assistant(settings, choice.message, choice.finish_reason === 'length' ? 'length' : 'stop', names);
}
