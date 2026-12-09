
export interface Task {
  id: string;
  title: string;
  goal: string;
  acceptance: string;
  status: string;
  owner: string;
  priority: number;
  revision: number;
  created_at: number;
  close_evidence?: string | null;
}

export interface LedgerEvent {
  id: string;
  title: string;
  spec: string;
  kind: string;
  status: string;
  assignee: string[];
  task_id?: string | null;
  revision: number;
}

export interface MessagePoint {
  id: string;
  text: string;
}

export interface DirectMessage {
  id: string;
  kind: string;
  source: string;
  targets: string[];
  created_at: number;
  task_id?: string | null;
  event_id?: string | null;
  points?: MessagePoint[];
  body: string;
}

export interface StreamEntry {
  seq: number;
  kind: string;
  source?: string;
  at: number;
  summary: string;
  payload?: {
    help?: string;
    message?: {body?: string};
  };
}

export interface AgentState {
  agent: string;
  state: string;
  chat_cursor: number;
  inbox_cursor: number;
  can_run?: boolean;
}

export interface Conversation {
  id: string;
  title: string;
  created_at: number | null;
}

export interface AgentPreset {
  id: string;
  profile: string;
  model: string;
  tools: string[];
  network: boolean;
}

interface AgentSettingsValues {
  tools: string[];
  agents_md: string;
}

export interface AgentSettings extends AgentSettingsValues {
  available_tools: string[];
  core_tools?: string[];
  defaults: AgentSettingsValues;
}

export interface AgentSettingsPatch {
  tools?: string[] | null;
  agents_md?: string | null;
}

export interface ConversationCatalog {
  sessions: Conversation[];
  presets: AgentPreset[];
}

export interface HarnessState {
  can_run: boolean;
  participants: string[];
  tasks: Task[];
  events: LedgerEvent[];
  messages: DirectMessage[];
  stream: StreamEntry[];
  agents: AgentState[];
  running: string[];
  queued: string[];
}

export interface SearchHit {
  kind: string;
  ref_id?: string;
  source?: string;
  summary: string;
}

export interface SearchSession {
  agent: string;
  session_id: string;
  messages: {role: string; text: string}[];
}

export interface SearchResult {
  hits: SearchHit[];
  sessions?: SearchSession[];
}

export interface ChatResult {
  kind?: string;
  deferred: boolean;
}

function hasReceiptId(value: unknown) {
  return value !== null && typeof value === "object" && "id" in value &&
    typeof value.id === "string" && value.id.length > 0;
}

function chatReceipt(value: unknown, text: string): value is ChatResult {
  if (value === null || typeof value !== "object" || !("deferred" in value) ||
      typeof value.deferred !== "boolean") return false;
  const command = /^\/([a-z_]+)(?:\s|$)/i.exec(text.trim())?.[1].toLowerCase();
  if (!command) return !("kind" in value) && "message" in value && hasReceiptId(value.message);
  if (!("kind" in value) || value.kind !== command) return false;
  return command !== "new_task" || (
    "task" in value && hasReceiptId(value.task) && "message" in value && hasReceiptId(value.message)
  );
}

