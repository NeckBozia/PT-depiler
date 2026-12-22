// [mine] 远程配置共享类型与默认行为（URL/Token 仅在本地构建时由 .env.local 注入，不入公开仓库）

export type TEmptySubTitleMode = "prompt" | "abort" | "title";

export interface IMineRemoteBehaviorConfig {
  directPushSites: string[];
  savePathMaxBytes: number;
  emptySubTitleMode: TEmptySubTitleMode;
}

export const DEFAULT_MINE_BEHAVIOR_CONFIG: IMineRemoteBehaviorConfig = {
  directPushSites: ["mteam"],
  savePathMaxBytes: 240,
  emptySubTitleMode: "prompt",
};

export interface IRemoteConfigPayload {
  version?: number;
  downloaders?: Record<string, any>;
  sites?: Record<string, any>;
  config?: Record<string, any>;
  mine?: Partial<IMineRemoteBehaviorConfig>;
}

export interface IRemoteConfigState {
  configured: boolean;
  etag?: string;
  lastSyncAt?: number;
  lastSuccessAt?: number;
  lastStatus?: "ok" | "not_modified" | "error" | "unconfigured";
  lastError?: string;
  mine: IMineRemoteBehaviorConfig;
}

export const REMOTE_CONFIG_STORAGE_KEY = "__ptd_mine_remote_config";

export function normalizeMineBehaviorConfig(
  raw?: Partial<IMineRemoteBehaviorConfig> | null,
): IMineRemoteBehaviorConfig {
  const directPushSites =
    Array.isArray(raw?.directPushSites) && raw.directPushSites.every((s) => typeof s === "string")
      ? raw.directPushSites
      : DEFAULT_MINE_BEHAVIOR_CONFIG.directPushSites;

  const savePathMaxBytes =
    typeof raw?.savePathMaxBytes === "number" &&
    Number.isFinite(raw.savePathMaxBytes) &&
    raw.savePathMaxBytes >= 32 &&
    raw.savePathMaxBytes <= 250
      ? Math.floor(raw.savePathMaxBytes)
      : DEFAULT_MINE_BEHAVIOR_CONFIG.savePathMaxBytes;

  const emptySubTitleMode: TEmptySubTitleMode =
    raw?.emptySubTitleMode === "prompt" || raw?.emptySubTitleMode === "abort" || raw?.emptySubTitleMode === "title"
      ? raw.emptySubTitleMode
      : DEFAULT_MINE_BEHAVIOR_CONFIG.emptySubTitleMode;

  return {
    directPushSites,
    savePathMaxBytes,
    emptySubTitleMode,
  };
}

export async function getMineBehaviorConfig(): Promise<IMineRemoteBehaviorConfig> {
  try {
    const stored = (await chrome.storage.local.get(REMOTE_CONFIG_STORAGE_KEY))?.[REMOTE_CONFIG_STORAGE_KEY] as
      Partial<IRemoteConfigState> | undefined;
    return normalizeMineBehaviorConfig(stored?.mine);
  } catch {
    return DEFAULT_MINE_BEHAVIOR_CONFIG;
  }
}
