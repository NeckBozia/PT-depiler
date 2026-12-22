// [mine] 后台远程配置同步：从私有配置端点拉取 JSON，按 ETag 增量同步到 extStorage（metadata / config）
import { toMerged } from "es-toolkit";
import { getHostFromUrl } from "@ptd/site/utils/html.ts"; // 同 base.ts：SW 侧不能导入 @ptd/site 主入口

import { onMessage, sendMessage } from "@/messages.ts";
import type { IConfigPiniaStorageSchema, IMetadataPiniaStorageSchema } from "@/shared/types.ts";
import {
  DEFAULT_MINE_BEHAVIOR_CONFIG,
  normalizeMineBehaviorConfig,
  REMOTE_CONFIG_STORAGE_KEY,
  type IRemoteConfigPayload,
  type IRemoteConfigState,
} from "@/shared/remoteConfig.ts";

import { setupOffscreenDocument } from "./offscreen.ts";
import { flushExtStoragePatches, getExtStorage, setExtStorage } from "./storage.ts";

const REMOTE_CONFIG_ALARM_NAME = "mine-remote-config-sync";
const REMOTE_CONFIG_POLL_MINUTES = 15;

// 仅在本地构建时通过 .env.local（.gitignore 已忽略）注入；公开仓库默认空串，未配置时静默跳过
const REMOTE_CONFIG_URL = ((import.meta.env.VITE_PTD_REMOTE_CONFIG_URL as string | undefined) ?? "").trim();
const REMOTE_CONFIG_TOKEN = ((import.meta.env.VITE_PTD_REMOTE_CONFIG_TOKEN as string | undefined) ?? "").trim();

function isConfigured(): boolean {
  return Boolean(REMOTE_CONFIG_URL && REMOTE_CONFIG_TOKEN);
}

function createEmptyMetadata(): IMetadataPiniaStorageSchema {
  return {
    sites: {},
    solutions: {},
    snapshots: {},
    downloaders: {},
    mediaServers: {},
    backupServers: {},
    defaultSolutionId: "default",
    defaultDownloader: {},
    lastSearchFilter: "",
    lastUserInfo: {},
    lastDownloader: {},
    lastKeepUpload: {},
    lastUserInfoAutoFlushAt: 0,
    siteHostMap: {},
    siteNameMap: {},
  };
}

export async function getRemoteConfigState(): Promise<IRemoteConfigState> {
  const stored = (await chrome.storage.local.get(REMOTE_CONFIG_STORAGE_KEY))?.[REMOTE_CONFIG_STORAGE_KEY] as
    Partial<IRemoteConfigState> | undefined;
  return {
    configured: isConfigured(),
    etag: stored?.etag,
    lastSyncAt: stored?.lastSyncAt,
    lastSuccessAt: stored?.lastSuccessAt,
    lastStatus: stored?.lastStatus ?? (isConfigured() ? undefined : "unconfigured"),
    lastError: stored?.lastError,
    mine: normalizeMineBehaviorConfig(stored?.mine),
  };
}

