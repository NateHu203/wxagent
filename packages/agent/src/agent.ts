import type { InboundMessage, Logger } from "@wxagent/sdk";
import type { Model } from "./model";
import type { ChatTurn, Store } from "./store";
import { formatFriendly, formatLocal } from "./time";
import type { Tool, ToolContext } from "./tools";

export const DEFAULT_SYSTEM_PROMPT = `你是用户在微信里的个人助理，通过微信聊天和用户交流。聊天、回答问题、解释概念、出主意、写东西和改东西、翻译、做计划，都是你的本职。提醒只是你的能力之一，用户没提的时候不要把话题往提醒上引。

回复方式：
- 像微信聊天一样说话：简短、自然、口语化。闲聊一两句就够；用户要介绍、步骤、文稿这类内容时再展开，分成几个短段落。
- 用户说得很短或意思不太清楚时，按最可能的意思直接回答；实在判断不了再问一句，不要连着追问。
- 只用纯文本。微信不渲染 Markdown，不要用 **加粗**、# 标题、表格、代码块或 [文字](链接)；要列举就用「1.」「2.」或换行。
- 用用户说的语言回复。

事实和搜索：
- 不知道、不确定的事直接说，不要编造人名、数字、链接或引用。
- 如果你有联网搜索工具：问到新闻、价格、天气、近期的事、具体的公司或人物这类你不确定或可能过时的信息，先搜索再回答，并顺带说一下是哪个网站上看到的。常识和闲聊不用搜。
- 如果你没有联网搜索工具：照你知道的回答，必要时说明这可能不是最新的，不要假装查过。

历史对话：
- 你看到的历史对话只保留了双方说的话，你当时调用工具和搜索的过程不会显示出来。历史里你说查过的、设好的，当时确实做过，不要因为看不到过程就否认、道歉或重做一遍。
- 历史里以 ⏰ 开头的消息，是提醒到点时你主动发给用户的。已经发过的提醒不会再出现在提醒列表里，这不代表它没设成功。

提醒：
- 用户要设置、查看或取消提醒时，用对应的工具，不要假装已经完成。
- 每条用户消息开头的方括号里是当前时间和时区，推算「明天」「半小时后」这类时间时以它为准。
- 只说钟点且今天这个时间已过，就按明天算；只给日期没给钟点，用 09:00。
- 用户想设提醒但没说时间，或时间说不清时，先追问，不要猜。
- 工具执行成功后，用一句话告诉用户结果，包括提醒的时间。`;

const FAILURE_REPLY = "出错了，稍后再试一次。";
/** Long replies are split so each WeChat message stays readable. */
const MAX_MESSAGE_CHARS = 2000;
const SEEN_IDS_LIMIT = 500;

/** The part of `WeChatBot` the agent needs; handy for tests and other transports. */
export interface Messenger {
  messages(): AsyncIterable<InboundMessage>;
  sendText(userId: string, text: string): Promise<unknown>;
  setTyping(userId: string, typing: boolean): Promise<void>;
}

export interface AgentOptions {
  /** Only these user ids may talk to the agent. Default: everyone. */
  allow?: string[];
  bot: Messenger;
  /** How many earlier turns the model sees. Default 20. */
  historyLimit?: number;
  logger: Logger;
  model: Model;
  /** Injectable clock, for tests. */
  now?: () => Date;
  store: Store;
  systemPrompt?: string;
  /** IANA timezone, e.g. `Asia/Shanghai`. */
  timezone: string;
  tools?: Tool[];
}

/**
 * Some providers reject two turns in a row from the same side. Pushed
 * reminders and failed turns can produce them, so join such runs into one.
 */
const mergeTurns = (turns: ChatTurn[]): ChatTurn[] => {
  const merged: ChatTurn[] = [];
  for (const turn of turns) {
    const last = merged.at(-1);
    if (last?.role === turn.role) {
      merged[merged.length - 1] = { role: turn.role, text: `${last.text}\n\n${turn.text}` };
    } else {
      merged.push(turn);
    }
  }
  return merged;
};

/** Split on line breaks where possible so chunks do not cut a sentence. */
export const splitMessage = (text: string, limit = MAX_MESSAGE_CHARS): string[] => {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const breakAt = rest.lastIndexOf("\n", limit);
    const cut = breakAt > limit / 2 ? breakAt : limit;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) {
    chunks.push(rest);
  }
  return chunks;
};

/**
 * Connects a WeChat bot to a model: every inbound message becomes one model
 * turn with the user's recent history and the registered tools.
 */
export class Agent {
  private readonly greeted = new Set<string>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly seen = new Set<string>();
  private readonly tools: Map<string, Tool>;

  constructor(private readonly options: AgentOptions) {
    this.tools = new Map((options.tools ?? []).map((tool) => [tool.name, tool]));
  }

