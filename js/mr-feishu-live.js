/**
 * 加载「飞书每日新过审素材汇总」的实时历史 CID 基准。
 *
 * 为什么需要它：
 *   mr-feishu-history.js 里的静态快照停在 2026-11-25（97434 个 CID）。
 *   之后飞书表新增的名单一个都不在快照里 —— 实测快照与飞书当前 1247 个
 *   CID 交集为 0，等于去重完全失效，导入什么都会当成新素材。
 *
 * 数据来源：
 *   dashboard/data/feishu-review-history.json
 *   由 scripts/sync_feishu_review_history.py 从飞书表实时拉取生成。
 *
 * 加载方式：
 *   同步 XHR。因为 material-review-store.js 在页面初始化时就要用它做去重，
 *   异步加载会导致首屏去重基准为空、判断错误。文件只有 ~67KB，同步可接受。
 *   加载失败时静默回退到旧快照（MRStore.getHistoryCids 里有兜底）。
 */
(function () {
  var url = "data/feishu-review-history.json";
  try {
    var xhr = new XMLHttpRequest();
    xhr.open("GET", url, false); // false = 同步
    xhr.send(null);
    if (xhr.status === 200 || xhr.status === 0) {
      var data = JSON.parse(xhr.responseText);
      var cids = (data && data.cids) || [];
      if (cids.length) {
        window.MR_FEISHU_LIVE_CIDS = cids;
        window.MR_FEISHU_LIVE_UPDATED = data.updatedAt || "";
        window.MR_FEISHU_LIVE_COUNT = cids.length;
      }
    }
  } catch (e) {
    // 读不到就让 MRStore 回退旧快照，不阻断页面
    if (window.console && console.warn) {
      console.warn("[mr-feishu-live] 实时去重基准加载失败，回退旧快照：", e.message);
    }
  }
})();
