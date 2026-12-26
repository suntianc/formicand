import { z } from "zod";
import {
  assertApiSelection,
  assertApiModel,
  parseLocalSelection,
  delegatedLocalSelection,
  LocalSelectionError,
  PROGRAM_LABELS,
  runPermissionSchema,
  type LocalSelection,
  type RunPermission
} from "../local-agents/selection.js";
import { programSettings } from "../local-agents/settings.js";
import { RequestInputError } from "../kit/request-input-error.js";
import type { FormicandConfig } from "./config.js";
import { modelConnections, type ModelConnection } from "./model-providers.js";
import {
  connectionProfile,
  parseConnectionProfile,
  type ConnectionProfile
} from "../kit/model/connection-profile.js";
import { fitLevel, offeredLevels } from "../kit/model/model-levels.js";
import { resolve } from "node:path";
import { runtimeSettingsEnv } from "./runtime-settings.js";
import {
  configuredSupportsImages,
  normalizeReasoningEffort,
  sameModelServer,
  type PiThinkingLevel
} from "../kit/model/model-settings.js";

/**
 * Model roles on the execution host.
 *
 * A connection and its key belong to the host that runs the request. A role
 * only names one of that host's connections, and the binding is local to the
 * machine: nothing is copied into shared project data. `main` and the delegated
 * Executor/Reviewer roles read their binding at launch; `router` is a later
 * path's key and stays configuration only.
 */
export const MODEL_ROLE_KEYS = ["main", "executor", "reviewer", "router"] as const;
export type ModelRoleKey = (typeof MODEL_ROLE_KEYS)[number];
/** Roles an actual execution path reads today. Others are configuration only. */
export const WIRED_MODEL_ROLES: readonly ModelRoleKey[] = ["main", "executor", "reviewer"];
/** The built-in Agents the settings page shows; each may be set per project. */
export const BUILTIN_ROLES = ["main", "executor", "reviewer"] as const;
export type BuiltinRole = (typeof BUILTIN_ROLES)[number];
/** Roles a delegated work item can run as. */
export const DELEGATED_MODEL_ROLES = ["executor", "reviewer"] as const;
export type DelegatedModelRole = (typeof DELEGATED_MODEL_ROLES)[number];
export const DEFAULT_MODEL = "glm-5.3";

const ROLE_LABELS: Record<ModelRoleKey, string> = {
  main: "Maestro",
  executor: "Executor",
  reviewer: "Reviewer",
  router: "Router"
};

/**
 * What the user set for one built-in Agent, globally or for one project.
 *
 * Every field is optional: an absent one follows the level above it (a project
 * follows the global value, the global value follows the built-in default).
 * `"all"` is an explicit "every skill / every enabled server", so a project can
 * widen what the global setting narrowed.
 */
export interface RoleSettings {
  localTools?: LocalTool[];
  runPermission?: RunPermission;
  profileId?: string;
  thinkingLevel?: PiThinkingLevel;
  skills?: string[] | "all";
  mcp?: string[] | "all";
  prompt?: string;
}

export interface RoleModelConfig {
  version: 1;
  /** Defaults for every project on this execution host. */
  host?: Partial<Record<ModelRoleKey, RoleSettings>>;
  /** Per-project values, keyed by the project's resolved directory. */
  projects?: Record<string, Partial<Record<BuiltinRole, RoleSettings>>>;
}

/** What a built-in Agent runs with once defaults are applied. */
export interface BuiltinAgentSettings {
  localTools?: LocalTool[];
  runPermission?: RunPermission;
  skills: string[] | "all";
  mcp: string[] | "all";
  prompt: string;
}

export type RoleModelSource = "explicit" | "host" | "project" | "active" | "environment" | "retry";

/** A launch request may pin a connection and/or a model for one Run. */
export interface ModelRoleRequest {
  role?: ModelRoleKey;
  /** Explicit one-off connection; a missing id is an error, never a fallback. */
  profileId?: string;
  /** Explicit one-off model on the resolved connection. */
  model?: string;
  /** The model a saved failed request already used; retries never re-pick an account. */
  retryModel?: string;
  /** The Task's last model, kept for legacy single-connection deployments. */
  taskModel?: string;
  thinkingLevel?: PiThinkingLevel;
  /** The user's project; its own settings win over the host's. */
  projectDirectory?: string;
}