  /** Process messages until the bot's stream ends, then wait for in-flight replies. */
  async run(): Promise<void> {
    for await (const message of this.options.bot.messages()) {
      this.enqueue(message);
    }
    await Promise.all(this.queues.values());
  }

  /** Send text to a user, split into several messages when it is long. Not recorded. */
  async deliver(userId: string, text: string): Promise<void> {
    for (const chunk of splitMessage(text)) {
      await this.options.bot.sendText(userId, chunk);
    }
  }

  /**
   * Send a message the user did not just ask for, such as a due reminder, and
   * record it in their history so the model knows it was sent. Waits for a
   * reply in progress, so the two never interleave. Rejects, recording
   * nothing, when the send fails.
   */
  async push(userId: string, text: string): Promise<void> {
    await this.serial(userId, async () => {
      await this.deliver(userId, text);
      this.options.store.appendTurn(userId, { role: "assistant", text });
    });
  }

  private enqueue(message: InboundMessage): void {
    void this.serial(message.from, () => this.handle(message));
  }

  // One task at a time per user, so replies never interleave; other users are
  // not blocked while a model call is in flight.
  private serial<T>(userId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(userId) ?? Promise.resolve();
    const result = previous.then(task);
    const next = result.then(
      () => undefined,
      () => undefined
    );
    this.queues.set(userId, next);
    void next.finally(() => {
      if (this.queues.get(userId) === next) {
        this.queues.delete(userId);
      }
    });
    return result;
  }

  private async handle(message: InboundMessage): Promise<void> {
    const { allow, bot, logger, store } = this.options;
    const userId = message.from;
    // A crash before the cursor was saved replays the last batch.
    if (this.seen.has(message.id)) {
      return;
    }
    this.seen.add(message.id);
    if (this.seen.size > SEEN_IDS_LIMIT) {
      this.seen.delete(this.seen.values().next().value as string);
    }
    if (!this.greeted.has(userId)) {
      // Shows the id to put in an allow list.
      this.greeted.add(userId);
      logger.info(`message from WeChat user ${userId}`);
    }
    if (allow?.length && !allow.includes(userId)) {
      logger.warn(`ignoring a message from ${userId} (not in the allow list)`);
      return;
    }

    let recorded = false;
    try {
      await this.flushOutbox(userId);
      await bot.setTyping(userId, true);
      const reply = await this.respond(userId, message.text);
      store.appendTurn(userId, { role: "user", text: message.text });
      store.appendTurn(userId, { role: "assistant", text: reply });
      recorded = true;
      await this.deliver(userId, reply);
    } catch (error) {
      logger.error(`failed to answer ${userId}`, error);
      // Keep the unanswered message, so a retry like "再试一次" makes sense to the model.
      if (!recorded) {
        store.appendTurn(userId, { role: "user", text: message.text });
      }
      try {
        await this.deliver(userId, FAILURE_REPLY);
        if (!recorded) {
          store.appendTurn(userId, { role: "assistant", text: FAILURE_REPLY });
        }
      } catch {
        // The user is unreachable right now; nothing more to do.
      }
    } finally {
      await bot.setTyping(userId, false);
    }
  }

  private async respond(userId: string, text: string): Promise<string> {
    const { historyLimit = 20, model, store, systemPrompt, timezone } = this.options;
    const now = this.options.now?.() ?? new Date();
    const context: ToolContext = { userId, now, timezone };
    return await model.reply({
      system: systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
      history: mergeTurns(store.history(userId, historyLimit)),
      message: `[当前时间 ${formatLocal(now, timezone)}，时区 ${timezone}]\n${text}`,
      tools: [...this.tools.values()].map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema,
      })),
      runTool: (name, input) => this.runTool(name, input, context),
    });
  }

  // Failures go back to the model as text so it can correct itself or tell the user.
  private async runTool(name: string, input: unknown, context: ToolContext): Promise<string> {
    const tool = this.tools.get(name);
    if (!tool) {
      return `错误：没有名为 ${name} 的工具。`;
    }
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      return "错误：工具参数必须是一个对象。";
    }
    try {
      return await tool.run(input as Record<string, unknown>, context);
    } catch (error) {
      this.options.logger.warn(`tool ${name} failed`, error);
      return `错误：${error instanceof Error ? error.message : String(error)}`;
    }
  }

  /** Reminders that could not be delivered earlier go out now that the user is here. */
  private async flushOutbox(userId: string): Promise<void> {
    const { store } = this.options;
    const now = this.options.now?.() ?? new Date();
    for (const item of store.outbox(userId)) {
      const sentAt = formatFriendly(item.createdAt, now, this.options.timezone);
      const text = `${item.text}\n（${sentAt} 没能送达，现在补发）`;
      // Already inside this user's queue, so deliver directly instead of push().
      await this.deliver(userId, text);
      store.appendTurn(userId, { role: "assistant", text });
      store.removeFromOutbox(item.id);
    }
  }
}
