/**
 * 每日数据概览
 * 数据来自「每日 TOP20 追踪」添加的表格（云表 material_daily / 本地 Store）：
 *   当日消耗 dayTotal 即为汽水音乐消耗（结算周期 180 天，最新可查 t-2 日）。
 * 大盘消耗 / 渗透率已预留位置，暂不取数。
 */
(function () {
  var dateSelect = document.getElementById("overviewDateSelect");
  var kpiEl = document.getElementById("overviewKpi");
  var deltaSlot = document.getElementById("deltaReasonSlot");
  var lastUpdated = document.getElementById("lastUpdated");
  var ruleExample = document.getElementById("ruleExample");
  var syncBadge = document.getElementById("syncBadge");
  var syncBadgeText = document.getElementById("syncBadgeText");
  var toastEl = document.getElementById("toast");
  var currentDate = null;
  var userPickedDate = false; // 用户手动选择后才固定日期，否则始终跟随最新已刷新日期
  var toastTimer = null;
  var activeTab = "overview";
  var matrixData = null;   // 分组矩阵表的最新数据，供「复制表格」取用
  var PALETTE = ["#2563eb", "#0d9488", "#d97706", "#7c3aed", "#db2777", "#0891b2", "#65a30d", "#4f46e5"];

  /* 人员代号：小组消耗 = 组长 + 后期；编导不计入组总 */
  var GROUPS = [
    {
      name: "一组",
      leader: { name: "龚鑫", code: "gx" },
      editors: [
        { name: "操基翔", code: "cjx" }, { name: "蔡照坤", code: "czk" },
        { name: "吴卫衡", code: "wwh" }, { name: "马芩芩", code: "mqq" },
        { name: "钱本科", code: "qbk" }
      ],
      directors: [{ name: "周子俊", code: "zzj" }, { name: "桑金叶", code: "sjy" }]
    },
    {
      name: "二组",
      leader: { name: "王亚锋", code: "wyf" },
      editors: [
        { name: "邹旭", code: "zx" }, { name: "金雯", code: "JJW" },
        { name: "刘宇浪", code: "Lazy" }, { name: "杨学志", code: "yay" },
        { name: "徐如懿", code: "xry" }, { name: "吴文菲", code: "wwf" }
      ],
      directors: [{ name: "李君茹", code: "ljr" }, { name: "王雨萌", code: "wym" }]
    },
    {
      name: "三组",
      leader: { name: "唐能", code: "tnt" },
      editors: [
        { name: "刘文哲", code: "lwz" }, { name: "刘颖", code: "liuy" },
        { name: "周顺洪", code: "zsh" }
      ],
      directors: [{ name: "程笑妍", code: "cxy" }]
    }
  ];

  /** 强制以「万」为单位展示金额 */
  function wan(n) { return "¥" + ((Number(n) || 0) / 10000).toFixed(2) + "万"; }

  function showToast(msg, isError) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.className = isError ? "toast error" : "toast";
    toastEl.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.hidden = true; }, 3600);
  }

  function shiftDate(s, days) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ""));
    if (!m) return "";
    var d = new Date(+m[1], +m[2] - 1, +m[3]);
    d.setDate(d.getDate() + days);
    var p = function (n) { return String(n).padStart(2, "0"); };
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
  }

  /** 日历上前一天；无数据时回退到上一个有数据的日期 */
  function previousDate(dates, target) {
    var byCalendar = shiftDate(target, -1);
    if (dates.indexOf(byCalendar) !== -1) return { date: byCalendar, exact: true };
    var i = dates.indexOf(target);
    if (i !== -1 && i + 1 < dates.length) return { date: dates[i + 1], exact: false };
    return null;
  }

  function dayTotalOf(date) {
    var rec = window.Store && window.Store.getData(date);
    if (!rec || rec.dayTotal == null) return null;
    var v = Number(rec.dayTotal);
    return isNaN(v) ? null : v;
  }

  /** 当月日耗：当前查看日期所在月份的已刷新总消耗 ÷ 已刷新天数 */
  function monthlyAverage(target) {
    var ym = String(target || "").slice(0, 7); // 例如 2026-11
    if (!ym) return null;
    var dates = window.Store ? window.Store.getDates() : [];
    var sum = 0, count = 0;
    dates.forEach(function (d) {
      if (String(d).slice(0, 7) !== ym) return;
      var v = dayTotalOf(d);
      if (v == null) return;
      sum += v;
      count++;
    });
    if (!count) return null;
    return { total: sum, days: count, avg: sum / count };
  }

  function deltaHtml(cur, prev, prevDate, exact) {
    if (cur == null || prev == null) {
      return '<div class="kpi-value">—</div>' +
        '<div class="kpi-sub">前一日消耗数据缺失，无法计算环比</div>';
    }
    var diff = cur - prev;
    var rate = prev !== 0 ? diff / prev : null;
    var cls = diff > 0 ? "ov-up" : (diff < 0 ? "ov-down" : "ov-flat");
    var sign = diff > 0 ? "+" : (diff < 0 ? "−" : "");
    var arrow = diff > 0 ? "↑" : (diff < 0 ? "↓" : "→");
    var rateText = rate == null ? "—" : (rate > 0 ? "+" : (rate < 0 ? "−" : "")) + (Math.abs(rate) * 100).toFixed(1) + "%";
    var label = exact ? "前一日" : "上一数据日";
    return '<div class="kpi-value ' + cls + '">' + sign + wan(Math.abs(diff)) + '</div>' +
      '<div class="ov-value-sub ' + cls + '">' + arrow + ' ' + rateText + '</div>' +
      '<div class="kpi-sub">' + label + '（' + prevDate + '）' + window.Utils.compact(prev) + '</div>';
  }

  function kpiCard(opts) {
    return '<div class="kpi-card' + (opts.placeholder ? ' kpi-placeholder' : '') + '" style="--accent-color:' + opts.color + '">' +
      '<div class="kpi-label">' + opts.label + '</div>' +
      (opts.body || ('<div class="kpi-value">' + opts.value + '</div><div class="kpi-sub">' + opts.sub + '</div>')) +
      '</div>';
  }

  /* ------------------------------------------------------------------
   * 涨跌原因：按「方向」维度拆解当日与前一日（或上一数据日）的差异，
   * 找出贡献最大的拉涨 / 拉跌方向，给出一句可读的归因结论 + 明细。
   *
   * 之所以按方向拆：方向是投放侧唯一能直接调整的口径（预算分配、素材
   * 供给都落在方向上），比按成员或按计划更接近「为什么涨跌」的答案。
   * ------------------------------------------------------------------ */

  /** 取某一日的方向统计；无全量聚合时返回 null（不退化成 TOP20 以免误导） */
  function dirStatsOf(date) {
    if (!date || !window.DirectionAgg) return null;
    var agg = window.DirectionAgg.has(date) ? window.DirectionAgg.get(date) : null;
    if (!agg) return null;
    var stats = window.RuleEngine && window.RuleEngine.statsFromAgg
      ? window.RuleEngine.statsFromAgg(agg) : null;
    if (!stats || !stats.length) return null;
    var map = {};
    stats.forEach(function (s) { map[s.name] = s.amount; });
    var total = stats.reduce(function (a, s) { return a + s.amount; }, 0);
    return { map: map, total: total, count: stats.length };
  }

  /**
   * 计算涨跌归因。
   * 返回 { ok, cur, prev, prevDate, exact, diff, rate, ups, downs, newDirs, goneDirs }
   * ups/downs 为按贡献绝对值排序的前若干个方向：{ name, cur, prev, diff }
   */
  function deltaReason(curDate, prevDate, exact) {
    var cur = dirStatsOf(curDate);
    var prev = dirStatsOf(prevDate);
    if (!cur || !prev) {
      return {
        ok: false,
        why: !cur ? "当日缺少全量底表，无法做方向归因"
                  : "前一日缺少全量底表，无法做方向归因",
        curDate: curDate, prevDate: prevDate, exact: exact
      };
    }

    var names = {};
    Object.keys(cur.map).forEach(function (k) { names[k] = true; });
    Object.keys(prev.map).forEach(function (k) { names[k] = true; });

    var rows = Object.keys(names).map(function (n) {
      var c = cur.map[n] || 0;
      var p = prev.map[n] || 0;
      return { name: n, cur: c, prev: p, diff: c - p };
    });

    var ups = rows.filter(function (r) { return r.diff > 0; })
      .sort(function (a, b) { return b.diff - a.diff; });
    var downs = rows.filter(function (r) { return r.diff < 0; })
      .sort(function (a, b) { return a.diff - b.diff; });

    // 结构变化：前一日为 0、当日有量（新增投放）；当日归零（停投）
    var newDirs = rows.filter(function (r) { return r.prev === 0 && r.cur > 0; })
      .sort(function (a, b) { return b.cur - a.cur; });
    var goneDirs = rows.filter(function (r) { return r.cur === 0 && r.prev > 0; })
      .sort(function (a, b) { return a.prev - b.prev; });

    var diff = cur.total - prev.total;
    return {
      ok: true,
      curDate: curDate, prevDate: prevDate, exact: exact,
      cur: cur.total, prev: prev.total,
      diff: diff,
      rate: prev.total ? diff / prev.total : null,
      dirCount: { cur: cur.count, prev: prev.count },
      ups: ups, downs: downs,
      newDirs: newDirs, goneDirs: goneDirs,
      rows: rows
    };
  }

  /** 一句结论：把幅度、主导方向、结构变化串成可读的话 */
  function reasonSentence(r) {
    if (!r.ok) return r.why;
    var absDiff = Math.abs(r.diff);
    var rateText = r.rate == null ? "—"
      : (r.rate > 0 ? "+" : (r.rate < 0 ? "−" : "")) + (Math.abs(r.rate) * 100).toFixed(1) + "%";

    if (absDiff < 1) {
      return "与" + (r.exact ? "昨日" : "上一数据日") + "基本持平，方向结构没有明显变化。";
    }

    var up = r.diff > 0;
    var primary = up ? r.ups[0] : r.downs[0];
    var parts = [];
    parts.push((up ? "上涨 " : "下降 ") + wan(absDiff) + "（" + rateText + "）");

    if (primary) {
      var share = absDiff ? Math.abs(primary.diff) / absDiff : 0;
      parts.push("主要由「" + primary.name + "」" +
        (primary.diff > 0 ? "增加 " : "减少 ") + wan(Math.abs(primary.diff)) +
        " 拉动，占变动额的 " + (share * 100).toFixed(0) + "%");
    }

    var secondary = up ? r.ups[1] : r.downs[1];
    if (secondary && absDiff) {
      var s2 = Math.abs(secondary.diff) / absDiff;
      if (s2 >= 0.12) {
        parts.push("其次「" + secondary.name + "」" +
          (secondary.diff > 0 ? "增加 " : "减少 ") + wan(Math.abs(secondary.diff)) +
          "（占 " + (s2 * 100).toFixed(0) + "%）");
      }
    }

    // 反向拖累：涨幅里被谁往下拉，跌幅里被谁托住
    var counter = up ? r.downs[0] : r.ups[0];
    if (counter && absDiff && Math.abs(counter.diff) / absDiff >= 0.15) {
      parts.push("同时「" + counter.name + "」" +
        (counter.diff > 0 ? "增加 " : "减少 ") + wan(Math.abs(counter.diff)) +
        "，对整体形成" + (counter.diff > 0 ? "托底" : "拖累"));
    }

    if (r.newDirs.length) {
      parts.push("新增投放方向 " + r.newDirs.length + " 个（" +
        r.newDirs.slice(0, 2).map(function (d) { return d.name; }).join("、") +
        (r.newDirs.length > 2 ? " 等" : "") + "）");
    }
    if (r.goneDirs.length) {
      parts.push("停投方向 " + r.goneDirs.length + " 个（" +
        r.goneDirs.slice(0, 2).map(function (d) { return d.name; }).join("、") +
        (r.goneDirs.length > 2 ? " 等" : "") + "）");
    }

    return parts.join("；") + "。";
  }

  /** 渲染「涨跌原因」整块：结论 + 拉涨/拉跌双榜 + 结构变化 */
  function renderDeltaReason(r) {
    var head = '<div class="card-head"><div>' +
      '<h2>与昨日消耗涨跌原因</h2>' +
      '<p>' + (r.ok
        ? '对比 ' + r.prevDate + ' → ' + r.curDate + ' · 按素材方向拆解消耗变动'
        : '缺少可比数据') + '</p>' +
      '</div></div>';

    if (!r.ok) {
      return '<div class="card">' + head +
        '<div class="card-body"><div class="empty-state" style="padding:26px 0">' +
        '<strong>暂无法做涨跌归因</strong>' + window.Utils.escapeHtml(r.why) +
        '</div></div></div>';
    }

    var up = r.diff > 0;
    var cls = up ? "ov-up" : (r.diff < 0 ? "ov-down" : "ov-flat");
    var sign = up ? "+" : (r.diff < 0 ? "−" : "");
    var rateText = r.rate == null ? "—"
      : (r.rate > 0 ? "+" : (r.rate < 0 ? "−" : "")) + (Math.abs(r.rate) * 100).toFixed(1) + "%";
    var label = r.exact ? "昨日" : "上一数据日";

    var verdict =
      '<div class="dr-verdict">' +
        '<div class="dr-sum">' +
          '<span class="dr-sum-label">较' + label + '</span>' +
          '<strong class="' + cls + '">' + sign + wan(Math.abs(r.diff)) + '</strong>' +
          '<span class="dr-rate ' + cls + '">' + rateText + '</span>' +
        '</div>' +
        '<p class="dr-sentence">' + window.Utils.escapeHtml(reasonSentence(r)) + '</p>' +
      '</div>';

    /** 单侧榜单：取贡献绝对值最大的前 6 个方向 */
    function rankList(title, list, kind) {
      if (!list.length) {
        return '<div class="dr-col"><h3 class="dr-col-title">' + title + '</h3>' +
          '<div class="dr-empty">无</div></div>';
      }
      var top = list.slice(0, 6);
      var maxAbs = Math.abs(top[0].diff) || 1;
      var rows = top.map(function (it) {
        var w = Math.abs(it.diff) / maxAbs * 100;
        var amountText = (it.diff > 0 ? "+" : "−") + wan(Math.abs(it.diff)).replace("¥", "");
        return '<li class="dr-item">' +
          '<span class="dr-name" title="' + window.Utils.escapeHtml(it.name) + '">' +
            window.Utils.escapeHtml(it.name) + '</span>' +
          '<span class="dr-bar-track"><span class="dr-bar dr-bar-' + kind +
            '" style="width:' + w.toFixed(1) + '%"></span></span>' +
          '<span class="dr-amount">' + amountText + '</span>' +
          '</li>';
      }).join('');
      return '<div class="dr-col"><h3 class="dr-col-title">' + title + '</h3>' +
        '<ul class="dr-list">' + rows + '</ul></div>';
    }

    var cols = '<div class="dr-cols">' +
      rankList("拉涨方向 TOP", r.ups, "up") +
      rankList("拉跌方向 TOP", r.downs, "down") +
      '</div>';

    // 结构变化：新增 / 停投，通常比微调更能解释波动
    var structRows = [];
    r.newDirs.slice(0, 4).forEach(function (d) {
      structRows.push('<div class="source-row"><span class="source-label">新增投放</span><span>' +
        window.Utils.escapeHtml(d.name) + ' · 当日 ' + window.Utils.money(d.cur) +
        '（前一日无消耗）</span></div>');
    });
    r.goneDirs.slice(0, 4).forEach(function (d) {
      structRows.push('<div class="source-row"><span class="source-label">停止投放</span><span>' +
        window.Utils.escapeHtml(d.name) + ' · 前一日 ' + window.Utils.money(d.prev) +
        '（当日无消耗）</span></div>');
    });
    if (r.dirCount.cur !== r.dirCount.prev) {
      structRows.push('<div class="source-row"><span class="source-label">方向数量</span><span>' +
        r.dirCount.prev + ' 个 → ' + r.dirCount.cur + ' 个（' +
        (r.dirCount.cur > r.dirCount.prev ? "增加 " : "减少 ") +
        Math.abs(r.dirCount.cur - r.dirCount.prev) + ' 个）</span></div>');
    }
    var struct = structRows.length
      ? '<div class="source-body dr-struct">' + structRows.join('') + '</div>'
      : '';

    return '<div class="card">' + head +
      '<div class="card-body">' + verdict + cols + '</div>' + struct + '</div>';
  }

  /**
   * 拆分口径统一由「取数规则引擎」提供，规则修改后实时重算。
   * 方向取自素材名称里的原始片段，再按当前规则归一化；金币判定同样走规则。
   */
  function isGoldDirection(name) {
    if (window.RuleEngine && typeof window.RuleEngine.isGoldDirection === "function") {
      return window.RuleEngine.isGoldDirection(name);
    }
    var s = String(name == null ? "" : name);
    return s.indexOf("非金币") === -1 && s.indexOf("金币") !== -1;
  }

  /** 按素材方向聚合消耗：方向名按当前取数规则归一化 */
  function directionStats(rows) {
    if (window.RuleEngine && typeof window.RuleEngine.directionStats === "function") {
      return window.RuleEngine.directionStats(rows);
    }
    var map = {};
    (rows || []).forEach(function (r) {
      var raw = r["素材方向"] || "未分类";
      var d = window.Utils.cleanDirection(raw);
      if (!map[d]) map[d] = { amount: 0, count: 0 };
      map[d].amount += Number(r["消耗"]) || 0;
      map[d].count++;
    });
    return Object.keys(map).map(function (d) {
      return { name: d, amount: map[d].amount, count: map[d].count, gold: isGoldDirection(d) };
    }).sort(function (a, b) { return b.amount - a.amount; });
  }

  /** 把方向聚合拆成「金币 / 非金币」两组 */
  function goldSplit(stats) {
    if (window.RuleEngine && typeof window.RuleEngine.goldSplit === "function") {
      return window.RuleEngine.goldSplit(stats);
    }
    var gold = { amount: 0, count: 0, dirs: 0 };
    var nongold = { amount: 0, count: 0, dirs: 0 };
    (stats || []).forEach(function (it) {
      var t = it.gold ? gold : nongold;
      t.amount += it.amount;
      t.count += it.count;
      t.dirs++;
    });
    return { gold: gold, nongold: nongold };
  }

  /** 金币 / 非金币拆分区块：两段式占比条 + 两行明细 */
  function renderGoldSplit(split, total) {
    var pct = function (v) { return window.Utils.pct(total ? v / total : 0); };
    var width = function (v) { return total ? (v / total * 100).toFixed(2) : 0; };
    var rows = [
      { label: "金币消耗", data: split.gold, color: "#d97706" },
      { label: "非金币消耗", data: split.nongold, color: "#0d9488" }
    ];
    var bar = rows.map(function (r) {
      return '<div class="gold-split-seg" style="width:' + width(r.data.amount) + '%;background:' + r.color + '"></div>';
    }).join("");
    var lines = rows.map(function (r) {
      return '<div class="gold-split-row">' +
        '<span class="gold-split-name"><i style="background:' + r.color + '"></i>' + r.label + '</span>' +
        '<span class="gold-split-amount">' + window.Utils.money(r.data.amount) + '</span>' +
        '<span class="gold-split-pct">' + pct(r.data.amount) + ' · ' + r.data.count + ' 条 / ' + r.data.dirs + ' 个方向</span>' +
        '</div>';
    }).join("");
    return '<div class="gold-split">' +
      '<div class="gold-split-head">金币 / 非金币拆分 <span>素材方向含「金币」计入金币，其余计入非金币</span></div>' +
      '<div class="gold-split-bar">' + bar + '</div>' +
      '<div class="gold-split-rows">' + lines + '</div>' +
      '</div>';
  }

  /** 渲染分方向数据：金币拆分 + 方向消耗条 + 明细表 */
  function renderDirections() {
    var body = document.getElementById("directionBody");
    var title = document.getElementById("dirTitle");
    var subtitle = document.getElementById("dirSubtitle");
    if (!body) return;

    var record = currentDate && window.Store ? window.Store.getData(currentDate) : null;
    var rows = record && record.rows ? record.rows : [];
    // 优先用全量底表按方向聚合（合计=当日总消耗），无聚合时回退 TOP20 口径
    var agg = window.DirectionAgg && window.DirectionAgg.has(currentDate)
      ? window.DirectionAgg.get(currentDate) : null;
    var fullScope = !!agg;
    var stats = fullScope && window.RuleEngine && window.RuleEngine.statsFromAgg
      ? window.RuleEngine.statsFromAgg(agg) : directionStats(rows);
    var total = stats.reduce(function (a, x) { return a + x.amount; }, 0);
    var split = goldSplit(stats);
    if (title) title.textContent = "分方向数据 · " + (currentDate || "—");
    if (subtitle) subtitle.textContent = (fullScope
      ? "按当日底表全部素材方向拆分消耗 · 共 " + stats.length + " 个方向 · 合计 " + window.Utils.compact(total)
      : "按当日 TOP20 名单的素材方向拆分消耗 · 共 " + stats.length + " 个方向 · 合计 " + window.Utils.compact(total));

    if (!stats.length) {
      body.innerHTML = '<div class="empty-state"><strong>暂无方向数据</strong>该日期暂无名单数据，请先在「每日 TOP20 追踪」导入数据</div>';
      return;
    }

    var max = stats[0].amount || 1;
    var bars = stats.slice(0, 8).map(function (it, i) {
      return '<div class="chart-row">' +
        '<div class="chart-label" title="' + window.Utils.escapeHtml(it.name) + '">' + window.Utils.escapeHtml(it.name) + '</div>' +
        '<div class="chart-track"><div class="chart-fill" style="width:' + (it.amount / max * 100).toFixed(1) + '%;background:' + PALETTE[i % PALETTE.length] + '"></div></div>' +
        '<div class="chart-meta">' + wan(it.amount) + ' · ' + window.Utils.pct(total ? it.amount / total : 0) + '</div>' +
        '</div>';
    }).join('');

    var tableRows = stats.map(function (it, i) {
      return '<tr>' +
        '<td class="rank-cell"><span class="rank' + (i < 3 ? ' rank-' + (i + 1) : '') + '">' + (i + 1) + '</span></td>' +
        '<td><span class="tag">' + window.Utils.escapeHtml(it.name) + '</span></td>' +
        '<td><span class="tag ' + (it.gold ? 'tag-good' : 'tag-alt') + '">' + (it.gold ? '金币' : '非金币') + '</span></td>' +
        '<td class="spend-cell"><span class="spend-value">' + window.Utils.money(it.amount) + '</span>' +
          '<div class="spend-bar-track"><div class="spend-bar-fill" style="width:' + (it.amount / max * 100).toFixed(1) + '%"></div></div></td>' +
        '<td>' + window.Utils.pct(total ? it.amount / total : 0) + '</td>' +
        '<td>' + it.count + '</td>' +
        '</tr>';
    }).join('');

    /* ---------------- 两张饼图 ----------------
     * 饼 1：金币 / 非金币 两类消耗结构（回答「钱花在哪类玩法上」）
     * 饼 2：素材方向占比（回答「钱花在哪几个方向上」）
     * 方向太多时饼图会碎成细线，故合并为「其他 N 个方向」，
     * 但下方明细表保留全部方向，两者合计口径一致。
     */
    var goldPie = window.Pie ? window.Pie.render({
      items: [
        { name: "金币", value: split.gold.amount, display: window.Utils.money(split.gold.amount),
          extra: split.gold.count + " 条素材 · " + split.gold.dirs + " 个方向" },
        { name: "非金币", value: split.nongold.amount, display: window.Utils.money(split.nongold.amount),
          extra: split.nongold.count + " 条素材 · " + split.nongold.dirs + " 个方向" }
      ],
      total: total,
      centerTitle: "总消耗",
      centerValue: window.Utils.compact(total),
      size: 240,
      thickness: 62,
      ariaLabel: "金币与非金币消耗占比饼图"
    }) : "";

    // 方向饼：保留前 8 个方向，其余归并为「其他」
    var PIE_TOP = 8;
    var dirItems = stats.slice(0, PIE_TOP).map(function (it) {
      return { name: it.name, value: it.amount, display: window.Utils.money(it.amount),
        extra: it.count + " 条素材" };
    });
    if (stats.length > PIE_TOP) {
      var restAmt = stats.slice(PIE_TOP).reduce(function (a, x) { return a + x.amount; }, 0);
      var restCnt = stats.slice(PIE_TOP).reduce(function (a, x) { return a + x.count; }, 0);
      dirItems.push({
        name: "其他 " + (stats.length - PIE_TOP) + " 个方向",
        value: restAmt,
        display: window.Utils.money(restAmt),
        extra: restCnt + " 条素材 · 明细见下表",
        color: "#94a3b8"
      });
    }
    var dirPie = window.Pie ? window.Pie.render({
      items: dirItems,
      total: total,
      centerTitle: "方向合计",
      centerValue: window.Utils.compact(total),
      size: 240,
      thickness: 52,
      ariaLabel: "素材方向消耗占比饼图"
    }) : "";

    var pieBlock = (goldPie || dirPie)
      ? '<div class="card-body pie-grid">' +
          '<div class="pie-cell">' +
            '<h3 class="pie-cell-title">金币 / 非金币消耗</h3>' +
            '<p class="pie-cell-sub">两类合计等于当日总消耗</p>' +
            goldPie +
          '</div>' +
          '<div class="pie-cell">' +
            '<h3 class="pie-cell-title">素材方向占比</h3>' +
            '<p class="pie-cell-sub">' + (stats.length > PIE_TOP
              ? '前 ' + PIE_TOP + ' 个方向分列，其余 ' + (stats.length - PIE_TOP) + ' 个合并为「其他」'
              : '共 ' + stats.length + ' 个方向') + '</p>' +
            dirPie +
          '</div>' +
        '</div>'
      : "";

    body.innerHTML =
      pieBlock +
      '<div class="table-wrap"><table class="data-table">' +
        '<thead><tr><th class="rank-cell">排名</th><th>素材方向</th><th>类型</th><th class="spend-cell">消耗</th><th>占比</th><th>素材数</th></tr></thead>' +
        '<tbody>' + tableRows + '</tbody>' +
      '</table></div>' +
      '<div class="source-body" style="border-top:1px solid var(--border)">' +
        '<div class="source-row"><span class="source-label">金币消耗</span><span>' + window.Utils.money(split.gold.amount) + ' · ' + window.Utils.pct(total ? split.gold.amount / total : 0) + ' · ' + split.gold.count + ' 条素材</span></div>' +
        '<div class="source-row"><span class="source-label">非金币消耗</span><span>' + window.Utils.money(split.nongold.amount) + ' · ' + window.Utils.pct(total ? split.nongold.amount / total : 0) + ' · ' + split.nongold.count + ' 条素材</span></div>' +
        '<div class="source-row"><span class="source-label">' + (fullScope ? '全日合计' : 'TOP20 合计') + '</span><span>' + window.Utils.money(total) + ' · ' + (fullScope ? (agg.count || 0) : rows.length) + ' 条素材' + (fullScope ? '（底表全量，非仅 TOP20）' : '') + '</span></div>' +
      '</div>';
  }

  /**
   * 按素材名称中的人员代号归属小组：
   * 以素材名称中第一个命中的「组长/后期」代号确定小组，编导代号不参与归属（不计入组总）；
   * 未命中任何组长/后期代号（含仅编导、完全无代号）的素材归入「其他」，与各小组并列。
   */
  function activeGroups() {
    return (window.RuleEngine && window.RuleEngine.groupDef()) || window.GROUP_DEF || GROUPS;
  }

  function groupStats(rows) {
    var defs = activeGroups();
    var codeMap = {};
    defs.forEach(function (g, gi) {
      function add(p, role) { codeMap[String(p.code).toLowerCase()] = { gi: gi, role: role }; }
      add(g.leader, "leader");
      g.editors.forEach(function (p) { add(p, "editor"); });
      g.directors.forEach(function (p) { add(p, "director"); });
    });
    var stats = defs.map(function (g, gi) {
      return { name: g.name, gi: gi, amount: 0, count: 0 };
    });
    var other = { name: "其他", gi: -1, amount: 0, count: 0 };

    (rows || []).forEach(function (r) {
      var tokens = String(r["素材名称"] || "").split("-").map(function (t) {
        return t.trim().toLowerCase();
      });
      var owner = null;
      for (var i = 0; i < tokens.length; i++) {
        var hit = codeMap[tokens[i]];
        if (hit && (hit.role === "leader" || hit.role === "editor")) { owner = hit.gi; break; }
      }
      var target = owner == null ? other : stats[owner];
      target.amount += Number(r["消耗"]) || 0;
      target.count++;
    });
    return stats.concat([other]).sort(function (a, b) { return b.amount - a.amount; });
  }

  /**
   * 成员级消耗：一条素材按「首个后期/组长代号」计入制作成员（与各组组总口径一致），
   * 同时按「首个编导代号」另行计入编导成员（编导不计入组总，故成员行不可直接相加）。
   */
  function memberStats(rows) {
    var groups = activeGroups().map(function (g, gi) {
      var members = [{ name: g.leader.name, code: g.leader.code, role: "组长", counted: true, amount: 0, count: 0 }];
      g.editors.forEach(function (p) {
        members.push({ name: p.name, code: p.code, role: "后期", counted: true, amount: 0, count: 0 });
      });
      g.directors.forEach(function (p) {
        members.push({ name: p.name, code: p.code, role: "编导", counted: false, amount: 0, count: 0 });
      });
      return { name: g.name, gi: gi, members: members };
    });
    var codeMap = {};
    groups.forEach(function (g) {
      g.members.forEach(function (m, mi) {
        codeMap[String(m.code).toLowerCase()] = { gi: g.gi, mi: mi, role: m.role, counted: m.counted };
      });
    });
    var unassigned = { amount: 0, count: 0 };

    (rows || []).forEach(function (r) {
      var amount = Number(r["消耗"]) || 0;
      var tokens = String(r["素材名称"] || "").split("-").map(function (t) { return t.trim().toLowerCase(); });
      var producer = null, director = null;
      tokens.forEach(function (t) {
        var hit = codeMap[t];
        if (!hit) return;
        if (hit.counted && !producer) producer = hit;
        if (hit.role === "编导" && !director) director = hit;
      });
      if (producer) {
        var m = groups[producer.gi].members[producer.mi];
        m.amount += amount; m.count++;
      } else {
        unassigned.amount += amount; unassigned.count++;
      }
      if (director) {
        var d = groups[director.gi].members[director.mi];
        d.amount += amount; d.count++;
      }
    });
    return { groups: groups, unassigned: unassigned };
  }

  /** 把全量聚合(groupAgg)转换为与 groupStats 相同的结构 */
  function groupStatsFromAgg(agg) {
    var defs = window.GROUP_DEF || [];
    var stats = defs.map(function (g, gi) {
      var amount = 0, count = 0;
      var members = [g.leader].concat(g.editors).concat(g.directors);
      members.forEach(function (p) {
        var c = String(p.code).toLowerCase();
        var v = agg.byCode && agg.byCode[c];
        if (v) { amount += v.amount; count += v.count; }
      });
      return { name: g.name, gi: gi, amount: amount, count: count };
    });
    stats.push({ name: "其他", gi: -1, amount: agg.other ? agg.other.amount : 0, count: agg.other ? agg.other.count : 0 });
    return stats.sort(function (a, b) { return b.amount - a.amount; });
  }

  /** 把全量聚合(groupAgg)转换为与 memberStats 相同的结构 */
  function memberStatsFromAgg(agg) {
    var defs = window.GROUP_DEF || [];
    var groups = defs.map(function (g, gi) {
      var members = [{ name: g.leader.name, code: g.leader.code, role: "组长", counted: true, amount: 0, count: 0 }];
      g.editors.forEach(function (p) {
        members.push({ name: p.name, code: p.code, role: "后期", counted: true, amount: 0, count: 0 });
      });
      g.directors.forEach(function (p) {
        members.push({ name: p.name, code: p.code, role: "编导", counted: false, amount: 0, count: 0 });
      });
      members.forEach(function (m) {
        var c = String(m.code).toLowerCase();
        var v = m.counted && agg.byCode ? agg.byCode[c] : (!m.counted && agg.director ? agg.director[c] : null);
        if (v) { m.amount = v.amount; m.count = v.count; }
      });
      return { name: g.name, gi: gi, members: members };
    });
    return { groups: groups, unassigned: agg.other || { amount: 0, count: 0 } };
  }

  /* ------------------------------------------------------------------
   * 分组数据 · 矩阵表
   *
   * 需求形态：姓名在列、日期在行，一眼看出「谁在哪天做了多少」。
   * 与按组纵向罗列的旧表相比，矩阵表更适合横向比较同一个人跨天趋势。
   *
   * 列顺序：日期 | 一组(组长→后期) | 一组小计 | 二组… | 三组… | 其他 | 当日合计
   * 采用两级表头：小组跨列，成员单列，小计列用浅底区分（不是人，是汇总）。
   * 编导不计入小组合计，但仍单独成列，供查看其素材消耗。
   * ------------------------------------------------------------------ */

  /** 收集矩阵表所需的列定义（小组 → 成员），优先走规则引擎 */
  function matrixColumns() {
    var defs = activeGroups();
    return defs.map(function (g) {
      var members = [{ name: g.leader.name, code: g.leader.code, role: "组长" }];
      g.editors.forEach(function (p) { members.push({ name: p.name, code: p.code, role: "后期" }); });
      g.directors.forEach(function (p) { members.push({ name: p.name, code: p.code, role: "编导" }); });
      return { group: g.name, members: members };
    });
  }

  /** 取某日某成员代号的全量消耗；编导走 director 字段 */
  function amountOfCode(agg, code, role) {
    if (!agg) return 0;
    var c = String(code).toLowerCase();
    if (role === "编导") {
      var d = agg.director && agg.director[c];
      return d ? Number(d.amount) || 0 : 0;
    }
    var v = agg.byCode && agg.byCode[c];
    return v ? Number(v.amount) || 0 : 0;
  }

  /** 小组合计 = 组长 + 后期（编导不计入），与既有口径保持一致 */
  function groupTotalOf(agg, members) {
    return members.reduce(function (sum, m) {
      return m.role === "编导" ? sum : sum + amountOfCode(agg, m.code, m.role);
    }, 0);
  }

  function renderGroups() {
    var body = document.getElementById("groupBody");
    var title = document.getElementById("grpTitle");
    var subtitle = document.getElementById("grpSubtitle");
    if (!body) return;

    var cols = matrixColumns();
    var dates = window.Store ? window.Store.getDates().slice() : [];
    // 日期升序：新数据在下，符合「往下走时间」的阅读习惯
    dates.sort();

    var rowsData = dates.map(function (d) {
      var rec = window.Store.getData(d);
      return { date: d, agg: rec && rec.groupAgg ? rec.groupAgg : null };
    }).filter(function (r) { return r.agg; });

    if (title) title.textContent = "分组数据 · 成员 × 日期";
    if (subtitle) {
      subtitle.textContent = "行为日期、列为成员，展示每人每日消耗与小组小计" +
        " · 小组小计 = 组长 + 后期（编导不计入）· 共 " + rowsData.length + " 天";
    }

    if (!rowsData.length) {
      body.innerHTML = '<div class="empty-state"><strong>暂无分组数据</strong>' +
        '该日期暂无全量底表聚合，请先在「每日 TOP20 追踪」导入底表</div>';
      matrixData = null;
      return;
    }

    /* ---------------- 两级表头 ---------------- */
    var head1 = '<tr>' +
      '<th class="mx-date" rowspan="2">日期</th>';
    cols.forEach(function (c) {
      head1 += '<th class="mx-group" colspan="' + (c.members.length + 1) + '">' + window.Utils.escapeHtml(c.group) + '</th>';
    });
    head1 += '<th class="mx-group" rowspan="2">其他</th>' +
      '<th class="mx-total" rowspan="2">当日合计</th></tr>';

    var head2 = '<tr>';
    cols.forEach(function (c) {
      c.members.forEach(function (m) {
        head2 += '<th class="mx-member' + (m.role === "编导" ? " mx-director" : "") + '" ' +
          'title="' + window.Utils.escapeHtml(m.name + "（" + m.role + "）") + '">' +
          window.Utils.escapeHtml(m.name) + '</th>';
      });
      head2 += '<th class="mx-subtotal">小计</th>';
    });
    head2 += '</tr>';

    /* ---------------- 数据行 ---------------- */
    matrixData = [];   // 供复制功能取数，避免复制时再去 DOM 里抠文本

    var bodyRows = rowsData.map(function (r) {
      var agg = r.agg;
      var line = ['<tr>'];
      line.push('<td class="mx-date">' + r.date + '</td>');

      var copyRow = [r.date];
      var daySum = 0;

      cols.forEach(function (c) {
        c.members.forEach(function (m) {
          var v = amountOfCode(agg, m.code, m.role);
          copyRow.push(v);
          line.push('<td class="mx-cell' + (v ? "" : " mx-zero") +
            (m.role === "编导" ? " mx-director" : "") + '">' +
            (v ? wan(v).replace("¥", "") : "—") + '</td>');
        });
        var gt = groupTotalOf(agg, c.members);
        daySum += gt;
        copyRow.push(gt);
        line.push('<td class="mx-subtotal">' + (gt ? wan(gt).replace("¥", "") : "—") + '</td>');
      });

      var otherAmt = agg.other ? Number(agg.other.amount) || 0 : 0;
      copyRow.push(otherAmt);
      daySum += otherAmt;
      line.push('<td class="mx-cell' + (otherAmt ? "" : " mx-zero") + '">' +
        (otherAmt ? wan(otherAmt).replace("¥", "") : "—") + '</td>');

      copyRow.push(daySum);
      line.push('<td class="mx-total">' + wan(daySum).replace("¥", "") + '</td>');
      line.push('</tr>');

      matrixData.push({ cells: copyRow });
      return line.join('');
    }).join('');

    /* ---------------- 合计行 ---------------- */
    var totalCells = ['合计'];
    var sumIdx = new Array(cols.reduce(function (n, c) { return n + c.members.length + 1; }, 0) + 2).fill(0);
    rowsData.forEach(function (r, ri) {
      for (var i = 1; i < matrixData[ri].cells.length; i++) {
        sumIdx[i - 1] = (sumIdx[i - 1] || 0) + (Number(matrixData[ri].cells[i]) || 0);
      }
    });
    var sumTds = sumIdx.map(function (v, i) {
      return '<td class="mx-footer-cell">' + (v ? wan(v).replace("¥", "") : "—") + '</td>';
    }).join('');
    var grand = sumIdx[sumIdx.length - 1] || 0;

    body.innerHTML =
      '<div class="table-wrap mx-wrap"><table class="data-table mx-table">' +
        '<thead>' + head1 + head2 + '</thead>' +
        '<tbody>' + bodyRows + '</tbody>' +
        '<tfoot><tr><td class="mx-date mx-footer-head">合计</td>' + sumTds + '</tr></tfoot>' +
      '</table></div>' +
      '<div class="source-body" style="border-top:1px solid var(--border)">' +
        '<div class="source-row"><span class="source-label">口径说明</span><span>' +
          '单元格为「万」单位消耗，取自每日底表全量素材（非仅 TOP20）；' +
          '「小计」= 该组组长 + 后期消耗之和，编导列单独展示、不计入小计与当日合计；' +
          '「其他」为未命中任何组长/后期代号的消耗</span></div>' +
        '<div class="source-row"><span class="source-label">数据范围</span><span>' +
          rowsData.length + ' 天 · 共 ' + wan(grand) + ' · 最后一天 ' +
          rowsData[rowsData.length - 1].date + '</span></div>' +
      '</div>';
  }

  function renderEmpty() {
    kpiEl.innerHTML =
      kpiCard({ label: "汽水音乐消耗（t-2）", color: "#2563eb", value: "—", sub: "请先在「每日 TOP20 追踪」导入数据" }) +
      kpiCard({ label: "较前一天", color: "#0d9488", value: "—", sub: "暂无可对比数据" }) +
      kpiCard({ label: "当月日耗", color: "#0891b2", value: "—", sub: "当月已刷新总消耗 ÷ 已刷新天数" });
    if (deltaSlot) deltaSlot.innerHTML = renderDeltaReason({ ok: false, why: "尚无已刷新数据，导入底表后可做涨跌归因" });
    lastUpdated.textContent = "—";
    ruleExample.textContent = "当天为 t，最新可查 t-2 日消耗。";
    dateSelect.value = "";
    dateSelect.removeAttribute("min");
    dateSelect.removeAttribute("max");
    renderDirections();
    renderGroups();
  }

  function render() {
    var dates = window.Store ? window.Store.getDates() : [];
    if (!dates.length) { renderEmpty(); return; }
    if (!userPickedDate) currentDate = dates[0]; // 默认展示最新已刷新日期（t-2）
    else if (!currentDate || dates.indexOf(currentDate) === -1) currentDate = dates[0];

    dateSelect.min = dates[dates.length - 1];
    dateSelect.max = dates[0];
    dateSelect.value = currentDate;

    var record = window.Store.getData(currentDate);
    var cur = dayTotalOf(currentDate);
    var prevInfo = previousDate(dates, currentDate);
    var prev = prevInfo ? dayTotalOf(prevInfo.date) : null;
    var isLatest = currentDate === dates[0];
    var monthly = monthlyAverage(currentDate);

    var spendBody =
      '<div class="kpi-value">' + (cur == null ? "—" : window.Utils.compact(cur)) + '</div>' +
      '<div class="kpi-sub">' + (cur == null ? "该日期暂无消耗数据" : window.Utils.money(cur)) +
        '<span class="ov-asof">' + (isLatest ? "最新已刷新" : "历史日期") + '</span></div>';

    var monthBody = monthly
      ? '<div class="kpi-value">' + window.Utils.compact(monthly.avg) + '</div>' +
        '<div class="kpi-sub">当月已刷新 ' + monthly.days + ' 天 · 合计 ' + window.Utils.compact(monthly.total) + '</div>'
      : '<div class="kpi-value">—</div><div class="kpi-sub">当月暂无已刷新数据</div>';

    kpiEl.innerHTML =
      kpiCard({ label: "汽水音乐消耗（t-2）", color: "#2563eb", body: spendBody }) +
      kpiCard({ label: "较前一天", color: "#0d9488", body: deltaHtml(cur, prev, prevInfo && prevInfo.date, prevInfo && prevInfo.exact) }) +
      kpiCard({ label: "当月日耗", color: "#0891b2", body: monthBody });

    // 涨跌原因：按方向维度归因，缺任一日全量底表时给出明确提示而不是静默留白
    if (deltaSlot) {
      deltaSlot.innerHTML = renderDeltaReason(
        prevInfo
          ? deltaReason(currentDate, prevInfo.date, prevInfo.exact)
          : { ok: false, why: "该日期没有更早的数据日可比对", curDate: currentDate }
      );
    }

    lastUpdated.textContent = "数据更新：" + (record.updatedAt || "—") + " · " + (record.source || "—");
    // 示例窗口共 180 个自然日（含起止两天）
    ruleExample.textContent = "以 " + currentDate + " 为例：统计 " + shiftDate(currentDate, -179) +
      " 至 " + currentDate + " 上传的素材在该日的消耗。";

    renderDirections();
    renderGroups();
  }

  dateSelect.addEventListener("change", function () {
    var selected = this.value;
    if (!selected) { this.value = currentDate || ""; return; }
    if (window.Store && window.Store.getDates().indexOf(selected) === -1) {
      showToast("该日期暂无数据，请选择已有数据的日期", true);
      this.value = currentDate || "";
      return;
    }
    userPickedDate = true;
    currentDate = selected;
    render();
  });

  /* 页面内导航：每日概览 / 分方向数据 */
  Array.prototype.forEach.call(document.querySelectorAll(".ov-tabs .tab[data-ov-tab]"), function (tab) {
    tab.addEventListener("click", function () {
      activeTab = this.getAttribute("data-ov-tab");
      Array.prototype.forEach.call(document.querySelectorAll(".ov-tabs .tab[data-ov-tab]"), function (t) {
        var on = t === tab;
        t.classList.toggle("tab-active", on);
        t.setAttribute("aria-selected", on ? "true" : "false");
      });
      Array.prototype.forEach.call(document.querySelectorAll(".tab-content[data-ov-panel]"), function (p) {
        p.hidden = p.getAttribute("data-ov-panel") !== activeTab;
      });
    });
  });

  /* 分组矩阵表：复制为 TSV（带表头），可直接粘贴进 Excel / 腾讯文档 */
  (function bindMatrixCopy() {
    var btn = document.getElementById("grpMatrixCopyBtn");
    if (!btn) return;
    btn.addEventListener("click", function () {
      if (!matrixData || !matrixData.length) {
        showToast("暂无可复制的表格数据", true);
        return;
      }
      // 表头与表格一致：日期 + 各组(成员…+小计) + 其他 + 当日合计
      var cols = matrixColumns();
      var head = ["日期"];
      cols.forEach(function (c) {
        c.members.forEach(function (m) { head.push(m.name + "(" + m.role + ")"); });
        head.push(c.group + "小计");
      });
      head.push("其他", "当日合计");

      var lines = [head.join("\t")];
      matrixData.forEach(function (row) {
        // 数值保留两位小数，Excel 里可直接参与计算
        lines.push(row.cells.map(function (v, i) {
          if (i === 0) return v;
          var n = Number(v) || 0;
          return n ? n.toFixed(2) : "";
        }).join("\t"));
      });
      var text = lines.join("\r\n");

      var done = function () {
        btn.classList.add("is-done");
        var old = btn.innerHTML;
        btn.innerHTML = "已复制 " + matrixData.length + " 天";
        setTimeout(function () {
          btn.classList.remove("is-done");
          btn.innerHTML = old;
        }, 2000);
        showToast("已复制 " + matrixData.length + " 天分组数据，可直接粘贴到表格");
      };
      var fail = function () { showToast("复制失败，请手动选择表格复制", true); };

      if (window.TableCopy && window.TableCopy.copyText) {
        window.TableCopy.copyText(text).then(function (ok) { ok ? done() : fail(); });
      } else if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text).then(done, fail);
      } else {
        fail();
      }
    });
  })();

  function onCloudChange(status) {
    var kind = status.kind || "cloud";
    if (syncBadge) {
      syncBadge.className = "sync-badge sync-" + (["local", "cloud", "syncing", "error", "snapshot", "live", "publishing"].indexOf(kind) >= 0 ? kind : "cloud");
      syncBadge.title = status.message || status.error || (kind === "live" ? "数据已加载最新版本" : "正在加载数据");
    }
    if (syncBadgeText) {
      syncBadgeText.textContent = { local: "仅本地", cloud: "实时共享", syncing: "同步中", error: "同步异常", snapshot: "静态快照", live: "实时数据", publishing: "同步上线中" }[kind] || "实时共享";
    }
    if (status.dataChanged) render();
  }

  render();
  // 规则加载完成后用统一口径重渲染（展示维度不变）
  if (window.RuleEngine) window.RuleEngine.onChange(render);
  // 全量底表方向聚合加载后重渲染分方向表（合计改为全日总消耗）
  if (window.DirectionAgg) {
    window.DirectionAgg.onChange(render);
    window.DirectionAgg.load().then(function () { render(); });
  }
  if (window.Cloud) {
    window.Cloud.bootstrap(onCloudChange).then(function (result) {
      render();
      if (result && result.error) {
        showToast("数据加载失败：" + result.error + "。当前显示本机数据。", true);
      }
    });
  }
})();
