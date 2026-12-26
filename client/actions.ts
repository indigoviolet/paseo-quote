import type { PluginClientContext } from "@getpaseo/plugin/client";
import { buildSideChatSystemPrompt, sideChatTitle, type ChatTurn } from "./format";

type PaseoApi = PluginClientContext["paseo"];
type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;

/** Settings → Sending → Default send: what Enter does while the agent runs. */
export type SendBehavior = "interrupt" | "steer" | "queue";

type SendOptions = NonNullable<Parameters<AgentHandle["send"]>[1]> & {
  activeTurnBehavior: SendBehavior;
};

/** Long enough for any turn; the wait ends early when the agent needs attention. */
const QUEUE_WAIT_MS = 6 * 60 * 60 * 1000;

/**
 * Sends the text as an ordinary user message, the way the composer's Enter
 * would: steer, interrupt, or queue behind a running turn.
 */
export async function sendReply(
  paseo: PaseoApi,
  agentId: string,
  text: string,
  behavior: SendBehavior,
): Promise<"sent" | "queued"> {
  const agent = paseo.agents.ref(agentId);
  if (behavior === "queue") {
    const status = (await agent.refresh())?.agent.status;
    const running = status === "running" || status === "initializing";
    try {
      const queueOptions: SendOptions = { activeTurnBehavior: "queue" };
      await agent.send(text, queueOptions);
      return running ? "queued" : "sent";
    } catch {
      // Older daemons reject `activeTurnBehavior: "queue"` from plugins; fall back to waiting locally.
      if (running) {
        const interrupt: SendOptions = { activeTurnBehavior: "interrupt" };
        void agent
          .waitForFinish(QUEUE_WAIT_MS)
          .then(() => agent.send(text, interrupt))
          .catch((cause: unknown) => console.error("[quote] Queued reply was not sent", cause));
        return "queued";
      }
    }
  }
  const options: SendOptions = { activeTurnBehavior: behavior === "steer" ? "steer" : "interrupt" };
  await agent.send(text, options);
  return "sent";
}

export interface SideChat {
  agentId: string;
  workspaceId: string;
}

/**
 * Starts a lightweight child agent linked to `agentId` with the same provider,
 * model, mode, and thinking level. Rather than dumping the parent transcript
 * into the prompt, it passes a session link and instructions to inspect recent
 * messages on demand via `paseo logs`.
 */
export async function startSideChat(
  paseo: PaseoApi,
  input: { agentId: string; quote: string; question: string; filePath?: string | null },
): Promise<SideChat> {
  const parent = paseo.agents.ref(input.agentId);
  const refetched = await parent.refresh();
  const snapshot = refetched?.agent ?? parent.current();
  if (!snapshot) throw new Error("The parent chat is not available.");
  const workspaceId = snapshot.workspaceId;
  if (!workspaceId) throw new Error("The parent chat has no workspace.");

  const model = snapshot.model ?? snapshot.runtimeInfo?.model ?? null;
  const question = input.question.trim();
  const child = await paseo.workspaces.ref(workspaceId).agents.create({
    config: {
      provider: model ? `${snapshot.provider}/${model}` : snapshot.provider,
      modeId: snapshot.currentModeId ?? undefined,
      thinkingOptionId: snapshot.thinkingOptionId ?? undefined,
      systemPrompt: buildSideChatSystemPrompt({
        parentAgentId: input.agentId,
        parentTitle: snapshot.title ?? null,
        workspaceId,
        filePath: input.filePath ?? null,
      }),
    },
    parent: input.agentId,
    title: sideChatTitle(question),
    prompt: question ? `${input.quote}\n\n${question}` : input.quote,
    metadata: {
      "quote.parentAgentId": input.agentId,
      "quote.parentTitle": snapshot.title ?? null,
      ...(input.filePath?.trim() ? { "quote.filePath": input.filePath.trim() } : {}),
    },
  });
  return { agentId: child.id, workspaceId };
}

/**
 * Starts a standalone new chat in the current workspace with no parent session
 * link. Inherits workspace and provider/model defaults from `referenceAgentId`
 * when available, or falls back to the first active workspace/provider.
 */