/**
 * What one delegated work item asks for beyond its role.
 *
 * Only these non-sensitive values are persisted with the work item, so a
 * recovered call re-reads the host's configuration instead of copying a key
 * into shared data.
 */
export interface DelegatedModelRequest {
  /** Custom Agents inherit permission from the program, independently of the built-in role. */
  customAgent?: boolean;
  runPermission?: RunPermission;
  role: DelegatedModelRole;
  /** One-off connection for this work item; never saved as a role binding. */
  profileId?: string;
  /** One-off model on the connection the role resolves to. */
  model?: string;
  /** The custom Agent's own level; it wins over the role's and over the level Main runs at. */
  thinkingLevel?: PiThinkingLevel;
  /** The Task's project, whose own role settings win over the host's. */
  projectDirectory?: string;
}

/** Already safe to display. A local selection has no API connection, endpoint or key. */
export interface ResolvedLocalModelRole extends LocalSelection {
  kind: "local";
  role: DelegatedModelRole;
  source: "explicit" | "project" | "host";
  profileId: string;
  thinkingLevel?: PiThinkingLevel;
  runPermission: RunPermission;
}

export interface ResolvedModelRole {
  role: ModelRoleKey;
  source: RoleModelSource;
  connectionId?: string;
  /** Which configured model supplied the limits, including a non-default model on this provider. */
  profileId?: string;
  connectionName?: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  profile: ConnectionProfile;
  thinkingLevel: PiThinkingLevel;
  supportsImages: boolean;
}

/** Non-sensitive description recorded on each Run and returned to settings clients. */
export interface ModelRoleSnapshot {
  role: ModelRoleKey;
  source: RoleModelSource;
  connectionId: string | null;
  connectionName: string | null;
  model: string;
  api: ConnectionProfile["api"];
  thinkingLevel: PiThinkingLevel;
  supportsImages: boolean;
}

function isRoleKey(value: unknown): value is ModelRoleKey {
  return typeof value === "string" && (MODEL_ROLE_KEYS as readonly string[]).includes(value);
}

/** Optional Formicand tools exposed to a local program. Never applies to the Pi tool set. */
export const LOCAL_TOOLS = ["browse_workspace", "search", "visit"] as const;
type LocalTool = (typeof LOCAL_TOOLS)[number];
export const localToolsSchema = z.array(z.enum(LOCAL_TOOLS)).max(LOCAL_TOOLS.length);

function parseLocalTools(value: unknown): LocalTool[] {
  const parsed = localToolsSchema.safeParse(value);
  if (!parsed.success) throw new RequestInputError("本机程序的附加工具不合法");
  return LOCAL_TOOLS.filter((tool) => parsed.data.includes(tool));
}

const SETTING_KEYS = ["localTools", "profileId", "runPermission", "thinkingLevel", "skills", "mcp", "prompt"];

function nameList(value: unknown, scope: string, field: string): string[] | "all" {
  if (value === "all") return value;
  if (
    !Array.isArray(value) ||
    value.length > 100 ||
    value.some((name) => typeof name !== "string" || !name.trim() || name.length > 100)
  )
    throw new Error(`${scope} 的${field}设置无法读取`);
  return [...new Set((value as string[]).map((name) => name.trim()))];
}