async function request<T>(
  path: string,
  init?: RequestInit,
  validate?: (value: unknown) => boolean,
  invalidResponse = "聊天回执不完整，发送结果未确认",
  invalidJson = "无法解码聊天回执，发送结果未确认",
): Promise<T> {
  const response = await fetch(`/api/${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null) as {error?: string; message?: string} | null;
    throw new Error(`${detail?.error ?? response.status}: ${detail?.message ?? ""}`);
  }
  const data: unknown = await response.json().catch((reason: unknown) => {
    if (validate) throw new Error(invalidJson, {cause: reason});
    return {};
  });
  if (validate && !validate(data)) throw new Error(invalidResponse);
  return data as T;
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function settingsValues(value: unknown): value is AgentSettingsValues {
  return value !== null && typeof value === "object" &&
    "tools" in value && stringList(value.tools) &&
    "agents_md" in value && typeof value.agents_md === "string";
}

function agentSettingsRequest(path: string, init: RequestInit) {
  const invalidResponse = "Agent 设置响应无效";
  return request<AgentSettings>(path, init, (value) =>
    settingsValues(value) && "available_tools" in value && stringList(value.available_tools) &&
    (!("core_tools" in value) || stringList(value.core_tools)) &&
    "defaults" in value && settingsValues(value.defaults), invalidResponse, invalidResponse);
}

export const conversations = {
  list: () => request<ConversationCatalog>("v2/conversations"),
  create: (title: string, agents: string[]) =>
    request<Conversation>("v2/conversations", {
      method: "POST",
      body: JSON.stringify({title, agents}),
    }),
};

export function conversationApi(sessionId: string) {
  const prefix = `v2/conversations/${encodeURIComponent(sessionId)}`;
  const settingsPath = (agent: string) => `${prefix}/agents/${encodeURIComponent(agent)}/settings`;
  return {
    state: () => request<HarnessState>(`${prefix}/state`),
    agentSettings: (agent: string, signal: AbortSignal) =>
      agentSettingsRequest(settingsPath(agent), {signal, cache: "no-store"}),
    updateAgentSettings: (agent: string, patch: AgentSettingsPatch) =>
      agentSettingsRequest(settingsPath(agent), {method: "PATCH", body: JSON.stringify(patch)}),
    trace: (signal: AbortSignal) => request<ConversationTrace>(`${prefix}/trace?recent=1&limit=200`, {signal}),
    chat: (text: string, requestId?: string) =>
      request<ChatResult>(`${prefix}/chat`, {
        method: "POST",
        body: JSON.stringify({text, run: true, request_id: requestId}),
      }, (value) => chatReceipt(value, text)),
    stop: () =>
      request<{stopped: string[]}>(`${prefix}/stop`, {
        method: "POST",
        body: JSON.stringify({}),
      }),
    run: (agent: string) =>
      request<unknown>(`${prefix}/run`, {
        method: "POST",
        body: JSON.stringify({agent}),
      }),
    view: (query: string, include_session: string[]) =>
      request<SearchResult>(`${prefix}/view`, {
        method: "POST",
        body: JSON.stringify({query, include_session, limit: 30}),
      }),
  };
}

export const COMMAND_LABELS: Record<string, string> = {
  new_task: "任务已建立",
  satisfy_task: "任务已结项",
  event: "事项已建立",
  add_agent: "Agent 已加入",
  remove_agent: "Agent 已移出",
  list_agent: "成员列表已写入对话",
  stop: "已提交硬停止",
  help: "帮助已写入对话",
};

export const STATUS_LABELS: Record<string, string> = {
  active: "进行中",
  proposed: "待开始",
  working: "处理中",
  review_pending: "待核查",
  done: "已结项",
  rejected: "已驳回",
  cancelled: "已取消",
  idle: "空闲",
  running: "运行中",
  waiting: "等待中",
  error: "错误",
  interrupted: "已停止",
};

export function statusLabel(status: string) {
  return STATUS_LABELS[status] ?? status;
}

const HUMAN_LABEL = "我";

export function streamLabel({kind, source}: Pick<StreamEntry, "kind" | "source">) {
  if (kind === "user") return HUMAN_LABEL;
  if (kind === "system") return "系统";
  if (kind === "direct_exchange") return "点对点";
  if (kind === "handoff") return `${source ?? "Agent"} → ${HUMAN_LABEL}`;
  if (source === "user") return "工作流";
  return source ?? "Harness";
}

export function streamSummary({kind, source, summary}: Pick<StreamEntry, "kind" | "source" | "summary">) {
  if (source !== "user") return summary;
  if (kind === "user") return summary === "user 在群聊发言" ? "群聊发言" : summary;
  if (kind.startsWith("task_") || kind.startsWith("event_")) {
    return summary.replace(/^user /, "");
  }
  if (kind === "agent_added" || kind === "agent_removed") {
    return summary.replace(/^用户把 /, "");
  }
  return summary;
}

export function clock(value: number) {
  if (!value) return "";
  return new Date(Number(value)).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });
}
import type { ConversationTrace } from "./trace-protocol.generated";
export type { TraceEvent } from "./trace-protocol.generated";
