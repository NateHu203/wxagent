import { describe, expect, it, vi } from "vitest";
import { ConfigError, createModel, loadConfig, OPENROUTER_WEB_SEARCH_TOOL } from "../src/config";
import { ClaudeModel } from "../src/models/anthropic";
import { OpenAICompatibleModel } from "../src/models/openai-compatible";

describe("loadConfig", () => {
  it("defaults to Claude and keeps data under the wxagent home", () => {
    const config = loadConfig({ WXAGENT_HOME: "/data/wx", WXAGENT_TIMEZONE: "Asia/Shanghai" });
    expect(config).toMatchObject({
      provider: "anthropic",
      modelLabel: "claude-opus-5-5",
      stateFile: "/data/wx/wechat.json",
      dbFile: "/data/wx/wxagent.db",
      timezone: "Asia/Shanghai",
      allow: [],
    });
    expect(createModel(config, { ANTHROPIC_API_KEY: "test" })).toBeInstanceOf(ClaudeModel);
  });

  it("supports an OpenAI-compatible provider and an allow list", () => {
    const env = {
      WXAGENT_PROVIDER: "openai",
      WXAGENT_MODEL: "deepseek-chat",
      OPENAI_BASE_URL: "https://api.deepseek.com/v1",
      WXAGENT_ALLOW: " a@im.wechat, b@im.wechat ,",
    };
    const config = loadConfig(env);
    expect(config.modelLabel).toBe("deepseek-chat @ https://api.deepseek.com/v1");
    expect(config.allow).toEqual(["a@im.wechat", "b@im.wechat"]);
    expect(createModel(config, env)).toBeInstanceOf(OpenAICompatibleModel);
  });

  it("supports OpenRouter with a default model", () => {
    const env = { WXAGENT_PROVIDER: "OpenRouter", OPENROUTER_API_KEY: "test" };
    const config = loadConfig(env);
    expect(config.provider).toBe("openrouter");
    expect(config.modelLabel).toBe("anthropic/claude-opus-5.5 @ OpenRouter");
    expect(createModel(config, env)).toBeInstanceOf(OpenAICompatibleModel);
    expect(loadConfig({ ...env, WXAGENT_MODEL: "openai/gpt-5" }).modelLabel).toBe(
      "openai/gpt-5 @ OpenRouter"
    );
  });

  it("turns on OpenRouter's hosted web search when asked", async () => {
    const env = { WXAGENT_PROVIDER: "openrouter", OPENROUTER_API_KEY: "test", WXAGENT_WEB_SEARCH: "1" };
    const config = loadConfig(env);
    expect(config.webSearch).toBe(true);
    expect(config.modelLabel).toBe("anthropic/claude-opus-5.5 @ OpenRouter，联网搜索已开启");

    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json({ choices: [{ message: { role: "assistant", content: "好" } }] }));
    const request = { system: "s", history: [], message: "m", tools: [], runTool: vi.fn() };
    await createModel(config, env).reply(request);
    const sent = (): unknown => JSON.parse(String(fetchMock.mock.lastCall?.[1]?.body));
    expect(sent()).toMatchObject({ tools: [OPENROUTER_WEB_SEARCH_TOOL] });

    const off = { ...env, WXAGENT_WEB_SEARCH: "false" };
    expect(loadConfig(off).webSearch).toBe(false);
    expect(loadConfig(off).modelLabel).toBe("anthropic/claude-opus-5.5 @ OpenRouter");
    await createModel(loadConfig(off), off).reply(request);
    expect(sent()).not.toHaveProperty("tools");
    fetchMock.mockRestore();
  });

  it("refuses web search where it cannot provide it", () => {
    expect(loadConfig({}).webSearch).toBe(false);
    expect(() => loadConfig({ WXAGENT_WEB_SEARCH: "1" })).toThrow(/WXAGENT_PROVIDER=openrouter/);
    expect(() =>
      loadConfig({ WXAGENT_PROVIDER: "openai", WXAGENT_MODEL: "deepseek-chat", WXAGENT_WEB_SEARCH: "true" })
    ).toThrow(ConfigError);
    expect(() => loadConfig({ WXAGENT_PROVIDER: "openrouter", WXAGENT_WEB_SEARCH: "maybe" })).toThrow(
      /WXAGENT_WEB_SEARCH/
    );
  });

  it("explains configuration mistakes", () => {
    expect(() => loadConfig({ WXAGENT_PROVIDER: "gemini" })).toThrow(ConfigError);
    expect(() => loadConfig({ WXAGENT_PROVIDER: "openai" })).toThrow(/WXAGENT_MODEL/);
    expect(() => loadConfig({ WXAGENT_TIMEZONE: "Mars/Olympus" })).toThrow(/时区/);
  });
});
