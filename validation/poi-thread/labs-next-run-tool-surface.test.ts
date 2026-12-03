import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { applyMergePatch } from "../config/merge-patch.js";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isControlUiPluginAllowed } from "../gateway/control-ui-plugin-policy.js";
import { toToolDefinitions } from "./agent-tool-definition-adapter.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "./harness/tool-surface-bridge.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  holdAssistantResponse,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "./sessions/agent-session-loop-correctness.test-support.js";
import { resolveSwarmConfig } from "./subagents/swarm/swarm-config.js";
import { createMcpStubTool, createStubTool } from "./test-helpers/agent-tool-stubs.js";

registerAgentSessionLoopTestLifecycle();
afterEach(() => {
  clearRuntimeConfigSnapshot();
  vi.unstubAllGlobals();
});

const preferred = { ...testModel, id: "labs-preferred", compat: { codeMode: "preferred" } } as const;
const ordinary = { ...testModel, id: "labs-ordinary" };
const directName = "fixture_direct";
const lookupName = "fixture__lookup";
const searchNames = ["dispatch_action", directName, "tool_describe", "tool_search"].toSorted();
const codeNames = ["exec", directName, "wait"].toSorted();
const directNames = [directName, lookupName].toSorted();
type FixtureModel = typeof preferred | typeof ordinary;
type Session = Awaited<ReturnType<typeof createTestSession>>["session"];
type Tools = Array<{ name: string; parameters: unknown }>;

function readApplied(): OpenClawConfig {
  const current = getRuntimeConfigSnapshot();
  if (!current) throw new Error("The fixture config must be published before admission");
  return current;
}

function publishPatch(patch: object) {
  const next = applyMergePatch(readApplied(), patch) as OpenClawConfig;
  setRuntimeConfigSnapshot(next);
}

it("rebuilds Labs tool schemas for each new run without changing the admitted turn", async () => {
  const fetch = vi.fn(() => { throw new Error("The in-memory provider must never fetch"); });
  vi.stubGlobal("fetch", fetch);
  const toolExecute = vi.fn(async () => { throw new Error("The schema fixture must never execute tools"); });
  const providerReceipts: Array<{ model: string; tools: Tools }> = [];
  const held = holdAssistantResponse(() => createAssistant(preferred, "Held synthetic reply"));
  streamMocks.streamSimple.mockImplementation((model, context) => {
    providerReceipts.push({ model: model.id, tools: (context.tools ?? []).map(({ name, parameters }) => ({
      name, parameters: structuredClone(parameters),
    })) });
    return providerReceipts.length === 1 ? held.response :
      createAssistantResultStream(createAssistant(model, "Synthetic reply"));
  });
  setRuntimeConfigSnapshot({});
  const preferredSession = (await createTestSession({ model: preferred })).session;
  const ordinarySession = (await createTestSession({ model: ordinary })).session;
  let runNumber = 0;

  const admit = (session: Session, model: FixtureModel) => {
    const runtime = createAgentHarnessToolSurfaceRuntimeCore({
      config: readApplied(),
      agentId: "main",
      sessionKey: `agent:main:${model.id}`,
      model, modelId: model.id, modelProvider: model.provider,
      modelToolsEnabled: true,
      executeTool: toolExecute,
      runId: `labs-run-${++runNumber}`,
      trigger: "user",
    });
    const direct = { ...createStubTool(directName), catalogMode: "direct-only" as const, execute: toolExecute };
    const lookup = createMcpStubTool("fixture", "lookup", "Admitted synthetic lookup schema");
    lookup.parameters = Type.Object({ fixtureQuery: Type.String() });
    lookup.execute = toolExecute;
    const tools = runtime.compactTools([direct, lookup], { prepared: { preserveToolNames: [] } }).tools;
    session.replaceCustomTools(toToolDefinitions(tools), tools.map(tool => tool.name));
    return runtime;
  };

  const receipt = (model: FixtureModel, names: string[]) => {
    const current = providerReceipts.at(-1);
    expect(current?.model).toBe(model.id);
    expect(current?.tools.map(tool => tool.name).toSorted()).toEqual(names);
    return current!.tools;
  };
  const promptNext = async (session: Session, model: FixtureModel, names: string[]) => {
    const runtime = admit(session, model);
    const before = providerReceipts.length;
    try {
      await session.prompt("Return a short text reply without using tools.");
      expect(providerReceipts).toHaveLength(before + 1);
      return receipt(model, names);
    } finally {
      runtime.cleanup();
    }
  };

  const admitted = admit(preferredSession, preferred);
  const active = preferredSession.prompt("Hold the first text reply without using tools.");
  void active.catch(() => {});
  try {
    await vi.waitFor(() => expect(providerReceipts).toHaveLength(1));
    const before = structuredClone(receipt(preferred, searchNames));
    // This is the patch the verified Labs UI sends on opt-in.
    publishPatch({ tools: { codeMode: { enabled: "auto" } } });
    expect(admitted.plan.codeModeControlsEnabled).toBe(false);
    expect(preferredSession.getActiveToolNames().toSorted()).toEqual(searchNames);
    expect(receipt(preferred, searchNames)).toEqual(before);
  } finally {
    held.release();
    try { await active; } finally { admitted.cleanup(); }
  }

  const on = await promptNext(preferredSession, preferred, codeNames);
  expect(on.find(tool => tool.name === "exec")?.parameters).toMatchObject({
    required: ["code"], properties: { code: { type: "string" } },
  });
  await promptNext(ordinarySession, ordinary, searchNames);

  publishPatch({ tools: { toolSearch: { enabled: false } } });
  await promptNext(preferredSession, preferred, codeNames);
  const off = await promptNext(ordinarySession, ordinary, directNames);
  expect(off.find(tool => tool.name === lookupName)?.parameters).toMatchObject({
    required: ["fixtureQuery"], properties: { fixtureQuery: { type: "string" } },
  });

  publishPatch({ tools: { codeMode: { enabled: null } } });
  await promptNext(preferredSession, preferred, directNames);
  publishPatch({ tools: { toolSearch: null } });
  await promptNext(preferredSession, preferred, searchNames);
  await promptNext(ordinarySession, ordinary, searchNames);
  expect(providerReceipts).toHaveLength(8);
  expect(fetch).not.toHaveBeenCalled();
  expect(toolExecute).not.toHaveBeenCalled();
}, 15_000);

it("honors the actual native plugin and Swarm opt-outs at their owner boundaries", () => {
  const custom = { id: "fixture-custom", origin: "workspace" } as const;
  const bundled = { id: "fixture-bundled", origin: "bundled" } as const;
  setRuntimeConfigSnapshot({});
  expect(isControlUiPluginAllowed(custom)).toBe(true);
  expect(resolveSwarmConfig(readApplied(), "main").enabled).toBe(true);
  publishPatch({ gateway: { controlUi: { experimental: { customPlugins: false } } }, tools: { swarm: false } });
  expect(isControlUiPluginAllowed(custom)).toBe(false);
  expect(isControlUiPluginAllowed(bundled)).toBe(true);
  expect(resolveSwarmConfig(readApplied(), "main").enabled).toBe(false);
  publishPatch({ tools: { swarm: null }, agents: { entries: { main: { tools: { swarm: false } } } } });
  expect(resolveSwarmConfig(readApplied(), "main").enabled).toBe(false);
  expect(resolveSwarmConfig(readApplied(), "sibling").enabled).toBe(true);
});
