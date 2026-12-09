import {pi} from '../infrastructure/pi.mjs';
import {complete, assistant} from '../infrastructure/provider.mjs';
import {ensure, redact} from '../infrastructure/config.mjs';
import {validate} from '../infrastructure/tools.mjs';
import {modelFailure, toolFailure} from '../infrastructure/trace.mjs';

function orderChannelResults(context) {
  const messages = [...context.messages];
  for (const [index, message] of messages.entries()) {
    if (!message.teamConflictCallId) continue;
    let start = index;
    while (start > 0 && messages[start - 1].role === 'toolResult') start--;
    const offset = messages.slice(start, index).findIndex(result =>
      result.toolCallId === message.teamConflictCallId);
    ensure(offset !== -1, 'context', '公开发言缺少对应的信道冲突工具响应');
    const [conflict] = messages.splice(start + offset, 1);
    messages.splice(index - 1, 0, conflict);
  }
  return {...context, messages};
}

export async function createAgent(settings, {transport, messages = [], tools = [], onEvent = () => {}, beforeRequest,
  recoverableTools = [], terminalTools = [], preloadNext, bareFinalReminder, onFailure, onProviderContext} = {}) {
  const {Agent, Stream} = await pi();
  let turns = 0;
  let toolError = false;
  let stoppedByTool = false;
  let reminded = false;
  let steeringRequest = false;
  let channelConflict;
  const repairs = new Map();
  const pendingRepairs = new Set();
  const toolArguments = new Map();
  const skippedTools = new Map();
  const canRepair = (name, args, result) => {
    if (!recoverableTools.includes(name) || result?.details?.unknown) return false;
    if (result?.details?.recoverable === true) return true;
    const tool = tools.find(candidate => candidate.name === name);
    try { validate(tool.parameters, args); } catch { return true; }
    return false;
  };
  const streamFn = (model, context, options) => {
    const stream = new Stream();
    queueMicrotask(async () => {
      let result;
      let duringProvider = false;
      try {
        ensure(!toolError, 'tool_error', '工具调用失败，停止；未把后续普通回复视为成功');
        await beforeRequest?.();
        if (!steeringRequest) ensure(++turns <= settings.max_turns, 'turn_limit', '已达 max_turns，停止');
        steeringRequest = false;
        const outbound = onProviderContext ? orderChannelResults(context) : context;
        ensure(JSON.stringify(outbound).length <= settings.max_context_chars, 'context_limit', '上下文达到限制；未静默裁剪目标');
        duringProvider = true;
        result = await complete(settings, outbound, options?.signal, transport);
        duringProvider = false;
        onProviderContext?.(outbound);
        ensure(!pendingRepairs.size || result.stopReason === 'toolUse', 'tool_error', '原生提交尚未修复，不能用普通回复掩盖失败');
        if (bareFinalReminder && !result.content.some(block => block.type === 'toolCall')) {
          result = {...result, teamInternal: true};
        }
        stream.push({type: 'done', reason: result.stopReason, message: result});
      } catch (error) {
        onFailure?.(modelFailure(error.code, duringProvider,
          tools.find(tool => tool.name === error.toolName)?.name));
        result = assistant(settings);
        result.stopReason = options?.signal?.aborted ? 'aborted' : 'error';
        result.errorMessage = `${typeof error.code === 'string' ? error.code : error.name}: ${redact(error.message)}`;
        stream.push({type: 'error', reason: result.stopReason, error: result});
      }
      stream.end(result);
    });
    return stream;
  };
  const agent = new Agent({initialState: {systemPrompt: settings.system_prompt,
    model: {id: settings.model, api: settings.api, provider: settings.provider_id},
    tools, messages: structuredClone(messages)}, streamFn, toolExecution: 'sequential',
    prepareNextTurnWithContext: preloadNext ? () => {
      const pending = preloadNext();
      if (!channelConflict) return {messages: pending};
      const {callId, message} = channelConflict;
      channelConflict = undefined;
      return {messages: [{...message, teamConflictCallId: callId}, ...pending.filter(preload =>
        preload.teamBroadcastSeq !== message.teamBroadcastSeq)]};
    } : undefined,
    finishTurn: ({message}, signal) => {
      if (stoppedByTool) return {action: 'end'};
      if (signal?.aborted || !message.teamInternal || message.stopReason !== 'stop' ||
        !message.content.some(block => block.type === 'text' && block.text.trim())) return;
      if (reminded) return {action: 'end'};
      reminded = true;
      steeringRequest = true;
      agent.steer({role: 'user', content: [{type: 'text', text: bareFinalReminder}],
        timestamp: Date.now(), teamInternal: true});
      return {action: 'continue'};
    },
    beforeToolCall: async ({toolCall, args}) => {
      ensure(!toolError, 'tool_error', '前序工具失败，停止后续调用');
      await beforeRequest?.();
      if (stoppedByTool) {
        skippedTools.set(toolCall.id, 'stop');
        return {block: true, reason: 'Agent 已停止工作'};
      }
      const publicSpeech = toolCall.name === 'broadcast_to_team' && args.audience === 'user';
      const endsTurn = terminalTools.includes(toolCall.name) ||
        (toolCall.name === 'satisfy_item' && args.wait_for_review !== false);
      if (channelConflict && (publicSpeech || endsTurn)) {
        skippedTools.set(toolCall.id, 'channel_conflict');
        return {block: true, reason: '已跳过，请先处理本批次的公开发言冲突'};
      }
    },
    afterToolCall: context => {
      const speech = context.result.details?.channelMessage;
      if (speech) {
        channelConflict = {callId: context.toolCall.id, message: speech};
        return {isError: true, terminate: false};
      }
      if (context.isError || context.result.details?.ok === false) {
        return {isError: true, terminate: !canRepair(context.toolCall.name, context.args, context.result)};
      }
      stoppedByTool = terminalTools.includes(context.toolCall.name) ||
        Boolean(bareFinalReminder && context.result.details?.endTurn);
    }});
  agent.subscribe(event => {
    if (event.type === 'tool_execution_start') toolArguments.set(event.toolCallId, event.args);
    if (event.type === 'tool_execution_end') {
      const skipped = skippedTools.get(event.toolCallId);
      skippedTools.delete(event.toolCallId);
      if (skipped === 'stop') event.skippedAfterStop = true;
      if (skipped === 'channel_conflict') event.skippedAfterChannelConflict = true;
      const args = toolArguments.get(event.toolCallId);
      toolArguments.delete(event.toolCallId);
      if (skipped) return onEvent(event);
      if (event.result?.details?.channelMessage) {
        event.recoverable = true;
      } else if (event.isError || event.result?.details?.ok === false) {
        const tool = tools.find(candidate => candidate.name === event.toolName);
        if (tool && !event.result?.details?.unknown) {
          try { validate(tool.parameters, args); }
          catch { event.invalidArguments = true; }
        }
        const count = (repairs.get(event.toolName) || 0) + 1;
        event.recoverable = canRepair(event.toolName, event.args, event.result) && count <= 2;
        if (event.recoverable) {
          repairs.set(event.toolName, count);
          pendingRepairs.add(event.toolName);
        } else toolError = true;
      } else pendingRepairs.delete(event.toolName);
    }
    return onEvent(event);
  });
  return agent;
}

