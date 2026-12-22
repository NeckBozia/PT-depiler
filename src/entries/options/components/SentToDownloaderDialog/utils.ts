import type { ITorrent } from "@ptd/site";
import type { TDownloaderKey } from "@/shared/types/storages/metadata.ts";
import type { CAddTorrentOptions } from "@ptd/downloader";
import { datePathTemplateVars, expandPathTemplate } from "@ptd/downloader/utils/pathTemplate.ts";
import { useRuntimeStore } from "@/options/stores/runtime.ts";
import { useMetadataStore } from "@/options/stores/metadata.ts";
import { sendMessage } from "@/messages.ts";
import { getMineBehaviorConfig } from "@/shared/remoteConfig.ts";

// [mine] 清洗并按 UTF-8 字节截断目录名：规避 Windows/SMB 非法字符、控制字符、路径穿越和 btrfs 255 字节上限
const SAVE_PATH_CHAR_MAP: Record<string, string> = {
  "/": "／",
  "\\": "＼",
  ":": "：",
  "*": "＊",
  "?": "？",
  '"': "＂",
  "<": "＜",
  ">": "＞",
  "|": "｜",
};
const SAVE_PATH_MAX_BYTES = 240;
const utf8Encoder = new TextEncoder();

export function sanitizeSavePathSegment(raw: unknown, maxBytes: number = SAVE_PATH_MAX_BYTES): string {
  const cleaned = String(raw ?? "")
    .replace(/\p{Cc}/gu, " ")
    .replace(/[\\/:*?"<>|]/g, (ch) => SAVE_PATH_CHAR_MAP[ch] ?? " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "");

  if (!cleaned || /^\.+$/.test(cleaned)) {
    return "";
  }

  let out = "";
  let byteLen = 0;
  for (const ch of cleaned) {
    const chBytes = utf8Encoder.encode(ch).length;
    if (byteLen + chBytes > maxBytes) {
      break;
    }
    out += ch;
    byteLen += chBytes;
  }

  out = out.trim().replace(/[. ]+$/, "");
  return /^\.+$/.test(out) ? "" : out;
}

export async function sendTorrentToDownloader(
  torrentItems: ITorrent[],
  downloaderId: TDownloaderKey,
  addTorrentOptions: CAddTorrentOptions,
): Promise<void> {
  const runtimeStore = useRuntimeStore();
  const metadataStore = useMetadataStore();
  const mineConfig = await getMineBehaviorConfig();

  // 预处理自定义输入
  // [mine] savePath 的 <...> 不在这里弹框，留到下面模板展开之后按种子处理
  for (const key of ["label"] as (keyof typeof addTorrentOptions)[]) {
    if ((addTorrentOptions[key] as string).includes("<...>")) {
      // 此处允许空字符 ""， 但不允许用户取消（即取消动态替换操作则认为取消推送任务）
      const userInput = prompt(`请输入替换 ${key} 中的 <...> 的内容：`);
      if (userInput !== null) {
        // @ts-ignore
        addTorrentOptions[key] = (addTorrentOptions[key] as string).replace("<...>", () => userInput.trim());
      } else {
        return Promise.reject(`因取消输入 ${key} 中的 <...> 的内容而停止推送`); // 用户取消输入，则跳过该任务
      }
    }
  }

  // 预构造动态替换映射表
  const nowDate = new Date();
  const baseReplaceMap: Record<string, string> = {
    ...datePathTemplateVars(nowDate),
  };

  // 搜索相关动态替换
  if (runtimeStore.search.searchKey !== "") {
    baseReplaceMap["search:keyword"] = runtimeStore.search.searchKey;
  }

  if (runtimeStore.search.searchPlanKey !== "") {
    baseReplaceMap["search:plan"] = metadataStore.getSearchSolutionName(runtimeStore.search.searchPlanKey);
  }

  const promises = [];
  let cancelledCount = 0;
  let handledFailureCount = 0;

  for (const torrent of torrentItems) {
    const realAddTorrentOptions: Partial<CAddTorrentOptions> = { ...addTorrentOptions };

    const replaceMap: Record<string, string> = {
      "torrent.title": torrent.title ?? "",
      "torrent.subTitle": torrent.subTitle ?? "",
      "torrent.category": (torrent.category as string) ?? "",
      ...baseReplaceMap,
    };

    if (torrent.site) {
      replaceMap["torrent.site"] = torrent.site;
      replaceMap["torrent.siteName"] = await metadataStore.getSiteName(torrent.site);
    }

    for (const key of ["savePath", "label"] as const) {
      const value = realAddTorrentOptions[key];
      if (value === "") {
        // 空值表示「交给下载器自己决定」，而不是把空字符串当成路径/标签发过去
        delete realAddTorrentOptions[key];
      } else if (value) {
        realAddTorrentOptions[key] = expandPathTemplate(value, replaceMap) ?? value;
      }
    }

    // [mine] 先完成 $...$ 展开，再替换 savePath 里的 <...>（用回调规避 $& / $$ 转义及二次模板展开）
    // 有副标题时自动清洗+截断填入；无副标题时按远程配置策略处理（默认 prompt 弹框手填）
    if (realAddTorrentOptions.savePath?.includes("<...>")) {
      let segment = sanitizeSavePathSegment(torrent.subTitle, mineConfig.savePathMaxBytes);
      if (!segment) {
        if (mineConfig.emptySubTitleMode === "abort") {
          runtimeStore.showSnackbar(`[${torrent.title}] 未获取到副标题，已中止推送`, { color: "error" });
          handledFailureCount++;
          continue;
        }
        if (mineConfig.emptySubTitleMode === "title") {
          segment = sanitizeSavePathSegment(torrent.title, mineConfig.savePathMaxBytes);
        }
      }
      if (!segment) {
        const userInput = prompt(
          `[${torrent.title || "当前种子"}] 未获取到副标题，请输入保存目录名（留空则不建子目录）：`,
        );
        if (userInput === null) {
          cancelledCount++;
          continue;
        }
        if (userInput.trim() !== "") {
          segment = sanitizeSavePathSegment(userInput, mineConfig.savePathMaxBytes);
          if (!segment) {
            runtimeStore.showSnackbar(`[${torrent.title}] 输入的目录名不合法，已中止推送`, { color: "error" });
            handledFailureCount++;
            continue;
          }
        }
      }
      realAddTorrentOptions.savePath = realAddTorrentOptions.savePath.replaceAll("<...>", () => segment);
      if (realAddTorrentOptions.savePath === "") {
        delete realAddTorrentOptions.savePath;
      }
    }

    promises.push(
      sendMessage("downloadTorrent", {
        torrent,
        downloaderId: downloaderId,
        addTorrentOptions: realAddTorrentOptions as CAddTorrentOptions,
      })
        .then((res) => {
          // [mine] downloadTorrent 内部会 catch 异常并通过 errorMessage 返回，这里把真实失败原因直接透传到页面
          if (res?.downloadStatus === "failed") {
            const reason = res.errorMessage ? `：${res.errorMessage}` : "";
            runtimeStore.showSnackbar(`[${torrent.title}] 发送到下载器失败${reason}`, { color: "error" });
            handledFailureCount++;
          }
          return res;
        })
        .catch((x) => {
          runtimeStore.showSnackbar(`[${torrent.title}] 发送到下载器失败！错误信息： ${x}`, { color: "error" });
          handledFailureCount++;
          return { downloadStatus: "failed" as const };
        }),
    );
  }

  await Promise.all(promises)
    .then((status) => {
      if (status.length > 0) {
        const pendingCount = status.filter((x) => x?.downloadStatus === "pending").length;
        const failedCount = status.filter((x) => x?.downloadStatus === "failed").length;
        const successCount = status.length - failedCount;

        // [mine] 全部失败且逐条已报过具体错误时，不再追加“成功发送 0 个任务”的冗余汇总提示
        if (successCount === 0 && failedCount <= handledFailureCount) {
          return;
        }

        const color = failedCount > 0 ? "warning" : "success";
        runtimeStore.showSnackbar(
          `成功发送 ${successCount} 个任务到下载器` +
            (pendingCount > 0 ? `（${pendingCount}在下载队列中）` : "") +
            (failedCount > 0 ? `，有 ${failedCount} 个任务发送失败` : ""),
          { color },
        );
      } else if (cancelledCount === 0 && handledFailureCount === 0) {
        runtimeStore.showSnackbar("似乎并没有任务发送到下载器", { color: "warning" });
      }
    })
    .catch((_x) => {
      runtimeStore.showSnackbar("有任务发送到下载器失败，请在下载历史页面重试", { color: "error" });
    });
}
