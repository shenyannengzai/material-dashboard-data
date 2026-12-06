/**
 * 金币洞察：近7天金币 TOP20
 * 取数与统计口径与非金币洞察一致：
 * 取「每日 TOP20 追踪」底表，t-2 ~ t-8 共 7 天（t 为系统当天），
 * 无数据的日期自动跳过，仅统计金币方向素材，同一 CID 跨天消耗累加，按消耗降序取 TOP20。
 */
(function () {
  "use strict";

  var toastEl = document.getElementById("toast");
  var toastTimer = null;

  var goldTitle = document.getElementById("goldTitle");
  var goldSubtitle = document.getElementById("goldSubtitle");
  var goldBody = document.getElementById("goldBody");
  var goldRuleExample = document.getElementById("goldRuleExample");
  var lastUpdated = document.getElementById("lastUpdated");
  var syncBadge = document.getElementById("syncBadge");
  var syncBadgeText = document.getElementById("syncBadgeText");

  function showToast(msg, isError) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.className = isError ? "toast error" : "toast";
    toastEl.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.hidden = true; }, 3600);
  }

  function esc(s) {
    return window.Utils ? window.Utils.escapeHtml(s) : String(s == null ? "" : s);
  }
  function money(n) {
    return window.Utils ? window.Utils.money(n) : "¥" + Number(n || 0).toFixed(2);
  }
  function wan(n) { return "¥" + ((Number(n) || 0) / 10000).toFixed(2) + "万"; }

  function ymd(d) {
    var p = function (n) { return String(n).padStart(2, "0"); };
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
  }
  function shiftDate(s, days) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ""));
    if (!m) return "";
    var d = new Date(+m[1], +m[2] - 1, +m[3]);
    d.setDate(d.getDate() + days);
    return ymd(d);
  }

  /** 金币方向：优先用取数逻辑修改器里的规则判定，规则未加载时用内置兜底 */
  function isGoldDirection(raw) {
    if (window.RuleEngine && typeof window.RuleEngine.isGoldDirection === "function") {
      return window.RuleEngine.isGoldDirection(raw);
    }
    var d = String(raw || "").trim();
    return d.indexOf("金币") !== -1 && d.indexOf("非金币") === -1;
  }

  function cleanDir(raw) {
    if (window.RuleEngine && typeof window.RuleEngine.normalizeDirection === "function") {
      return window.RuleEngine.normalizeDirection(raw);
    }
    return String(raw || "").trim() || "未分类";
  }

  /** 取 t-2 至 t-8 范围内有数据的日期（按日期降序） */
  function windowDates() {
    var today = ymd(new Date());
    var all = window.Store ? window.Store.getDates() : [];
    var out = [];
    for (var i = 2; i <= 8; i++) {
      var d = shiftDate(today, -i);
      if (all.indexOf(d) !== -1) out.push(d);
    }
    return out;
  }

  function renderGold() {
    if (!goldBody) return;
    var dates = windowDates();
    var today = ymd(new Date());
    var start = shiftDate(today, -8);
    var end = shiftDate(today, -2);

    if (goldTitle) goldTitle.textContent = "近7天金币 TOP20";
    if (goldRuleExample) {
      goldRuleExample.textContent = "统计窗口 " + start + " ~ " + end +
        "（t=" + today + "）；本次命中 " + dates.length + " 天有数据，无数据的日期自动跳过。";
    }
    if (goldSubtitle) {
      goldSubtitle.textContent = "金币方向 · 同一 CID 跨天消耗累加 · 降序排名" +
        (lastUpdated && lastUpdated.textContent && lastUpdated.textContent !== "—"
          ? " · " + lastUpdated.textContent : "");
    }

    if (!dates.length) {
      goldBody.innerHTML = '<div class="empty-state"><strong>暂无统计数据</strong>' +
        '统计窗口 ' + start + " ~ " + end + ' 内暂无每日 TOP20 底表数据，请先在「每日 TOP20 追踪」导入。</div>';
      return;
    }

    // 按 CID 合并跨天消耗
    var agg = {};
    dates.forEach(function (date) {
      var rec = window.Store.getData(date);
      var rows = rec && rec.rows ? rec.rows : [];
      rows.forEach(function (r) {
        var dirRaw = window.RuleEngine && typeof window.RuleEngine.rawDirectionOf === "function"
          ? window.RuleEngine.rawDirectionOf(r)
          : (r["素材方向"] || r["方向"] || "");
        if (!isGoldDirection(dirRaw)) return;
        var cid = String(r["素材cid"] || r["素材CID"] || "").trim();
        if (!cid) return;
        var spend = Number(r["消耗"]) || 0;
        if (!agg[cid]) {
          agg[cid] = {
            cid: cid,
            name: r["素材名称"] || "",
            direction: cleanDir(dirRaw),
            spend: 0,
            count: 0
          };
        }
        agg[cid].spend += spend;
        agg[cid].count += 1;
      });
    });

    var list = Object.keys(agg).map(function (k) { return agg[k]; })
      .sort(function (a, b) { return b.spend - a.spend; })
      .slice(0, 20);

    if (!list.length) {
      goldBody.innerHTML = '<div class="empty-state"><strong>暂无金币素材</strong>' +
        '统计窗口内未发现金币方向素材，请检查底表中的「素材方向」字段。</div>';
      return;
    }

    var max = list[0].spend || 1;
    var rowsHtml = list.map(function (it, i) {
      return '<tr>' +
        '<td class="rank-cell"><span class="rank' + (i < 3 ? " rank-" + (i + 1) : "") + '">' + (i + 1) + '</span></td>' +
        '<td class="cid-cell" title="' + esc(it.cid) + '">' + esc(it.cid) + '</td>' +
        '<td class="material-name-cell" title="' + esc(it.name) + '">' + esc(it.name) + '</td>' +
        '<td><span class="tag">' + esc(it.direction) + '</span></td>' +
        '<td class="spend-cell"><span class="spend-value">' + money(it.spend) + '</span>' +
          '<div class="spend-bar-track"><div class="spend-bar-fill" style="width:' +
          (it.spend / max * 100).toFixed(1) + '%"></div></div></td>' +
        '<td>' + wan(it.spend) + '</td>' +
        '</tr>';
    }).join("");

    var total = list.reduce(function (a, x) { return a + x.spend; }, 0);
    goldBody.innerHTML =
      '<div class="table-wrap"><table class="data-table">' +
        '<thead><tr><th class="rank-cell">排名</th><th>素材CID</th><th>素材名称</th>' +
        '<th>方向</th><th class="spend-cell">消耗</th><th>消耗(万)</th></tr></thead>' +
        '<tbody>' + rowsHtml + '</tbody>' +
      '</table></div>' +
      '<div class="source-body" style="border-top:1px solid var(--border)">' +
        '<div class="source-row"><span class="source-label">统计日期</span><span>' +
          start + " ~ " + end + '（命中 ' + dates.length + ' 天）</span></div>' +
        '<div class="source-row"><span class="source-label">TOP20 合计</span><span>' +
          money(total) + ' · ' + list.length + ' 条素材</span></div>' +
      '</div>';
  }

  /* ---------------- 云端同步与状态 ---------------- */
  function setBadge(kind) {
    if (!syncBadge) return;
    syncBadge.className = "sync-badge sync-" + (kind || "cloud");
    if (syncBadgeText) {
      syncBadgeText.textContent = { cloud: "实时共享", local: "仅本地", syncing: "同步中", error: "同步异常", snapshot: "静态快照", live: "实时数据", publishing: "同步上线中" }[kind] || "实时共享";
    }
  }

  var pollTimer = null;
  function startPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(function () {
      if (window.Cloud && typeof window.Cloud.pull === "function") {
        window.Cloud.pull({ silent: true }).then(function (r) {
          if (r && r.changed) renderGold();
        });
      }
    }, 12000);
  }

  function onCloudChange(status) {
    var kind = status && status.kind ? status.kind : "cloud";
    setBadge(kind);
    if (lastUpdated) {
      lastUpdated.textContent = "数据更新：" + (status && status.message ? status.message : "已加载数据");
    }
    if (status && status.dataChanged) renderGold();
  }

  /* ---------------- 启动 ---------------- */
  if (window.RuleEngine) window.RuleEngine.onChange(renderGold);
  renderGold();
  var ready = window.Cloud
    ? window.Cloud.bootstrap(onCloudChange)
    : Promise.resolve({});
  ready.then(function (result) {
    renderGold();
    if (result && result.error) showToast("云端连接失败：" + result.error + "，当前显示本机数据。", true);
  }).catch(function () {
    renderGold();
  });
  startPolling();
})();