export async function runAgent(settings, prompt, options = {}) {
  const events = [];
  let requestFailure;
  const agent = await createAgent(settings, {...options, onFailure: failure => { requestFailure = failure; },
    onEvent: async event => {
      events.push(event);
      await options.onEvent?.(event);
    }});
  const abort = () => agent.abort();
  options.signal?.addEventListener('abort', abort, {once: true});
  try {
    if (options.signal?.aborted) return {status: 'cancelled', messages: agent.state.messages, events};
    await agent.prompt(prompt);
    const final = agent.state.messages.filter(message => message.role === 'assistant').at(-1);
    const unresolved = new Set();
    let fatalTool;
    for (const event of events) {
      if (event.type !== 'tool_execution_end' || event.skippedAfterStop || event.skippedAfterChannelConflict ||
        event.result?.details?.channelMessage) continue;
      if (event.isError || event.result?.details?.ok === false) {
        if (!event.recoverable) {
          fatalTool = event;
          break;
        }
        unresolved.add(event.toolName);
      } else unresolved.delete(event.toolName);
    }
    const toolFailed = fatalTool || unresolved.size > 0;
    const terminalTool = final?.stopReason === 'toolUse' && events.findLast(event =>
      event.type === 'tool_execution_end' && (options.terminalTools?.includes(event.toolName) ||
        options.bareFinalReminder && event.result?.details?.endTurn) &&
      !event.isError && event.result?.details?.ok === true);
    const status = final?.stopReason === 'aborted' ? 'cancelled' :
      toolFailed || (final?.stopReason !== 'stop' && !terminalTool) ? 'error' : 'ended';
    const toolCode = fatalTool?.result?.details?.code;
    const toolName = fatalTool?.toolName ?? [...unresolved].join(', ');
    const error = final?.errorMessage ||
      (toolFailed ? `tool_error: ${toolName} 调用失败${toolCode ? ` (${toolCode})` : ''}` : undefined) ||
      (status === 'error' && final?.stopReason === 'length' ? 'output_limit: 模型达到输出上限' : undefined);
    if (status === 'error') {
      const failure = fatalTool ? {code: toolFailure(fatalTool), tool_name: fatalTool.toolName} :
        final?.stopReason === 'length' ? {code: 'output_limit'} :
        toolFailed ? {code: 'tool_error'} : requestFailure;
      options.onFailure?.(failure);
    }
    return {status, error: error && redact(error), messages: agent.state.messages, events, review: '未独立互审',
      ...(status === 'ended' && terminalTool ? {terminatedBy: terminalTool.toolName} : {})};
  } finally {
    options.signal?.removeEventListener('abort', abort);
  }
}

export const piAgentKernel = {execute: runAgent};