export async function startFreshChat(
  paseo: PaseoApi,
  input: {
    referenceAgentId?: string | null;
    workspaceId?: string | null;
    quote: string;
    question: string;
    filePath?: string | null;
  },
): Promise<SideChat> {
  let workspaceId = input.workspaceId ?? null;
  let provider: string | null = null;
  let modeId: string | undefined;
  let thinkingOptionId: string | undefined;

  if (input.referenceAgentId) {
    const ref = paseo.agents.ref(input.referenceAgentId);
    const snapshot = (await ref.refresh())?.agent ?? ref.current();
    if (snapshot) {
      workspaceId ??= snapshot.workspaceId ?? null;
      const model = snapshot.model ?? snapshot.runtimeInfo?.model ?? null;
      provider = model ? `${snapshot.provider}/${model}` : snapshot.provider;
      modeId = snapshot.currentModeId ?? undefined;
      thinkingOptionId = snapshot.thinkingOptionId ?? undefined;
    }
  }

  if (!workspaceId) {
    const workspaces = await paseo.workspaces.list({ page: { limit: 1 } });
    workspaceId = workspaces.entries[0]?.id ?? null;
  }
  if (!workspaceId) throw new Error("No active workspace available for a new chat.");

  if (!provider) {
    const available = await paseo.providers.listAvailable();
    const first = available.providers.find((entry) => entry.available) ?? available.providers[0];
    if (!first) throw new Error("No available provider configured.");
    provider = first.provider;
  }

  const question = input.question.trim();
  const titleLine = question.split("\n")[0]?.trim() ?? "";
  const title = titleLine
    ? titleLine.length > 48
      ? `${titleLine.slice(0, 47)}…`
      : titleLine
    : "New chat";

  const created = await paseo.workspaces.ref(workspaceId).agents.create({
    config: {
      provider,
      modeId,
      thinkingOptionId,
    },
    title,
    prompt: question ? `${input.quote}\n\n${question}` : input.quote,
    metadata: input.filePath?.trim() ? { "quote.filePath": input.filePath.trim() } : undefined,
  });
  return { agentId: created.id, workspaceId };
}

export interface TargetChat {
  agentId: string;
  workspaceId: string | null;
  title: string;
  status: string;
  updatedAt: number;
  client: PluginClientContext;
}

/**
 * Lists active (non-archived) chats across connected plugin installations,
 * optionally scoped to a single workspace, sorted most-recently-updated first.
 */
export async function listTargetChats(
  clients: readonly PluginClientContext[],
  workspaceId?: string | null,
): Promise<TargetChat[]> {
  const results = await Promise.all(
    clients.map(async (client) => {
      try {
        const res = await client.paseo.agents.list({
          scope: "active",
          ...(workspaceId ? { filter: { workspaceId } } : {}),
          order: "updated_at",
          page: { limit: 30 },
        });
        return res.entries
          .filter((entry) => !entry.agent.archivedAt)
          .map((entry): TargetChat => {
            const agent = entry.agent;
            const parsed = agent.updatedAt ? Date.parse(agent.updatedAt) : 0;
            return {
              agentId: agent.id,
              workspaceId: agent.workspaceId ?? null,
              title: agent.title?.trim() || agent.id,
              status: agent.status,
              updatedAt: Number.isFinite(parsed) ? parsed : 0,
              client,
            };
          });
      } catch {
        return [] as TargetChat[];
      }
    }),
  );

  const byId = new Map<string, TargetChat>();
  for (const list of results) {
    for (const chat of list) {
      if (!byId.has(chat.agentId)) byId.set(chat.agentId, chat);
    }
  }
  return Array.from(byId.values()).sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * The conversation as user and assistant turns. The projected timeline merges
 * streamed chunks; text split by tool calls is joined back into one turn.
 */
export async function readTurns(agent: AgentHandle, limit: number): Promise<ChatTurn[]> {
  const page = await agent.timeline.refetch({ direction: "tail", limit, projection: "projected" });
  const turns: ChatTurn[] = [];
  for (const entry of page.entries) {
    const item = entry.item;
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;
    const role = item.type === "user_message" ? "user" : "assistant";
    const last = turns[turns.length - 1];
    if (last && last.role === role) {
      last.text = `${last.text}\n\n${item.text}`;
    } else {
      turns.push({ role, text: item.text });
    }
  }
  return turns;
}