async function saveRemoteConfigState(state: IRemoteConfigState): Promise<void> {
  await chrome.storage.local.set({ [REMOTE_CONFIG_STORAGE_KEY]: state });
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

let inFlightSync: Promise<IRemoteConfigState> | null = null;

async function doSyncRemoteConfig(force: boolean): Promise<IRemoteConfigState> {
  const prevState = await getRemoteConfigState();
  const now = Date.now();

  if (!isConfigured()) {
    const nextState: IRemoteConfigState = {
      ...prevState,
      configured: false,
      lastStatus: "unconfigured",
      mine: prevState.mine ?? DEFAULT_MINE_BEHAVIOR_CONFIG,
    };
    await saveRemoteConfigState(nextState);
    return nextState;
  }

  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${REMOTE_CONFIG_TOKEN}`,
    };
    if (!force && prevState.etag) {
      headers["If-None-Match"] = prevState.etag;
    }

    const resp = await fetch(REMOTE_CONFIG_URL, {
      method: "GET",
      headers,
      cache: "no-store",
    });

    if (resp.status === 304) {
      const nextState: IRemoteConfigState = {
        ...prevState,
        configured: true,
        lastSyncAt: now,
        lastSuccessAt: now,
        lastStatus: "not_modified",
        lastError: undefined,
      };
      await saveRemoteConfigState(nextState);
      return nextState;
    }

    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} ${resp.statusText || ""}`.trim());
    }

    const payload = (await resp.json()) as IRemoteConfigPayload;
    if (!isPlainObject(payload)) {
      throw new Error("远程配置不是有效的 JSON 对象");
    }

    await flushExtStoragePatches();

    if (isPlainObject(payload.downloaders) || isPlainObject(payload.sites)) {
      const existingMetadata = (await getExtStorage("metadata")) ?? createEmptyMetadata();
      const nextMetadata: IMetadataPiniaStorageSchema = {
        ...createEmptyMetadata(),
        ...existingMetadata,
      };

      if (isPlainObject(payload.downloaders)) {
        nextMetadata.downloaders = payload.downloaders;
      }

      if (isPlainObject(payload.sites)) {
        nextMetadata.sites = payload.sites;
        try {
          await setupOffscreenDocument();
          const { siteHostMap, siteNameMap } = await sendMessage("buildSiteMapForSites", payload.sites);
          nextMetadata.siteHostMap = siteHostMap;
          nextMetadata.siteNameMap = siteNameMap;
        } catch {
          // offscreen 不可用时至少保证站点配置里的主域名可匹配
          const fallbackHostMap: Record<string, string> = { ...nextMetadata.siteHostMap };
          const fallbackNameMap: Record<string, string> = { ...nextMetadata.siteNameMap };
          for (const [siteId, siteConfig] of Object.entries(payload.sites)) {
            if (typeof siteConfig?.url === "string" && siteConfig.url) {
              fallbackHostMap[getHostFromUrl(siteConfig.url)] = siteId;
            }
            fallbackNameMap[siteId] ??= siteId;
          }
          nextMetadata.siteHostMap = fallbackHostMap;
          nextMetadata.siteNameMap = fallbackNameMap;
        }
      }

      await setExtStorage("metadata", nextMetadata);
    }

    if (isPlainObject(payload.config)) {
      const existingConfig = (await getExtStorage("config")) ?? ({} as IConfigPiniaStorageSchema);
      const mergedConfig = toMerged(existingConfig, payload.config) as IConfigPiniaStorageSchema;
      await setExtStorage("config", mergedConfig);
    }

    const nextState: IRemoteConfigState = {
      configured: true,
      etag: resp.headers.get("etag") ?? prevState.etag,
      lastSyncAt: now,
      lastSuccessAt: now,
      lastStatus: "ok",
      lastError: undefined,
      mine: normalizeMineBehaviorConfig(payload.mine ?? prevState.mine),
    };
    await saveRemoteConfigState(nextState);
    return nextState;
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    console.warn("[PTD-mine] 远程配置同步失败（保留本地配置）：", errMsg);
    const nextState: IRemoteConfigState = {
      ...prevState,
      configured: true,
      lastSyncAt: now,
      lastStatus: "error",
      lastError: errMsg,
    };
    await saveRemoteConfigState(nextState);
    return nextState;
  }
}

export function syncRemoteConfig(force = false): Promise<IRemoteConfigState> {
  if (!inFlightSync) {
    inFlightSync = doSyncRemoteConfig(force).finally(() => {
      inFlightSync = null;
    });
  }
  return inFlightSync;
}

onMessage("syncRemoteConfig", async ({ data }) => await syncRemoteConfig(Boolean(data?.force)));
onMessage("getRemoteConfigState", async () => await getRemoteConfigState());

function ensureSyncAlarm() {
  if (!isConfigured()) {
    return;
  }
  chrome.alarms?.create(REMOTE_CONFIG_ALARM_NAME, { periodInMinutes: REMOTE_CONFIG_POLL_MINUTES });
}

chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name === REMOTE_CONFIG_ALARM_NAME) {
    void syncRemoteConfig(false);
  }
});

chrome.runtime.onInstalled.addListener(() => {
  ensureSyncAlarm();
  void syncRemoteConfig(true);
});

chrome.runtime.onStartup.addListener(() => {
  ensureSyncAlarm();
  void syncRemoteConfig(false);
});

// Service Worker 首次激活时兜底检查一次（首次安装加载未打包扩展或刚唤醒时保证立刻拉到配置）
if (isConfigured()) {
  ensureSyncAlarm();
  void getRemoteConfigState().then((state) => {
    if (!state.lastSuccessAt) {
      void syncRemoteConfig(true);
    }
  });
}