/** One settings record, checked field by field; unknown fields are refused. */
export function parseRoleSettings(value: unknown, scope: string, role?: ModelRoleKey): RoleSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${scope} 的设置无法读取`);
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record))
    if (!SETTING_KEYS.includes(key)) throw new Error(`${scope} 的设置包含未知字段：${key}`);
  const settings: RoleSettings = {};
  if (record.profileId !== undefined) {
    if (typeof record.profileId !== "string" || !record.profileId.trim() || record.profileId.length > 200)
      throw new Error(`${scope} 的模型设置无法读取`);
    settings.profileId = record.profileId.trim();
    assertRoleProfile(role, settings.profileId);
    parseLocalSelection(settings.profileId);
  }
  if (record.localTools !== undefined) {
    if (!isDelegatedModelRole(role)) throw new RequestInputError("只有子助手能设置本机程序的附加工具");
    settings.localTools = parseLocalTools(record.localTools);
  }
  if (record.runPermission !== undefined) settings.runPermission = parseRunPermission(record.runPermission);
  if (record.thinkingLevel !== undefined)
    settings.thinkingLevel = normalizeReasoningEffort(record.thinkingLevel, `${scope} 的推理强度`);
  if (record.skills !== undefined) settings.skills = nameList(record.skills, scope, "技能");
  if (record.mcp !== undefined) settings.mcp = nameList(record.mcp, scope, " MCP ");
  if (record.prompt !== undefined) {
    if (typeof record.prompt !== "string" || record.prompt.length > 64 * 1024)
      throw new Error(`${scope} 的附加提示词无法读取`);
    if (record.prompt.trim()) settings.prompt = record.prompt.trim();
  }
  return settings;
}

function parseRunPermission(value: unknown): RunPermission {
  const result = runPermissionSchema.safeParse(value);
  if (!result.success) throw new RequestInputError("运行权限只能是 auto 或 full");
  return result.data;
}

export function assertRoleProfile(role: unknown, profileId: unknown) {
  if (role === "main" || role === "router") assertApiSelection(profileId, apiRoleLabel(role));
}

function apiRoleLabel(role: ModelRoleKey): string {
  return role === "router" ? "路由模型" : role === "main" ? "主对话" : "API 连接";
}

function isBuiltinRole(value: unknown): value is BuiltinRole {
  return typeof value === "string" && (BUILTIN_ROLES as readonly string[]).includes(value);
}

/** Structural validation while reading the local configuration. */
export function validateRoleModelConfig(value: unknown): void {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("模型角色配置无法读取");
  const record = value as Record<string, unknown>;
  if (record.version !== 1) throw new Error("模型角色配置版本不兼容，请升级应用");
  for (const key of Object.keys(record))
    if (!["version", "host", "projects"].includes(key)) throw new Error(`模型角色配置包含未知字段：${key}`);
  if (record.host !== undefined) {
    if (!record.host || typeof record.host !== "object" || Array.isArray(record.host))
      throw new Error("模型角色配置的主机默认无法读取");
    for (const [role, settings] of Object.entries(record.host)) {
      if (!isRoleKey(role)) throw new Error(`模型角色配置包含未知角色：${role}`);
      parseRoleSettings(settings, ROLE_LABELS[role], role);
    }
  }
  if (record.projects !== undefined) {
    if (!record.projects || typeof record.projects !== "object" || Array.isArray(record.projects))
      throw new Error("模型角色配置的项目设置无法读取");
    for (const [directory, roles] of Object.entries(record.projects)) {
      if (!roles || typeof roles !== "object" || Array.isArray(roles))
        throw new Error(`项目 ${directory} 的角色设置无法读取`);
      for (const [role, settings] of Object.entries(roles)) {
        if (!isBuiltinRole(role)) throw new Error(`项目 ${directory} 的设置包含未知角色：${role}`);
        parseRoleSettings(settings, `项目 ${directory} 的 ${ROLE_LABELS[role]}`, role);
      }
    }
  }
}

/** A project's own settings for one role, or none. */
export function projectRoleSettings(
  config: FormicandConfig,
  role: ModelRoleKey,
  projectDirectory: string | undefined
): RoleSettings | undefined {
  if (!projectDirectory || !isBuiltinRole(role)) return undefined;
  return config.roleModels?.projects?.[resolve(projectDirectory)]?.[role];
}

/** One role's settings for a place: each field from the project when it set one, else the host's. */
export function roleSettings(
  config: FormicandConfig,
  role: ModelRoleKey,
  projectDirectory?: string
): RoleSettings {
  const settings = {
    ...config.roleModels?.host?.[role],
    ...projectRoleSettings(config, role, projectDirectory)
  };
  if (settings.profileId) settings.profileId = settings.profileId.trim();
  return settings;
}

/** The settings a delegated process was handed, checked before it uses them. */
export function parseBuiltinAgentSettings(value: unknown): BuiltinAgentSettings {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("内置 Agent 的设置无法读取");
  const record = value as Record<string, unknown>;
  if (typeof record.prompt !== "string") throw new Error("内置 Agent 的附加提示词无法读取");
  return {
    skills: nameList(record.skills, "内置 Agent", "技能"),
    mcp: nameList(record.mcp, "内置 Agent", " MCP "),
    prompt: record.prompt,
    ...(record.localTools !== undefined ? { localTools: parseLocalTools(record.localTools) } : {}),
    ...(record.runPermission !== undefined ? { runPermission: parseRunPermission(record.runPermission) } : {})
  };
}

/**
 * The bundled skills a delegated role sees until the user picks its skills.
 */
const DEFAULT_ROLE_SKILLS: Record<BuiltinRole, string[] | "all"> = {
  main: "all",
  executor: ["domain-modeling", "codebase-design", "computer-use"],
  reviewer: ["domain-modeling", "codebase-design", "computer-use"]
};

/** What a built-in Agent runs with when the user has set nothing. */
export function builtinAgentDefaults(role: BuiltinRole): BuiltinAgentSettings {
  const skills = DEFAULT_ROLE_SKILLS[role];
  return {
    skills: skills === "all" ? skills : [...skills],
    // Main keeps every enabled server unless told otherwise; a delegated role
    // gets none until the user names some, as a custom Agent does.
    mcp: role === "main" ? "all" : [],
    prompt: ""
  };
}

/** Skills, MCP servers and extra prompt a built-in Agent runs with in one place. */
export function builtinAgentSettings(
  config: FormicandConfig,
  role: BuiltinRole,
  projectDirectory?: string
): BuiltinAgentSettings {
  const settings = roleSettings(config, role, projectDirectory);
  const defaults = builtinAgentDefaults(role);
  const local = parseLocalSelection(settings.profileId);
  const runPermission =
    settings.runPermission ??
    (local ? programSettings(config.localPrograms, local.program).runPermission : undefined);
  return {
    skills: settings.skills ?? defaults.skills,
    mcp: settings.mcp ?? defaults.mcp,
    prompt: settings.prompt ?? defaults.prompt,
    ...(settings.localTools ? { localTools: settings.localTools } : {}),
    ...(runPermission ? { runPermission } : {})
  };
}

function normalizedProfile(connection: ModelConnection): ConnectionProfile {
  return parseConnectionProfile(
    connection as unknown as Record<string, unknown>,
    connectionProfile(connection)
  );
}

function roleLabel(role: ModelRoleKey): string {
  return ROLE_LABELS[role];
}

function connectionFor(
  registry: { profiles: ModelConnection[] },
  profileId: string,
  scope: string
): ModelConnection {
  const connection = registry.profiles.find((profile) => profile.id === profileId);
  if (!connection)
    throw new RequestInputError(`${scope}不存在（${profileId}），请重新选择；不会改用其他连接`);
  return connection;
}

/**
 * Why the saved key does not go to the address the launch environment names:
 * that is another server than the one the key was given for, so the
 * environment has to bring its own.
 */
export function launchKeyProblem(
  config: FormicandConfig,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const forced = env.FORMICAND_API_BASE;
  // A key saved without an address was given for whatever the environment names.
  const saved = config.baseUrl || config.apiBase;
  return forced && !env.FORMICAND_API_KEY && config.apiKey && saved && !sameModelServer(saved, forced)
    ? "启动环境里的 FORMICAND_API_BASE 指向另一台服务器，已保存的 API Key 不会发给它；请同时设置 FORMICAND_API_KEY"
    : undefined;
}

/** The key for the address in effect: the launch environment's, else the saved one where that may go. */
export function launchApiKey(
  config: FormicandConfig,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const problem = launchKeyProblem(config, env);
  if (problem) throw new RequestInputError(problem);
  return env.FORMICAND_API_KEY || config.apiKey;
}

/**
 * Resolve which connection and model a Run starts with.
 *
 * Priority is explicit one-off selection, the host role default, then the existing active connection. A named but
 * missing connection raises instead of silently using another account. The
 * result is fixed when the launch is admitted; later settings changes only
 * affect the next Run.
 *
 * `env` is the environment the launch belongs to. A delegated work item passes
 * its own empty environment: the Main Run's pinned connection is the parent's
 * choice, not the child's, so reading it here would silently pin every
 * delegation to Main's account.
 */
export function resolveModelRole(
  config: FormicandConfig,
  request: ModelRoleRequest = {},
  env: NodeJS.ProcessEnv = process.env
): ResolvedModelRole {
  const role = request.role ?? "main";
  if (!isRoleKey(role)) throw new RequestInputError(`未知的模型角色：${String(request.role)}`);
  const settings = roleSettings(config, role, request.projectDirectory);
  const label = apiRoleLabel(role);
  assertApiSelection(request.profileId, label);
  if (!request.profileId?.trim() || !isDelegatedModelRole(role))
    assertApiSelection(settings.profileId, label);
  assertApiModel(request.model, label);
  assertApiModel(request.retryModel, label);
  const registry = modelConnections(config);
  const providers = Boolean(config.modelProviders);
  const explicitProfileId = request.profileId?.trim() || undefined;
  // A model forced by the launch environment is an explicit choice, as it was
  // before roles existed; it still uses the connection resolved for this Run.
  const explicitModel = request.model?.trim() || env.FORMICAND_MODEL?.trim() || undefined;
  const retryModel = request.retryModel?.trim() || undefined;
  const sourceModel = (fallback: string) => {
    const model = retryModel ?? explicitModel ?? fallback;
    assertApiModel(model, label);
    return model;
  };
  const sourceName = (base: RoleModelSource): RoleModelSource => (retryModel ? "retry" : base);
  // An explicit level (the message or Main's call) wins over the role's own,
  // which wins over the connection's default. It is fitted to the levels the
  // model offers, as the composer does, since a delegated session never passes
  // through the composer.
  const withLevel = (resolved: Omit<ResolvedModelRole, "thinkingLevel">): ResolvedModelRole => ({
    ...resolved,
    thinkingLevel: fitLevel(
      request.thinkingLevel ?? settings.thinkingLevel ?? resolved.profile.reasoningEffort,
      offeredLevels(resolved.baseUrl, resolved.model, resolved.profile)
    )
  });

  const fromConnection = (source: RoleModelSource, base: ModelConnection): ResolvedModelRole => {
    // A model override within Main's provider owns its own context, output and reasoning limits.
    // Unlisted relay models still use the selected connection's profile.
    const connection =
      role === "main" && explicitModel && !retryModel && explicitModel !== base.model
        ? (registry.profiles.find(
            (entry) => entry.providerId === base.providerId && entry.model === explicitModel
          ) ?? base)
        : base;
    const profile = normalizedProfile(connection);
    const active = connection.id === registry.activeId;
    // An environment key belongs to the forced endpoint, so only the active
    // connection may fall back to it; a role connection must keep its own key.
    const apiKey = active
      ? env.FORMICAND_API_KEY || connection.apiKey || config.apiKey || ""
      : connection.apiKey || "";
    if (!apiKey)
      throw new RequestInputError(
        `${ROLE_LABELS[role]} 角色引用的模型连接「${connection.name}」缺少可用的 API Key，请在执行主机重新填写`
      );
    return withLevel({
      role,
      source: sourceName(source),
      ...(providers ? { connectionId: connection.contextId, profileId: connection.id } : {}),
      connectionName: connection.name,
      baseUrl: connection.baseUrl,
      apiKey,
      model: sourceModel(connection.model),
      profile,
      supportsImages: connection.supportsImages === true
    });
  };

  if (explicitProfileId) {
    return fromConnection("explicit", connectionFor(registry, explicitProfileId, "指定的模型连接"));
  }

  const forcedBase = env.FORMICAND_API_BASE;
  if (forcedBase) {
    const profile = connectionProfile(config);
    return withLevel({
      role,
      source: sourceName("environment"),
      baseUrl: forcedBase,
      apiKey: launchApiKey(config, env) || "",
      model: sourceModel(
        env.FORMICAND_MODEL ||
          (registry.activeId ? config.model : request.taskModel) ||
          config.model ||
          DEFAULT_MODEL
      ),
      profile,
      supportsImages: configuredSupportsImages(runtimeSettingsEnv(config))
    });
  }

  if (settings.profileId) {
    const fromProject = projectRoleSettings(config, role, request.projectDirectory)?.profileId;
    const scope = `${fromProject ? "项目" : "主机"}的 ${roleLabel(role)} 选择的模型`;
    return fromConnection(
      fromProject ? "project" : "host",
      connectionFor(registry, settings.profileId, scope)
    );
  }

  const active = registry.profiles.find((profile) => profile.id === registry.activeId);
  if (active) return fromConnection("active", active);

  const profile = connectionProfile(config);
  return withLevel({
    role,
    source: sourceName("active"),
    baseUrl: config.baseUrl || config.apiBase || "",
    apiKey: env.FORMICAND_API_KEY || config.apiKey || "",
    model: sourceModel(request.taskModel || env.FORMICAND_MODEL || config.model || DEFAULT_MODEL),
    profile,
    supportsImages: configuredSupportsImages(runtimeSettingsEnv(config))
  });
}

/** The environment a launched process receives for the resolved connection. */
export function roleConnectionEnv(selection: ResolvedModelRole): Record<string, string> {
  return {
    FORMICAND_API_BASE: selection.baseUrl,
    FORMICAND_API_KEY: selection.apiKey,
    FORMICAND_MODEL: selection.model,
    ...(selection.connectionId ? { FORMICAND_CONNECTION_ID: selection.connectionId } : {}),
    FORMICAND_MODEL_API: selection.profile.api,
    FORMICAND_REASONING_EFFORT: selection.thinkingLevel,
    FORMICAND_SUPPORTS_REASONING_EFFORT: selection.profile.supportsReasoningEffort ? "1" : "0",
    FORMICAND_SUPPORTS_PROMPT_CACHE_KEY: selection.profile.supportsPromptCacheKey ? "1" : "0",
    FORMICAND_SUPPORTS_IMAGES: selection.supportsImages ? "1" : "0",
    FORMICAND_CONTEXT_WINDOW: String(selection.profile.contextWindow),
    FORMICAND_MAIN_MAX_TOKENS: String(selection.profile.mainMaxTokens),
    FORMICAND_MAX_TOKENS: String(selection.profile.subagentMaxTokens)
  };
}

export function isDelegatedModelRole(value: unknown): value is DelegatedModelRole {
  return typeof value === "string" && (DELEGATED_MODEL_ROLES as readonly string[]).includes(value);
}

/** The model a delegated role names in this place, if any. */
export function delegatedRoleProfile(
  config: FormicandConfig,
  role: DelegatedModelRole,
  projectDirectory?: string
): string | undefined {
  return roleSettings(config, role, projectDirectory).profileId;
}

/**
 * Resolve the connection and model one delegated work item runs with.
 *
 * Returns `undefined` when this host has no binding for the role and the caller
 * named no one-off selection: an ordinary delegation then keeps inheriting the
 * Main Run's own connection, exactly as it did before roles reached this path.
 * A binding is read from the execution host's saved configuration with an empty
 * environment, so the Main Run's pinned connection never masquerades as the
 * child's environment choice and every secret stays on this host.
 */
export function resolveDelegatedModelRole(
  config: FormicandConfig,
  request: DelegatedModelRequest,
  env: NodeJS.ProcessEnv = {}
): ResolvedModelRole | ResolvedLocalModelRole | undefined {
  if (!isDelegatedModelRole(request.role))
    throw new RequestInputError(`未知的委派角色：${String(request.role)}`);
  const explicitProfileId = request.profileId?.trim() || undefined;
  const explicitModel = request.model?.trim() || undefined;
  const { role, projectDirectory } = request;
  const settings = roleSettings(config, role, projectDirectory);
  const profileId = explicitProfileId ?? settings.profileId;
  if (!profileId && !explicitModel) return undefined;
  const local = delegatedLocalSelection(profileId, explicitModel);
  if (!local || !profileId) return resolveModelRole(config, request, env);
  const program = programSettings(config.localPrograms, local.program);
  if (!program.enabled)
    throw new LocalSelectionError(PROGRAM_LABELS[local.program] + " 已停用，请在设置中启用该程序");
  const modelEffort = Object.hasOwn(program.modelEfforts, local.model)
    ? program.modelEfforts[local.model]
    : undefined;
  const thinkingLevel = request.thinkingLevel ?? settings.thinkingLevel ?? modelEffort;
  return {
    kind: "local",
    role,
    source: explicitProfileId
      ? "explicit"
      : projectRoleSettings(config, role, projectDirectory)?.profileId
        ? "project"
        : "host",
    profileId,
    ...local,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    runPermission:
      request.runPermission ??
      (request.customAgent ? undefined : settings.runPermission) ??
      program.runPermission
  };
}

/** An API-only caller must stop before constructing a Pi environment or inheriting Main's key. */
export function apiDelegation(selection: ResolvedModelRole | ResolvedLocalModelRole | undefined) {
  if (selection && "kind" in selection)
    throw new LocalSelectionError(
      PROGRAM_LABELS[selection.program] + " 是本机程序，无法通过 API 连接运行该子助手"
    );
  return selection;
}

/** Nothing here identifies an account or carries a secret. */
export function modelRoleSnapshot(selection: ResolvedModelRole): ModelRoleSnapshot {
  return {
    role: selection.role,
    source: selection.source,
    connectionId: selection.connectionId ?? null,
    connectionName: selection.connectionName ?? null,
    model: selection.model,
    api: selection.profile.api,
    thinkingLevel: selection.thinkingLevel,
    supportsImages: selection.supportsImages
  };
}

export interface PublicModelRole {
  role: ModelRoleKey;
  wired: boolean;
  host: RoleSettings | null;
  effective: ModelRoleSnapshot | ResolvedLocalModelRole | null;
  error?: string;
}

export interface PublicModelRoles {
  roles: PublicModelRole[];
}

/** Redacted role view for the settings API; never includes a key or endpoint. */
export function publicModelRoles(config: FormicandConfig): PublicModelRoles {
  const roles = MODEL_ROLE_KEYS.map((role): PublicModelRole => {
    const host = config.roleModels?.host?.[role] ?? null;
    const wired = WIRED_MODEL_ROLES.includes(role);
    try {
      if (!wired) {
        assertRoleProfile(role, host?.profileId);
        return { role, wired, host, effective: null };
      }
      // A delegated role is resolved the same way its launch resolves it: with
      // the host's saved configuration only. With no binding it has no fixed
      // effective connection — delegations inherit the launching Run's.
      const selection = isDelegatedModelRole(role)
        ? resolveDelegatedModelRole(config, { role })
        : resolveModelRole(config, { role });
      if (!selection) return { role, wired, host, effective: null };
      if ("kind" in selection) return { role, wired, host, effective: selection };
      return {
        role,
        wired,
        host,
        // Nothing runnable is configured yet; a pending API key is not an effective connection.
        effective: selection.baseUrl && selection.apiKey ? modelRoleSnapshot(selection) : null
      };
    } catch (error) {
      return {
        role,
        wired,
        host,
        effective: null,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });
  return { roles };
}

/**
 * Replace one built-in Agent's settings, globally or for one project.
 *
 * The whole record is replaced: a field left out follows the level above.
 * A model that does not exist is refused here, so the UI cannot create a
 * broken configuration.
 */
export function saveRoleSettings(
  config: FormicandConfig,
  input: { role: unknown; projectDirectory?: string; settings: unknown }
): FormicandConfig {
  if (
    input.role === "router" &&
    input.settings &&
    typeof input.settings === "object" &&
    "profileId" in input.settings
  )
    assertRoleProfile(input.role, input.settings.profileId);
  if (!isBuiltinRole(input.role)) throw new RequestInputError("请选择有效的内置 Agent");
  const role = input.role;
  // The parser keeps only fields that are set, so an empty record means "follow the level above".
  const parsed = parseRoleSettings(input.settings, ROLE_LABELS[role], role);
  const settings = Object.keys(parsed).length ? parsed : undefined;
  if (settings?.profileId && !parseLocalSelection(settings.profileId)) {
    const registry = modelConnections(config);
    if (!registry.profiles.some((profile) => profile.id === settings.profileId))
      throw new RequestInputError("模型不存在，请刷新设置后重试");
  }
  const next: FormicandConfig = { ...config };
  const roles: RoleModelConfig = { version: 1, ...config.roleModels };
  if (input.projectDirectory) {
    const key = resolve(input.projectDirectory);
    const projects = { ...roles.projects };
    const project = { ...projects[key] };
    if (settings) project[role] = settings;
    else delete project[role];
    if (Object.keys(project).length) projects[key] = project;
    else delete projects[key];
    if (Object.keys(projects).length) roles.projects = projects;
    else delete roles.projects;
  } else {
    const host = { ...roles.host };
    if (settings) host[role] = settings;
    else delete host[role];
    if (Object.keys(host).length) roles.host = host;
    else delete roles.host;
  }
  if (roles.host || roles.projects) next.roleModels = roles;
  else delete next.roleModels;
  return next;
}
