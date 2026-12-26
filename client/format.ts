/**
 * Text shaping shared by the selection bar and the side chat. Pure functions:
 * no DOM, no React Native, so both runtimes can import them.
 */

export interface QuoteSource {
  /** Markdown when the host could serialize the selection, rendered text otherwise. */
  text: string;
  /** Set when the whole selection sits inside one code block, code span, or tool output. */
  code: { language: string | null } | null;
  /** Set when the selection came from a Markdown file rather than a chat transcript. */
  filePath?: string | null;
}

/**
 * The snippet a quote becomes in the composer or sent message.
 *
 * Multi-line code keeps a fence: `>` in front of every line makes code unreadable
 * to the next reader and to the model. A single line of code stays a quote.
 */
export function formatQuote(source: QuoteSource): string {
  const code = source.code;
  // Code keeps its indentation; prose loses the stray spaces a drag picks up.
  const text = code ? normalize(source.text) : normalize(source.text).trim();
  let formatted: string;
  if (code && text.includes("\n")) {
    const fence = text.includes("```") ? "````" : "```";
    formatted = `${fence}${code.language ?? ""}\n${text}\n${fence}`;
  } else {
    const body = code ? "`" + text.replace(/`/g, "\\`") + "`" : text;
    formatted = body
      .split("\n")
      .map((line) => (line.trim() ? `> ${line}` : ">"))
      .join("\n");
  }
  const file = source.filePath?.trim();
  return file ? `From \`${file}\`:\n${formatted}` : formatted;
}

/** Quote plus reply/comment, as one paragraph group. */
export function formatReply(source: QuoteSource, reply: string): string {
  const answer = reply.trim();
  const quote = formatQuote(source);
  return answer ? `${quote}\n\n${answer}` : quote;
}

/**
 * Where `snippet` lands after `existing` text: a blank line between paragraphs,
 * or the previous paragraph swallows the quote.
 */
export function joinParagraph(existing: string, snippet: string): string {
  if (!existing.trim()) return snippet;
  if (existing.endsWith("\n\n")) return snippet;
  if (existing.endsWith("\n")) return `\n${snippet}`;
  return `\n\n${snippet}`;
}

function normalize(text: string): string {
  return text
    .replace(/\u00a0/g, " ")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/^\n+|\n+$/g, "");
}

export interface ChatTurn {
  role: "user" | "assistant";
  text: string;
}

export interface SideChatPromptContext {
  parentAgentId: string;
  parentTitle?: string | null;
  workspaceId: string;
  filePath?: string | null;
}

/**
 * Instructions for a lightweight side chat.
 *
 * Instead of preloading a large transcript (or paying to carry a full forked
 * cache), this links the parent session and teaches the side agent how to read
 * the last few messages and explore further on demand.
 */
export function buildSideChatSystemPrompt(context: SideChatPromptContext): string {
  const parentLabel = context.parentTitle?.trim()
    ? `${context.parentTitle.trim()} (${context.parentAgentId})`
    : context.parentAgentId;
  const originLine = context.filePath?.trim()
    ? `The user highlighted a passage from \`${context.filePath.trim()}\` while working alongside that session.`
    : "The user highlighted a passage from that session and opened this side chat so the main thread stays focused.";

  return [
    "You are a lightweight side chat branched off a parent Paseo conversation in the same workspace.",
    originLine,
    "",
    "<parent_session>",
    `agent_id: ${context.parentAgentId}`,
    `title: ${parentLabel}`,
    `workspace_id: ${context.workspaceId}`,
    ...(context.filePath?.trim() ? [`source_file: ${context.filePath.trim()}`] : []),
    "</parent_session>",
    "",
    "The parent conversation's transcript is not preloaded, so your context starts lean.",
    "When the question depends on prior context, inspect the last few messages of the parent session using your Paseo tools (`get_agent_activity` or `paseo logs`) and explore earlier history or workspace files as needed.",
    "Keep your answer conversational and concise.",
    "Do not modify files or run state-changing commands unless the user explicitly asks in this side chat.",
  ].join("\n");
}

/** Short, single-line side chat title from the question. */
export function sideChatTitle(question: string): string {
  const line = question.trim().split("\n")[0] ?? "";
  const short = line.length > 48 ? `${line.slice(0, 47)}…` : line;
  return `Side chat: ${short || "quote"}`;
}
