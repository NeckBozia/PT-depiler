<script setup lang="ts">
import { computed, ref, shallowRef } from "vue";
import { useI18n } from "vue-i18n";
import { type ITorrent } from "@ptd/site";

import { sendMessage } from "@/messages.ts";
import { useRuntimeStore } from "@/options/stores/runtime.ts";
import { useMetadataStore } from "@/options/stores/metadata.ts";

import { usePtdData, useRemoteDownloadDialogData } from "../injectionKeys.ts";
import { copyTextToClipboard, doKeywordSearch, siteInstance } from "../utils.ts";

import SpeedDialBtn from "../components/SpeedDialBtn.vue";
import TorrentFavoriteDialog from "@/options/components/TorrentFavoriteDialog.vue";
import { sendTorrentToDownloader } from "@/options/components/SentToDownloaderDialog/utils.ts";
import { getMineBehaviorConfig } from "@/shared/remoteConfig.ts";

const metadataStore = useMetadataStore();
const runtimeStore = useRuntimeStore();
const { t } = useI18n();

const ptdData = usePtdData();
const enabledDownloadersBySite = computed(() => {
  return metadataStore.getEnabledDownloadersBySite(ptdData.siteId ?? "");
});

async function parseDetailPage() {
  const parsedResult = await siteInstance.value?.transformDetailPage(document);

  if (typeof parsedResult?.link === "undefined") {
    runtimeStore.showSnackbar(t("contentScript.cannotParseDetailLink"), { color: "error" });
    throw new Error("无法解析当前页面种子链接");
  }

  // 更新搜索状态，方便 SentToDownloaderDialog 中替换
  runtimeStore.search.searchPlanKey = "all";
  runtimeStore.search.searchKey = parsedResult?.title ?? "";

  return parsedResult!;
}

const remoteDownloadDialogData = useRemoteDownloadDialogData();
const isRemoteDownloading = ref(false);

function handleLinkCopy() {
  parseDetailPage()
    .then(async (torrent) => {
      const downloadUrl = await sendMessage("getTorrentDownloadLink", torrent);

      const copied = await copyTextToClipboard(downloadUrl);
      runtimeStore.showSnackbar(copied ? t("contentScript.copyLinkSuccess") : t("contentScript.copyLinkFailed"), {
        color: copied ? "success" : "error",
      });
    })
    .catch(() => {});
}

async function handleRemoteDownload(isDefaultSend = false, event?: MouseEvent) {
  if (isRemoteDownloading.value) {
    return;
  }

  isRemoteDownloading.value = true;
  try {
    const torrent = await parseDetailPage();

    // [mine] 仅在推送且 M-Team 详情页 DOM 未取到副标题时调接口兜底；接口报错直接透传并中止，不吞错
    if (ptdData.siteId === "mteam" && !torrent.subTitle) {
      try {
        torrent.subTitle = await sendMessage("getTorrentSubTitle", torrent);
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        runtimeStore.showSnackbar(`[${torrent.title}] 获取副标题失败，已中止推送：${reason}`, { color: "error" });
        return;
      }
    }

    // [mine] 仅对远程配置指定的直推站点（默认 mteam）启用单下载器直推（不挂载弹窗、避免闪烁）；PTTime 等其他站点及按住 Shift/Alt 点击照常弹窗
    const mineConfig = await getMineBehaviorConfig();
    const forceDialog = Boolean(event?.shiftKey || event?.altKey);
    const isDirectPushSite = Boolean(ptdData.siteId && mineConfig.directPushSites.includes(ptdData.siteId));
    if (!isDefaultSend && !forceDialog && isDirectPushSite) {
      const onlyDownloader = enabledDownloadersBySite.value.length === 1 ? enabledDownloadersBySite.value[0] : null;
      if (onlyDownloader && (onlyDownloader.suggestFolders ?? []).length <= 1) {
        await sendTorrentToDownloader([torrent], onlyDownloader.id, {
          localDownload: true,
          addAtPaused: !(onlyDownloader.feature?.DefaultAutoStart ?? true),
          savePath: onlyDownloader.suggestFolders?.[0] ?? "",
          label: "",
          uploadSpeedLimit: 0,
          advanceAddTorrentOptions: { ...onlyDownloader.advanceAddTorrentOptions },
        });
        return;
      }
    }

    remoteDownloadDialogData.torrents = [torrent];
    remoteDownloadDialogData.isDefaultSend = isDefaultSend;
    remoteDownloadDialogData.show = true;
  } catch {
    // parseDetailPage 失败时已在内部提示
  } finally {
    isRemoteDownloading.value = false;
  }
}

function handleSearch() {
  parseDetailPage()
    .then((torrent) => {
      doKeywordSearch(torrent.title || "");
    })
    .catch(() => {});
}

// 收藏当前详情页种子
const favoriteTorrents = shallowRef<ITorrent[]>([]);
const showFavoriteDialog = ref<boolean>(false);

function handleFavorite() {
  parseDetailPage()
    .then((torrent) => {
      favoriteTorrents.value = [torrent];
      showFavoriteDialog.value = true;
    })
    .catch(() => {});
}
</script>

<template>
  <!-- 与种子列表页一致：收藏放在最下面（SpeedDial 中越靠前越靠近主按钮） -->
  <SpeedDialBtn
    key="favorite"
    color="amber"
    icon="mdi-star-plus"
    :title="t('contentScript.favoriteTorrent')"
    @click="handleFavorite"
  />
  <SpeedDialBtn
    key="copy"
    color="light-blue"
    icon="mdi-content-copy"
    :title="t('contentScript.copyLink')"
    @click="handleLinkCopy"
  />
  <SpeedDialBtn
    key="download"
    :disabled="enabledDownloadersBySite.length === 0"
    :loading="isRemoteDownloading"
    color="light-blue"
    icon="mdi-cloud-download"
    :title="t('contentScript.pushTo')"
    @click="(e: MouseEvent) => handleRemoteDownload(false, e)"
  />
  <SpeedDialBtn
    key="download_default"
    v-if="metadataStore.defaultDownloader?.id"
    :disabled="enabledDownloadersBySite.length === 0"
    :loading="isRemoteDownloading"
    color="light-blue"
    icon="mdi-download"
    :title="t('contentScript.pushToDefault')"
    @click="(e: MouseEvent) => handleRemoteDownload(true, e)"
  />
  <SpeedDialBtn
    key="search"
    color="indigo"
    icon="mdi-home-search"
    :title="t('contentScript.quickSearch')"
    @click="handleSearch"
  />

  <TorrentFavoriteDialog v-model="showFavoriteDialog" :torrent-items="favoriteTorrents" />
</template>

<style scoped lang="scss"></style>
