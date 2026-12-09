"use client";

import { useEffect, useRef } from "react";
import { ArrowLeftRight, ChevronRight, Hash } from "lucide-react";

import { clock, streamLabel, streamSummary, type HarnessState, type StreamEntry } from "@/lib/harness-api";
import { cn } from "@/lib/utils";

function entryBody(entry: StreamEntry, conversation: boolean) {
  if (entry.kind === "system" && entry.payload?.help) return entry.payload.help;
  if (entry.kind === "handoff") return "已交还控制权";
  return (conversation ? entry.payload?.message?.body : undefined) ?? streamSummary(entry);
}

function MessageRow({ entry }: { entry: StreamEntry }) {
  const user = entry.kind === "user";
  const direct = entry.kind === "direct_exchange";
  const conversation = ["user", "speech", "chat"].includes(entry.kind);
  const Marker = direct ? ArrowLeftRight : conversation ? ChevronRight : Hash;

  return (
    <article className={cn("grid grid-cols-[1rem_minmax(0,1fr)] gap-x-2.5 border-b border-border py-3", conversation && "py-4")}>
      <Marker aria-hidden="true" className={cn("mt-0.5 size-3.5 text-muted-foreground", user && "text-primary")} />
      <div className="min-w-0">
        <header className="mb-1 flex flex-wrap items-baseline gap-x-3 text-[11px] text-muted-foreground">
          <span className={cn("font-semibold wrap-anywhere", user ? "text-primary" : conversation && "text-foreground")}>
            {streamLabel(entry)}
          </span>
          <span className="tabular-nums">{clock(entry.at)}</span>
        </header>
        <p className={cn(
          "whitespace-pre-wrap wrap-anywhere leading-relaxed",
          conversation ? "text-sm text-foreground" : "text-xs text-muted-foreground",
        )}>
          {entryBody(entry, conversation)}
        </p>
      </div>
    </article>
  );
}

export function ChatStream({ state }: { state: HarnessState }) {
  const viewport = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const entries = state.stream.slice(-200);
  const last = entries.at(-1);
  const lastSeq = last?.seq ?? 0;

  useEffect(() => {
    const element = viewport.current;
    if (!element || (!stick.current && last?.kind !== "user")) return;
    element.scrollTop = element.scrollHeight;
  }, [lastSeq, last?.kind]);

  if (!entries.length) {
    return (
      <div className="terminal-gutter flex min-h-0 flex-1 items-start gap-2.5 py-5 text-sm text-muted-foreground">
        <ChevronRight aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-primary" />
        <p>输入需求开始对话。键入 <code className="text-primary">/help</code> 查看命令。</p>
      </div>
    );
  }

  return (
    <div
      ref={viewport}
      onScroll={(event) => {
        const element = event.currentTarget;
        stick.current = element.scrollHeight - element.scrollTop - element.clientHeight < 120;
      }}
      data-chat-viewport
      className="min-h-0 flex-1 overflow-y-auto"
    >
      <div className="terminal-gutter py-1">
        {entries.map((entry) => <MessageRow key={entry.seq} entry={entry} />)}
      </div>
    </div>
  );
}
