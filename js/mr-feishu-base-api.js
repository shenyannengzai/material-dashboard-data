/**
 * 飞书新过审名单 · 导入前实时刷新基准。
 *
 * 背景：
 *   去重基准此前靠「每日定时任务」刷新一次，一旦那天没跑成、或导入时忘了先跑，
 *   就会拿过期基准去比 —— 2026-12-10 导入 780 条全是重复素材，就是这么来的。
 *   现在改成「每次导入前现拉」：不导入不拉，导入就一定拉，基准不可能过期。
 *
 * 为什么需要本地服务：
 *   看板是纯静态页面（http.server 只发文件），浏览器无法直接调 lark-cli。
 *   所以由 scripts/review_base_server.py 在本机 8903 端口承接，
 *   它内部跑 sync_feishu_review_history.py 并回传 CID 列表。
 *
 * 失败策略（用户选定）：直接中止导入，绝不拿旧基准硬导。
 */
window.MRBaseApi = (function () {
  var ENDPOINT = "http://127.0.0.1:8903/api/review-base";
  var TIMEOUT = 190000; // lark-cli 拉 2000 行约 2s，留足余量

  function hint() {
    return "无法连接本地基准服务（127.0.0.1:8903）。请先执行：bash scripts/start_local.sh start";
  }

  /**
   * 拉取飞书最新名单，成功时同步写入 window.MR_FEISHU_LIVE_CIDS / _UPDATED，
   * 让 MRStore.getHistoryCids() 立刻用上新基准。
   * @returns {Promise<{ok:boolean,count?:number,updatedAt?:string,error?:string}>}
   */
  function refresh() {
    return new Promise(function (resolve) {
      var ctrl = typeof AbortController === "function" ? new AbortController() : null;
      var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, TIMEOUT);
      var url = ENDPOINT + "?force=1&_t=" + Date.now();

      fetch(url, { cache: "no-store", signal: ctrl ? ctrl.signal : undefined })
        .then(function (resp) {
          return resp.json().catch(function () {
            throw new Error("基准服务返回了非 JSON 内容（HTTP " + resp.status + "）");
          });
        })
        .then(function (data) {
          clearTimeout(timer);
          if (!data || !data.ok) {
            resolve({ ok: false, error: (data && data.error) || "基准服务返回失败" });
            return;
          }
          var cids = data.cids || [];
          if (!cids.length) {
            resolve({ ok: false, error: "飞书名单拉到 0 条，拒绝作为基准" });
            return;
          }
          window.MR_FEISHU_LIVE_CIDS = cids;
          window.MR_FEISHU_LIVE_UPDATED = data.updatedAt || "";
          window.MR_FEISHU_LIVE_COUNT = cids.length;
          resolve({ ok: true, count: cids.length, updatedAt: data.updatedAt || "" });
        })
        .catch(function (err) {
          clearTimeout(timer);
          var msg = err && err.name === "AbortError"
            ? "拉取飞书名单超时（>190s）"
            : (err && err.message) || "网络异常";
          resolve({ ok: false, error: msg + "｜" + hint() });
        });
    });
  }

  return { refresh: refresh, endpoint: ENDPOINT };
})();
