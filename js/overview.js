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

  /** 强制以「万」为单位展示金额（KPI 卡片、涨跌归因等概览场景用） */
  function wan(n) { return "¥" + ((Number(n) || 0) / 10000).toFixed(2) + "万"; }

  /**
   * 分组表的金额格式：**按原表的元值显示，保留两位小数，不加千分位**。
   *
   * 分组数据是逐日明细，用户要拿它跟底表逐行核对、还要复制到 Excel 里算，
   * 换成「万」之后原值就丢了精度也丢了可比性（比如 143774.79 会变成 14.38万，
   * 差 5 块钱看不出来）。所以这里跟底表保持一致的口径。
   *
   * 不加千分位（用户明确要求）：表很宽、列很多，逗号会让每列再宽一截；
   * 而且整列右对齐 + tabular-nums，位数本来就能对齐着读。
   */
  function yuanCell(v) {
    var n = Number(v);
    if (!n) return "—";
    return n.toFixed(2);
  }

  /** 带 ¥ 的元值，用于「共 ¥X」这类描述性文案 */
  function yuanLabel(v) {
    return "¥" + yuanCell(v);
  }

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

  /* ==================== 日期粒度：日 / 周 / 月 ====================
   *
   * 三个面板（每日/每周/每月）共用同一份底表，因此这里统一成「先确定周期内的
   * 数据日期集合，再把该集合逐日聚合成一个虚拟日」。渲染层完全不区分粒度，
   * 只认 aggregatePeriod() 返回的虚拟记录，避免维护三套渲染代码。
   *
   * 粒度语义：
   *   day   → 单个日期，聚合退化成该日原值
   *   week  → 自然周（周一至周日），与既有「每周数据汇总」口径一致
   *   month → 自然月（1 日至月末），与「每月数据汇总」口径一致
   */
  var GRAIN = "day";                 // 当前粒度：day | week | month
  var GRAIN_LABEL = { day: "日", week: "周", month: "月" };

  /* ---------------- 分组数据 ----------------
  // 上一次分组表渲染出来的形态（single 单日明细 / range 区间逐日 / month 月度逐日）。
  // 「复制表格」表头要跟着形态变，但不能去读顶部的 GRAIN，
  // 所以由 renderGroups() 在渲染时把结论写在这里。
  var grpView = "single";
  // 表头里的「总计 / 日均」两行（多天时才有），复制到表格时要带上，
  // 保持「每天一行 + 总计 + 日均」与页面一致
  var grpSummary = null;

  /** 周期起点 key：周=所在周一，月=1 日，日=自身 */
  function periodStartKey(dateStr, grain) {
    var g = grain || GRAIN;
    var s = String(dateStr || "");
    if (g === "day") return s;
    if (g === "month") return s.slice(0, 7) + "-01";
    // week：回退到周一
    var d = parseYmd(s);
    if (!d) return "";
    var dow = (d.getDay() + 6) % 7;   // 周一=0
    return shiftDate(s, -dow);
  }

  function parseYmd(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ""));
    return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
  }

  /**
   * 解析「按日」粒度下的取值：单日 "2026-12-03" 或区间 "2026-12-01~2026-12-02"。
   * 日历面板的区间功能写回的就是这个格式。
   */
  function parseRangeValue(v) {
    var s = String(v || "").trim();
    if (!s) return null;
    var parts = s.split("~");
    var a = /^\d{4}-\d{2}-\d{2}$/.test(parts[0]) ? parts[0] : "";
    if (!a) return null;
    var b = (parts.length > 1 && /^\d{4}-\d{2}-\d{2}$/.test(parts[1])) ? parts[1] : a;
    if (a > b) { var t = a; a = b; b = t; }
    return { start: a, end: b, isRange: a !== b };
  }

  /** 当前锚点是否为区间形态 */
  function isRangeAnchor(v) {
    return String(v || "").indexOf("~") !== -1;
  }

  /** 周期起止日期（含端点） */
  function periodRange(dateStr, grain) {
    var g = grain || GRAIN;
    // 按日 + 区间：直接用区间端点，不做自然周/月归位
    if (g === "day") {
      var rg = parseRangeValue(dateStr);
      if (!rg) return null;
      return { key: rg.start, start: rg.start, end: rg.end, isRange: rg.isRange };
    }
    var key = periodStartKey(dateStr, g);
    if (!key) return null;
    if (g === "week") return { key: key, start: key, end: shiftDate(key, 6) };
    var d = parseYmd(key);
    var endD = new Date(d.getFullYear(), d.getMonth() + 1, 0); // 当月最后一天
    var p = function (n) { return String(n).padStart(2, "0"); };
    return {
      key: key,
      start: key,
      end: endD.getFullYear() + "-" + p(endD.getMonth() + 1) + "-" + p(endD.getDate())
    };
  }

  /** 周期内落在底表上的数据日期（按升序） */
  function datesInPeriod(dateStr, grain) {
    var r = periodRange(dateStr, grain);
    if (!r) return [];
    var all = window.Store ? window.Store.getDates() : [];
    return all.filter(function (d) { return d >= r.start && d <= r.end; }).slice().sort();
  }

  /** 把多个日期的数值型聚合对象相加：{k:{amount,count}} → 合并 */
  function mergeAmountMap(target, src) {
    if (!src) return target;
    Object.keys(src).forEach(function (k) {
      var v = src[k];
      if (!v || typeof v !== "object") return;
      if (!target[k]) target[k] = { amount: 0, count: 0 };
      target[k].amount += Number(v.amount) || 0;
      target[k].count += Number(v.count) || 0;
    });
    return target;
  }

  /**
   * 把一个日期集合聚合成「虚拟单日」记录，结构与 Store.getData(date) 对齐：
   *   { dayTotal, dayRecords, top20Total, rows, groupAgg:{total,byCode,other}, updatedAt, source }
   * rows 为各日 TOP20 明细拼接（周期视图下明细表按素材聚合去重，见 renderDirections）。
   * 无任何数据日期时返回 null。
   */
  function aggregatePeriod(dateStr, grain) {
    var days = datesInPeriod(dateStr, grain);
    if (!days.length) return null;
    // 只有「单日」才走原值直返；区间（按日 + 两端日期）同样需要聚合。
    // 直返时也要换成分组表口径的 groupAgg：Store 里那份是按导入时的规则算的，
    // 之后增删过小组人员就会把已删除的人漏在 byCode 里、总量对不上底表。
    if ((grain || GRAIN) === "day" && days.length === 1) {
      var one = window.Store.getData(days[0]);
      if (!one) return null;
      var oneCopy = {};
      for (var k in one) { if (Object.prototype.hasOwnProperty.call(one, k)) oneCopy[k] = one[k]; }
      oneCopy.groupAgg = reclassifyGroupAgg(one.groupAgg);
      return { record: oneCopy, days: days };
    }

    var total = 0, records = 0, top20 = 0;
    var rows = [];
    var byCode = {}, other = { amount: 0, count: 0 };
    var lastUpdated = "", sources = [];

    days.forEach(function (d) {
      var rec = window.Store.getData(d);
      if (!rec) return;
      var dt = Number(rec.dayTotal);
      if (!isNaN(dt)) total += dt;
      var dr = Number(rec.dayRecords);
      if (!isNaN(dr)) records += dr;
      var t20 = Number(rec.top20Total);
      if (!isNaN(t20)) top20 += t20;

      (rec.rows || []).forEach(function (r) { rows.push(r); });

      // 同样要按当前规则重新归类，否则多天合并时也会漏掉已删除成员的消耗
      var ga = reclassifyGroupAgg(rec.groupAgg);
      if (ga) {
        if (ga.byCode) mergeAmountMap(byCode, ga.byCode);
        if (ga.other) {
          other.amount += Number(ga.other.amount) || 0;
          other.count += Number(ga.other.count) || 0;
        }
      }
      if (rec.updatedAt && rec.updatedAt > lastUpdated) lastUpdated = rec.updatedAt;
      if (rec.source && sources.indexOf(rec.source) === -1) sources.push(rec.source);
    });

    return {
      days: days,
      record: {
        dayTotal: total,
        dayRecords: records,
        top20Total: top20,
        rows: rows,
        groupAgg: { total: total, byCode: byCode, other: other, records: rows.length },
        updatedAt: lastUpdated || "—",
        source: sources.length ? sources.join(" / ") : "—"
      }
    };
  }

  /** 从（可能是聚合出来的）记录取 dayTotal */
  function dayTotalOfRaw(record) {
    if (!record || record.dayTotal == null) return null;
    var v = Number(record.dayTotal);
    return isNaN(v) ? null : v;
  }

  /** 上一周期的聚合：日回退1天、周回退7天、月回退1个月；无数据返回 null */
  function aggregatePrevPeriod(dateStr, grain) {
    var g = grain || GRAIN;
    var prevAnchor;
    // 按日 + 区间：整体前移相同天数，保持区间长度一致
    if (g === "day" && isRangeAnchor(dateStr)) {
      var rg = parseRangeValue(dateStr);
      if (!rg) return null;
      var span = Math.round((parseYmd(rg.end) - parseYmd(rg.start)) / 86400000) + 1;
      prevAnchor = shiftDate(rg.start, -span) + "~" + shiftDate(rg.end, -span);
      var pa = aggregatePeriod(prevAnchor, g);
      if (!pa) return null;
      pa.label = prevAnchor.replace("~", "~");
      return pa;
    }
    var key = periodStartKey(dateStr, g);
    if (!key) return null;
    if (g === "day") prevAnchor = shiftDate(key, -1);
    else if (g === "week") prevAnchor = shiftDate(key, -7);
    else {
      var d = parseYmd(key);
      if (!d) return null;
      d.setMonth(d.getMonth() - 1);
      var p = function (n) { return String(n).padStart(2, "0"); };
      prevAnchor = d.getFullYear() + "-" + p(d.getMonth() + 1) + "-01";
    }
    var agg = aggregatePeriod(prevAnchor, g);
    if (!agg) return null;
    var r = periodRange(prevAnchor, g);
    agg.label = (g === "day") ? prevAnchor : (r.start + "~" + r.end);
    return agg;
  }

  /** 周期级涨跌归因：把两个周期的 directionAgg 各自合并后比对 */
  function deltaReasonPeriod(curAgg, prevAgg) {
    var curDirs = sumDirectionAgg(curAgg.days);
    var prevDirs = sumDirectionAgg(prevAgg.days);
    if (!curDirs || !prevDirs) {
      return { ok: false, why: "缺少完整底表方向聚合，无法归因（请在「每日 TOP20」重新导入该周期底表）", curDate: curAgg.days[0] };
    }
    var curTotal = dayTotalOfRaw(curAgg.record);
    var prevTotal = dayTotalOfRaw(prevAgg.record);
    return deltaReasonFromStats(curDirs, prevDirs, curTotal, prevTotal, prevAgg.label);
  }

  /** 合并一组日期的方向聚合；任一日缺失则返回 null（不退化以免误导） */
  function sumDirectionAgg(days) {
    if (!window.DirectionAgg) return null;
    var out = {};
    for (var i = 0; i < days.length; i++) {
      var one = window.DirectionAgg.get(days[i]);
      if (!one || !one.dirs) return null;
      Object.keys(one.dirs).forEach(function (k) {
        if (!out[k]) out[k] = { amount: 0, count: 0 };
        out[k].amount += Number(one.dirs[k].amount) || 0;
        out[k].count += Number(one.dirs[k].count) || 0;
      });
    }
    return Object.keys(out).length ? out : null;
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
    // 周期视图下文案随粒度切换（前一日 / 上一周 / 上一月 / 上一区间）
    var _r = periodRange(currentDate, GRAIN);
    var _rangeView = GRAIN === "day" && !!(_r && _r.isRange);
    var prevLabel = _rangeView
      ? "上一区间"
      : ((GRAIN === "day")
        ? (exact ? "前一日" : "上一数据日")
        : ("上一" + GRAIN_LABEL[GRAIN]));
    if (cur == null || prev == null) {
      return '<div class="kpi-value">—</div>' +
        '<div class="kpi-sub">' + prevLabel + '消耗数据缺失，无法计算环比</div>';
    }
    var diff = cur - prev;
    var rate = prev !== 0 ? diff / prev : null;
    var cls = diff > 0 ? "ov-up" : (diff < 0 ? "ov-down" : "ov-flat");
    var sign = diff > 0 ? "+" : (diff < 0 ? "−" : "");
    var arrow = diff > 0 ? "↑" : (diff < 0 ? "↓" : "→");
    var rateText = rate == null ? "—" : (rate > 0 ? "+" : (rate < 0 ? "−" : "")) + (Math.abs(rate) * 100).toFixed(1) + "%";
    var label = prevLabel;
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
    return deltaReasonFromMaps(cur.map, cur.total, cur.count,
                               prev.map, prev.total, prev.count,
                               curDate, prevDate, exact);
  }

  /** 周期版：直接喂合并后的方向 map（amount 形式） */
  function deltaReasonFromStats(curDirs, prevDirs, curTotal, prevTotal, prevLabel) {
    var cm = {}, pm = {};
    Object.keys(curDirs).forEach(function (k) { cm[k] = Number(curDirs[k].amount) || 0; });
    Object.keys(prevDirs).forEach(function (k) { pm[k] = Number(prevDirs[k].amount) || 0; });
    // 周期视图：当前周期用日期范围描述，避免出现 "→ null"
    var range = periodRange(currentDate, GRAIN);
    var curLabel = (GRAIN === "day") ? currentDate : (range.start + " ~ " + range.end);
    return deltaReasonFromMaps(cm, curTotal, Object.keys(cm).length,
                               pm, prevTotal, Object.keys(pm).length,
                               curLabel, prevLabel, true);
  }

  /** 归因核心：两份方向金额 map → 结构化结论 */
  function deltaReasonFromMaps(curMap, curTotal, curCount,
                               prevMap, prevTotal, prevCount,
                               curDate, prevDate, exact) {
    var names = {};
    Object.keys(curMap).forEach(function (k) { names[k] = true; });
    Object.keys(prevMap).forEach(function (k) { names[k] = true; });

    var rows = Object.keys(names).map(function (n) {
      var c = curMap[n] || 0;
      var p = prevMap[n] || 0;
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

    var diff = curTotal - prevTotal;
    return {
      ok: true,
      curDate: curDate, prevDate: prevDate, exact: exact,
      cur: curTotal, prev: prevTotal,
      diff: diff,
      rate: prevTotal ? diff / prevTotal : null,
      dirCount: { cur: curCount, prev: prevCount },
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
      return "与" + ((GRAIN === "day") ? (r.exact ? "昨日" : "上一数据日")
        : ("上一" + GRAIN_LABEL[GRAIN])) + "基本持平，方向结构没有明显变化。";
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
    // 标题与对比标签随粒度切换
    var _rr = periodRange(currentDate, GRAIN);
    var _isRange = GRAIN === "day" && !!(_rr && _rr.isRange);
    var periodName = _isRange ? "上一区间"
      : ((GRAIN === "day") ? "昨日" : ("上一" + GRAIN_LABEL[GRAIN]));
    var head = '<div class="card-head"><div>' +
      '<h2>与' + periodName + '消耗涨跌原因</h2>' +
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
    var label = _isRange
      ? "上一区间"
      : (r.exact
        ? ((GRAIN === "day") ? "昨日" : ("上一" + GRAIN_LABEL[GRAIN]))
        : "上一数据" + ((GRAIN === "day") ? "日" : GRAIN_LABEL[GRAIN]));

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
    // 文案按粒度切换：单日「当日/前一日」，周期「本期/上期」
    var _sr = periodRange(currentDate, GRAIN);
    var _srRange = GRAIN === "day" && !!(_sr && _sr.isRange);
    var thisWord = (GRAIN === "day" && !_srRange) ? "当日" : (_srRange ? "本区间" : "本期");
    var prevWord = (GRAIN === "day" && !_srRange) ? "前一日" : (_srRange ? "上区间" : "上期");
    var structRows = [];
    r.newDirs.slice(0, 4).forEach(function (d) {
      structRows.push('<div class="source-row"><span class="source-label">新增投放</span><span>' +
        window.Utils.escapeHtml(d.name) + ' · ' + thisWord + ' ' + window.Utils.money(d.cur) +
        '（' + prevWord + '无消耗）</span></div>');
    });
    r.goneDirs.slice(0, 4).forEach(function (d) {
      structRows.push('<div class="source-row"><span class="source-label">停止投放</span><span>' +
        window.Utils.escapeHtml(d.name) + ' · ' + prevWord + ' ' + window.Utils.money(d.prev) +
        '（' + thisWord + '无消耗）</span></div>');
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

  /** 渲染分方向数据：金币拆分 + 方向消耗条 + 明细表
   *  agg 为 aggregatePeriod() 的返回；周期视图下方向聚合同样取该周期全部数据日之和 */
  function renderDirections(aggPeriod) {
    var body = document.getElementById("directionBody");
    var title = document.getElementById("dirTitle");
    var subtitle = document.getElementById("dirSubtitle");
    if (!body) return;

    var ap = aggPeriod || aggregatePeriod(currentDate, GRAIN);
    if (!ap) return;
    var record = ap.record;
    var rows = record.rows || [];

    // 周期视图：合并该周期内所有数据日的方向聚合；单日视图：直接用当日聚合
    var mergedDirs = sumDirectionAgg(ap.days);
    var fullScope = !!mergedDirs;
    var stats;
    if (fullScope) {
      var pseudoAgg = { dirs: mergedDirs, total: record.dayTotal, count: rows.length };
      stats = (window.RuleEngine && window.RuleEngine.statsFromAgg)
        ? window.RuleEngine.statsFromAgg(pseudoAgg) : directionStats(rows);
    } else {
      stats = directionStats(rows);
    }
    var total = stats.reduce(function (a, x) { return a + x.amount; }, 0);
    var split = goldSplit(stats);

    // 标题：周期视图显示日期范围；按日+区间显示区间
    var range = periodRange(currentDate, GRAIN);
    var rangeView = GRAIN === "day" && !!(range && range.isRange);
    var scopeText = (GRAIN === "day" && !rangeView)
      ? (currentDate || "—")
      : (range.start + " ~ " + range.end + "（" + ap.days.length + " 天）");
    if (title) title.textContent = "分方向数据 · " + scopeText;

    var scopeName = (GRAIN === "day")
      ? (rangeView ? "该区间" : "当日")
      : ("本" + GRAIN_LABEL[GRAIN]);
    if (subtitle) subtitle.textContent = (fullScope
      ? "按" + scopeName + "底表全部素材方向拆分消耗 · 共 " + stats.length + " 个方向 · 合计 " + window.Utils.compact(total)
      : "按" + scopeName + " TOP20 名单的素材方向拆分消耗 · 共 " + stats.length + " 个方向 · 合计 " + window.Utils.compact(total));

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
        '<div class="source-row"><span class="source-label">' + (fullScope ? '全日合计' : 'TOP20 合计') + '</span><span>' + window.Utils.money(total) + ' · ' + (fullScope ? (record.dayRecords || rows.length) : rows.length) + ' 条素材' + (fullScope ? '（底表全量，非仅 TOP20）' : '') + '</span></div>' +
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

  /**
   * 「其他」均摊口径：未命中任何组长/后期代号的消耗平均拆成三份，
   * 分别计入三个小组的小计。表格仍保留「其他」列显示原始金额供核对，
   * 因此当日合计必须用「三个小计之和」，不能再加上其他列（否则重复计算）。
   *
   * 除以小组数量而非固定 3：组结构由取数规则引擎驱动，可能增删组。
   */
  function otherShareCount() {
    var defs = activeGroups();
    return defs && defs.length ? defs.length : 3;
  }

  /** 某组小计 = 组长 + 后期 + 其他均摊 */
  function groupTotalWithShare(agg, members) {
    var base = groupTotalOf(agg, members);
    var other = agg && agg.other ? Number(agg.other.amount) || 0 : 0;
    if (!other) return base;
    return base + other / otherShareCount();
  }

  /**
   * 按**当前**规则重新归类一份 groupAgg，把「已不在规则里的人」的消耗移进 other。
   *
   * 为什么必须做这件事：
   * groupAgg 是**导入底表那一刻**按当时规则算好、随记录一起存下来的
   * （store.js 的 `groupAgg: window.buildGroupAgg(all)` 只在导入时跑一次）。
   * 之后在「取数规则修改器」里增删小组人员，已存的分组结果不会重算——
   * 于是被删掉的人（比如 zyb / pzt）仍然留在 byCode 里，而表格的列来自
   * **当前**规则（activeGroups()），那一列不再出现，这部分消耗就从表面上"消失"了。
   * 表现就是用户说的：单日总消耗和底表当日总消耗对不上。
   *
   * 归位口径与 buildGroupAgg 一致：认不出的进 other，再由各组按份均摊。
   * 这里只搬 byCode 里那些"当前规则已不认识"的代号，不需要原始素材，
   * 因为 byCode 本身就保存了每个代号（含已删除的人）的全部消耗。
   */
  function reclassifyGroupAgg(agg) {
    if (!agg || !agg.byCode) return agg;

    // 当前规则里所有有效的组长 / 后期 / 编导代号
    var defs = activeGroups() || [];
    var known = {};
    defs.forEach(function (g) {
      if (g.leader && g.leader.code) known[String(g.leader.code).toLowerCase()] = true;
      (g.editors || []).forEach(function (p) {
        if (p && p.code) known[String(p.code).toLowerCase()] = true;
      });
      (g.directors || []).forEach(function (p) {
        if (p && p.code) known[String(p.code).toLowerCase()] = true;
      });
    });

    var byCode = {}, other = {
      amount: agg.other ? Number(agg.other.amount) || 0 : 0,
      count: agg.other ? Number(agg.other.count) || 0 : 0
    };
    var moved = 0, movedCount = 0;

    Object.keys(agg.byCode).forEach(function (c) {
      var v = agg.byCode[c] || { amount: 0, count: 0 };
      var amount = Number(v.amount) || 0;
      var count = Number(v.count) || 0;
      if (known[String(c).toLowerCase()]) {
        byCode[c] = { amount: amount, count: count };
      } else {
        // 规则里已经没有这个人了：整笔转入 other，保持 total 不变
        other.amount += amount;
        other.count += count;
        moved += amount;
        movedCount += count;
      }
    });

    // 没有需要搬的，直接返回原对象，避免每次都造新对象
    if (!moved && !movedCount) return agg;

    return {
      byCode: byCode,
      director: agg.director || {},
      other: other,
      total: agg.total,
      records: agg.records,
      // 供界面提示用：这次有多少消耗是从「已删除成员」并入其他的
      reclassified: { amount: moved, count: movedCount }
    };
  }

  /** 取某日的 groupAgg，并按当前规则重新归类（规则增删人员后总量才对得上） */
  function groupAggOf(date) {
    var rec = window.Store && window.Store.getData(date);
    if (!rec || !rec.groupAgg) return null;
    return reclassifyGroupAgg(rec.groupAgg);
  }

  /** 简单的 HTML 转义：人名/代号来自云端规则，避免把标签当结构渲染 */
  function escHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /**
   * 把「拆分规则」卡片的三个小组行按**当前规则**渲染出来。
   *
   * 原先这块是写死在 HTML 里的静态文案（一组成员、二组成员……）。
   * 一旦在取数规则修改器里增删人员，页面上的名单还停在旧版本：
   * 既误导看表的人，也让人怀疑「表里少了个人」是不是算错了。
   * 名单的唯一真源是 RuleEngine.groupDef()，所以这里直接照着它输出。
   *
   * 编导单独标出来并注明「不计入组总」，与表格口径保持一致。
   */
  function renderGroupRules() {
    var host = document.getElementById("grpRuleRows");
    if (!host) return;

    var defs = activeGroups() || [];
    if (!defs.length) { host.innerHTML = ""; return; }

    // 「特殊条件」：素材名需同时命中全部关键词才归属。原先这段说明写在 HTML 里，
    // 规则一改就过期。这里从 RuleEngine 取，按目标代号归到对应小组名下。
    var specials = [];
    try {
      specials = (window.RuleEngine && window.RuleEngine.specialDef && window.RuleEngine.specialDef()) || [];
    } catch (e) { specials = []; }

    var html = defs.map(function (g) {
      function pill(p) {
        return '<span class="grp-rule-code">' + escHtml(p.name) + "(" + escHtml(p.code) + ")</span>";
      }
      var editors = (g.editors || []).map(pill).join("、");
      var directors = (g.directors || []).map(pill).join("、");
      // 人数随规则变，用「等 N 人」让一眼能看出规模；
      // 名单本身完整列出，不做省略，宁可换行也不藏信息。
      var parts = [
        "组长 " + pill(g.leader),
        "后期 " + (editors || "—") +
          ((g.editors || []).length ? "（" + g.editors.length + " 人）" : ""),
        "编导 " + (directors || "—") +
          ((g.directors || []).length ? "（" + g.directors.length + " 人，不计入组总）" : "")
      ];

      // 本组内被特殊条件指定的成员，单独列一句，免得看名单时对不上数。
      // 同一个人可能对应多条条件（如 zp+槑、zp+顙 都归龚鑫），按代号合并成一句，
      // 否则会出现「zp+槑 计入龚鑫、zp+顙 计入龚鑫」这种重复。
      var byCode = {};
      specials.forEach(function (sp) {
        var code = String(sp.code).toLowerCase();
        var owned = String(g.leader.code).toLowerCase() === code ||
          (g.editors || []).some(function (p) { return String(p.code).toLowerCase() === code; });
        if (!owned) return;
        if (!byCode[code]) byCode[code] = { name: sp.name, code: sp.code, toks: [] };
        byCode[code].toks.push(sp.tokens.join("+"));
      });
      var specialTxt = Object.keys(byCode).map(function (k) {
        var it = byCode[k];
        return escHtml(it.toks.join(" / ")) + " 计入 " + escHtml(it.name) + "(" + escHtml(it.code) + ")";
      });
      if (specialTxt.length) {
        parts.push("素材名同时含 " + specialTxt.join("；") + "（即便未出现其代号）");
      }

      return '<div class="source-row"><span class="source-label">' + escHtml(g.name) +
        "</span><span>" + parts.join("；") + "</span></div>";
    }).join("");

    host.innerHTML = html;
  }

  function renderGroups() {
    var body = document.getElementById("groupBody");
    var title = document.getElementById("grpTitle");
    var subtitle = document.getElementById("grpSubtitle");
    if (!body) return;

    // 分组表跟随页面顶部那唯一的日期控件：单日 → 当天一行；
    // 区间 / 按月 → 逐日明细 + 表头总计/日均。
    // GRAIN 已不提供 week，这里以 day 兜底，避免历史值残留。
    var anchor = currentDate;
    var grain = (GRAIN === "month") ? "month" : "day";

    var ap = aggregatePeriod(anchor, grain);
    if (!ap) {
      // 清掉上一轮的缓存，否则「复制表格」会把旧数据连同旧汇总一起复制出去
      matrixData = null;
      grpSummary = null;
      body.innerHTML = '<div class="empty-state"><strong>暂无分组数据</strong>' +
        "该" + (grain === "month" ? "月" : "日期") + "范围内没有已刷新的全量底表</div>";
      return;
    }

    var cols = matrixColumns();
    var range = periodRange(anchor, grain);
    // 三种形态都按「逐日明细」出表：
    //   single → 只有那一行
    //   range  → 区间内每一天各一行，末尾补一行汇总
    //   month  → 当月每一天各一行，末尾补一行汇总
    var isDay = grain === "day" && !(range && range.isRange);
    var isRangeView = grain === "day" && !!(range && range.isRange);
    // 供「复制表格」判断表头文案，别让复制逻辑去猜顶部控件的粒度
    grpView = isDay ? "single" : (isRangeView ? "range" : "month");

    // 逐日取数：区间与月都不再压成一行，用户要的是「每天多少 + 一共多少」。
    // groupAggOf() 会按**当前**规则重新归类——导入后增删过成员也不会漏算。
    var periodDays = datesInPeriod(anchor, grain);
    var rowsData = periodDays.map(function (d) {
      return { date: d, agg: groupAggOf(d) };
    }).filter(function (r) { return r.agg; });

    // 多天时表头才有「总计 / 日均」两行；单日那三行完全重复
    var showSummary = rowsData.length > 1;

    if (title) {
      title.textContent = "分组数据 · " + (isDay ? "单日明细"
        : (isRangeView ? "区间逐日明细" : "月度逐日明细"));
    }
    // 若规则改动过、有消耗被重新归入「其他」，明确告诉用户，
    // 否则看到某个人不见了、数字又对得上，容易以为是数据错了。
    var reMoved = 0;
    rowsData.forEach(function (r) {
      if (r.agg && r.agg.reclassified) reMoved += r.agg.reclassified.amount || 0;
    });

    if (subtitle) {
      var shareNote = "小组小计 = 组长 + 后期 + 其他均摊（编导不计入）";
      var movedNote = reMoved
        ? "，另有 " + yuanLabel(reMoved) + " 来自已从规则移除的成员，已并入「其他」均摊"
        : "";
      subtitle.textContent = isDay
        ? (rowsData.length
            ? ("该日各成员消耗与小组小计 · " + shareNote + movedNote)
            : ("该日暂无分组数据 · " + shareNote))
        : ((isRangeView ? "区间 " : "本月 ") + range.start + " ~ " + range.end +
           " · 逐日明细" + (showSummary ? "，表头名字下方为该列总计 / 日均" : "") +
           " · 共 " + rowsData.length + " 天 · " + shareNote + movedNote);
    }

    if (!rowsData.length) {
      body.innerHTML = '<div class="empty-state"><strong>暂无分组数据</strong>' +
        (isDay
          ? "该日期暂无全量底表聚合，请先在「每日 TOP20 追踪」导入底表"
          : ("该" + (isRangeView ? "区间" : "月") + "内没有已刷新的底表数据，请换个日期或先导入底表")) +
        "</div>";
      matrixData = null;
      grpSummary = null;
      return;
    }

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
            yuanCell(v) + '</td>');
        });
        // 小计含「其他」均摊份额
        var gt = groupTotalWithShare(agg, c.members);
        daySum += gt;
        copyRow.push(gt);
        line.push('<td class="mx-subtotal">' + yuanCell(gt) + '</td>');
      });

      // 其他列只作展示与核对，不再计入 daySum（其金额已按份进入各小计）
      var otherAmt = agg.other ? Number(agg.other.amount) || 0 : 0;
      copyRow.push(otherAmt);
      line.push('<td class="mx-cell mx-other-col' + (otherAmt ? "" : " mx-zero") + '">' +
        yuanCell(otherAmt) + '</td>');

      copyRow.push(daySum);
      line.push('<td class="mx-total">' + yuanCell(daySum) + '</td>');
      line.push('</tr>');

      matrixData.push({ cells: copyRow });
      return line.join('');
    }).join('');

    /* ---------------- 逐列汇总：总计 / 日均 ----------------
     * 按列纵向相加得到「总计」，再除以有数据天数得到「日均」。
     * 这两行挂在表头里（名字下面），因为它比底部合计更常看：
     * 横向滚到任何一列，纵向都能读到该列的总计与日均。
     * 单日时总计=日均=当日值，三行完全重复，所以只在多天时显示。
     */
    var colCount = cols.reduce(function (n, c) { return n + c.members.length + 1; }, 0) + 2;
    var sumIdx = new Array(colCount).fill(0);
    rowsData.forEach(function (r, ri) {
      for (var i = 1; i < matrixData[ri].cells.length; i++) {
        sumIdx[i - 1] = (sumIdx[i - 1] || 0) + (Number(matrixData[ri].cells[i]) || 0);
      }
    });
    var grand = sumIdx[sumIdx.length - 1] || 0;
    var dayCount = rowsData.length;
    var showSummary = dayCount > 1;

    /* 标记哪些列是「小组小计」。
     * 不能用 :nth-child(5n) 去猜——每组人数不同，列宽和组数也会变，
     * 猜出来的位置基本命不中真正的子计列。这里按生成顺序同步打标。 */
    var subFlags = [];
    cols.forEach(function (c) {
      c.members.forEach(function () { subFlags.push(false); });
      subFlags.push(true);    // 小组小计
    });
    subFlags.push(false);     // 其他
    subFlags.push(false);     // 当日合计

    var sumTds = sumIdx.map(function (v, i) {
      return '<th class="mx-sum-cell' + (subFlags[i] ? " mx-sum-sub" : "") + '">' +
        yuanCell(v) + '</th>';
    }).join('');
    var avgTds = sumIdx.map(function (v, i) {
      return '<th class="mx-avg-cell' + (subFlags[i] ? " mx-sum-sub" : "") + '">' +
        yuanCell(dayCount ? v / dayCount : 0) + '</th>';
    }).join('');

    /* ---------------- 表头（4 行） ----------------
     * 1) 组名 / 日期 / 其他 / 当日合计
     * 2) 成员名 + 小计
     * 3) 总计 —— 挂在该成员名正下方
     * 4) 日均 —— 再往下一行
     * 后两行用 rowspan=2 让「日期 / 其他 / 当日合计」跨过，标题只出现一次。
     */
    var head1 = '<tr>' +
      '<th class="mx-date" rowspan="2">日期</th>';
    cols.forEach(function (c) {
      head1 += '<th class="mx-group" colspan="' + (c.members.length + 1) + '">' +
        window.Utils.escapeHtml(c.group) + '</th>';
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
      head2 += '<th class="mx-subtotal" title="组长 + 后期 + 其他均摊">小计</th>';
    });
    head2 += '</tr>';

    // 左侧标签不用一个跨两行的单元格装两行文字——那样会把总计行撑高、
    // 和日均行高低不齐。改成每行各带一个标签，两行高度自然一致。
    var sumRows = showSummary
      ? '<tr class="mx-sum-row">' +
          '<th class="mx-date mx-row-label">总计</th>' + sumTds + '</tr>' +
        '<tr class="mx-avg-row">' +
          '<th class="mx-date mx-row-label">日均</th>' + avgTds + '</tr>'
      : '';

    // 汇总行也登记一份，复制到表格时结构与页面一致
    grpSummary = showSummary ? {
      dayCount: dayCount,
      total: ["总计"].concat(sumIdx.map(function (v) { return v || 0; })),
      avg: ["日均"].concat(sumIdx.map(function (v) { return dayCount ? (v || 0) / dayCount : 0; }))
    } : null;

    body.innerHTML =
      '<div class="table-wrap mx-wrap"><table class="data-table mx-table mx-compact">' +
        '<thead>' + head1 + head2 + sumRows + '</thead>' +
        '<tbody>' + bodyRows + '</tbody>' +
      '</table></div>' +
      '<div class="source-body" style="border-top:1px solid var(--border)">' +
        '<div class="source-row"><span class="source-label">口径说明</span><span>' +
          '单元格为消耗金额原值（元，两位小数），与底表口径一致、不做「万」换算；' +
          '取自每日底表全量素材（非仅 TOP20）；' +
          '「小计」= 该组组长 + 后期消耗 + 「其他」均摊份额（其他 ÷ 小组数），编导列单独展示、不计入小计；' +
          '「其他」列展示未命中任何组长/后期代号的原始消耗，仅作核对，已按份计入各小计，不再单独累加；' +
          '每行「当日合计」= 三个小计之和；表头「总计」= 各日相加，「日均」= 总计 ÷ ' +
          dayCount + ' 天</span></div>' +
        '<div class="source-row"><span class="source-label">数据范围</span><span>' +
          (isDay
            ? (rowsData.length + ' 天 · 共 ' + yuanLabel(grand))
            : ((isRangeView ? '区间 ' : ('本' + GRAIN_LABEL[grain] + ' ')) +
               range.start + ' ~ ' + range.end +
               ' · 含 ' + rowsData.length + ' 个有数据日 · 共 ' + yuanLabel(grand))) +
          '</span></div>' +
      '</div>';

    // 表头 4 行都要吸顶，硬编码 top 会随行高变化留缝，所以在渲染后按实测高度逐行赋值
    syncStickyHeaderTops(body);
  }

  /**
   * 给多行表头逐行写入 sticky 的 top 偏移。
   * 行高受字号、缩放、字体加载影响，写死像素值在某个环境下必然对不齐，
   * 所以每次渲染后按真实高度累加一遍。
   */
  function syncStickyHeaderTops(root) {
    var thead = root.querySelector(".mx-table thead");
    if (!thead) return;
    var rows = thead.querySelectorAll(":scope > tr");
    var acc = 0;
    Array.prototype.forEach.call(rows, function (tr) {
      var h = tr.getBoundingClientRect().height;
      Array.prototype.forEach.call(tr.children, function (th) {
        th.style.top = acc + "px";
      });
      acc += h;
    });
  }

  /* ------------------------------------------------------------------
   * 消耗趋势卡（2026-12-18 新增，同日二次改版）
   *
   * 两种形态跟着顶部日期控件的粒度走：
   *   按日 → 近 7 天消耗趋势（面积曲线，锚定当前查看日往前推 7 个自然日）
   *   按月 → 月消耗趋势（每个自然月的合计，柱状）
   *
   * 为什么手写 SVG 而不是引图表库：与 pie-chart.js 同一取舍 —— 看板要求
   * 「不依赖任何外部网络」，引 Chart.js / ECharts 要么加体积，要么走 CDN，
   * 内网或断网时直接白屏。这里只算坐标、拼字符串，零依赖。
   *
   * 为什么按容器实际像素宽出图、而不是 viewBox 缩放：
   *   preserveAspectRatio="none" 会把圆压成椭圆、文字拉扁、控制点横向变形，
   *   看着就是「生硬」的来源。现在 1 个 SVG 单位 = 1 个 CSS 像素，
   *   圆是正圆、字号是设计值。容器宽度变化用 ResizeObserver 兜。
   *
   * 曲线用「保单调三次插值」（Fritsch–Carlson）而不是普通 Catmull-Rom：
   *   Catmull-Rom 在局部极值附近会过冲 —— 实测 12/10=117.34、12/11=102.72
   *   是单调下降的，但普通平滑会在两点之间拱出一个 152 万的假峰值。
   *   看板上的峰会被当成真实业务波动去解读，这种「好看但撒谎」不能留。
   *   Fritsch–Carlson 保证每段单调，曲线再顺也不会越过两端实际值。
   *
   * 口径：纵轴是 dayTotal（汽水音乐消耗，t-2 口径）。
   *   某天还没刷新就留空 —— 折线在该点断开，不画成 0，
   *   否则「平台没回传」会被误读成「当天消耗归零」。
   * ------------------------------------------------------------------ */

  var TREND_C1 = "#2563eb";        // 主色：近 7 天曲线 / 焦点月
  var TREND_C1_SOFT = "#a7c0fb";   // 非焦点月
  var TREND_H = 232;               // 两种形态同高，切粒度时卡片不会跳
  var trendUid = 0;                // 渐变 id 递增，避免反复重绘后 id 撞车
  var TREND_META = null;           // 最近一次出图的坐标信息，供悬停定位复用
  var trendRoTimer = null, trendRoW = -1;

  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  function r1(n) { return Math.round(n * 10) / 10; }
  function fmtWan(v) { return (Number(v) / 10000).toFixed(0) + "万"; }

  /**
   * 轴刻度取整数档（1 / 2 / 2.5 / 5 × 10^n），返回从小到大的一组刻度值。
   *
   * 为什么不用 min/max 直接三等分：会得出 61万 / 97万 / 133万 / 169万 这种
   * 读起来费劲的数；取整后是 50万 / 100万 / 150万，一眼能对上。
   *
   * 为什么不是「取一个步长就完事」：第一版按 span/3 取步长，日耗 81~155 万
   * 会被推到 50万~200万 五档，数据全挤在中间、上下各空一大片。这里改成
   * 枚举候选步长，在「刻度不超过 6 条」的前提下挑覆盖范围最紧的那组，
   * 同样的数据会得到 50万~175万，纵向利用率明显更高。
   */
  function niceTicks(lo, hi, maxCount) {
    var cap = maxCount || 6;
    if (!(hi > lo)) hi = lo + (Math.abs(lo) * 0.2 || 1);
    var ladder = [1, 2, 2.5, 5, 10];

    // 候选步长按「能塞进几条好看刻度」挑，不要求首尾刻度必须包住数据。
    // 为什么：数据落在 72~183 万时，包含式取整只能得到 50~200 万（8 档砍到 4 档），
    // 上下各空一大片；而允许刻度只是「区间内的参考线」，就能得到 75/100/125/150/175
    // 五条整齐刻度，数据几乎占满绘图区。
    // 代价：最上和最下不一定是刻度值 —— 折线图无所谓，柱状图仍按包含式取（见下）。
    var best = null;
    for (var e = -2; e <= 9; e++) {
      var mag = Math.pow(10, e);
      for (var k = 0; k < ladder.length; k++) {
        var step = ladder[k] * mag;
        if (!(step > 0)) continue;
        var first = Math.ceil(lo / step - 1e-9) * step;
        var last = Math.floor(hi / step + 1e-9) * step;
        var cnt = Math.round((last - first) / step) + 1;
        if (cnt < 3 || cnt > cap) continue;
        var score = (last - first) / (hi - lo); // 越小 = 刻度越贴合数据 = 越好
        if (!best || score < best.score - 1e-9) {
          best = { step: step, first: first, cnt: cnt, score: score };
        }
      }
    }
    var out = [];
    if (best) {
      for (var i = 0; i < best.cnt; i++) {
        var v = best.first + best.step * i;
        out.push(Math.abs(v) < best.step * 1e-6 ? 0 : v);
      }
      return out;
    }
    // 兜底：没有合适步长就三等分
    for (var j = 0; j <= 3; j++) out.push(lo + (hi - lo) * j / 3);
    return out;
  }

  /** 以 endDate 结尾的 n 个自然日；value 为 null 表示该日还没刷新 */
  function recentSeries(endDate, n) {
    var out = [];
    for (var i = n - 1; i >= 0; i--) {
      var ds = shiftDate(endDate, -i);
      if (!ds) continue;
      var v = dayTotalOf(ds);
      out.push({
        date: ds,
        label: Number(ds.slice(5, 7)) + "/" + pad2(Number(ds.slice(8, 10))),
        value: (v == null ? null : v)
      });
    }
    return out;
  }

  /**
   * 某月每天的序列，label 用日号（同月内不必再带月份）。
   * 与 recentSeries 的区别：这个按「自然月的 1 号到月末」铺满，
   * 还没刷新的日子留 null，交给绘图函数断线。
   */
  function monthSeries(ym) {
    var y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7));
    if (!y || !m) return [];
    var dim = new Date(y, m, 0).getDate(); // 下个月 0 号 = 本月最后一天
    var out = [];
    for (var i = 1; i <= dim; i++) {
      var ds = ym + "-" + pad2(i);
      var v = dayTotalOf(ds);
      out.push({ date: ds, day: i, label: String(i), value: (v == null ? null : v) });
    }
    return out;
  }

  /**
   * 直折线 → SVG path：逐点用 L 连接，不做任何平滑。
   *
   * 2026-12-18 按要求改为直折线。之前用的是保单调三次插值（Fritsch–Carlson），
   * 曲线虽然顺滑且不会造假峰，但视觉上「圆」了一层，读数不如折线直观 ——
   * 折线的每个拐角都是一个真实数据点，看的人能直接对到那天。
   *
   * pts 为 [{ x, v }]（v 是实际数值，不是像素 y），yOf 负责把数值映射成像素。
   * 不涉及插值斜率计算，所以任何点位都不会越出实际数值。
   */
  function straightPath(pts, yOf) {
    if (pts.length < 2) return "";
    var out = "M " + r1(pts[0].x) + " " + r1(yOf(pts[0].v));
    for (var i = 1; i < pts.length; i++) {
      out += " L " + r1(pts[i].x) + " " + r1(yOf(pts[i].v));
    }
    return out;
  }

  /** 把「有值的点」切成连续段，缺数据处断开（不跨越空洞连线） */
  function splitSegs(series) {
    var segs = [], cur = [];
    series.forEach(function (p, i) {
      if (p.value == null) {
        if (cur.length) { segs.push(cur); cur = []; }
      } else {
        cur.push(i);
      }
    });
    if (cur.length) segs.push(cur);
    return segs;
  }

  /** 左轴刻度 + 横向网格；最后一条（底部）画成实线当基线 */
  function axisY(ticks, x0, x1, yFn) {
    var last = ticks.length - 1;
    return ticks.map(function (tv, k) {
      var yy = r1(yFn(tv));
      return '<line x1="' + r1(x0) + '" y1="' + yy + '" x2="' + r1(x1) +
        '" y2="' + yy + '" class="mt-grid' + (k === last ? " mt-grid-base" : "") + '"/>' +
        '<text x="' + r1(x0 - 10) + '" y="' + yy + '" class="mt-axis-y" ' +
        'text-anchor="end" dominant-baseline="middle">' + fmtWan(tv) + '</text>';
    }).join("");
  }

  /* ---------------- 按日：近 7 天面积曲线 ---------------- */
  function dayTrendSvg(series, focusDate, W, H, opts) {
    var o = opts || {};
    var padL = 56, padR = 18, padT = 24, padB = 30;
    var plotW = W - padL - padR, plotH = H - padT - padB;
    var vals = series.map(function (p) { return p.value; })
      .filter(function (v) { return v != null; });
    if (!vals.length || plotW < 60) return null;

    var maxV = Math.max.apply(null, vals);
    var minV = Math.min.apply(null, vals);
    var spread = (maxV - minV) || maxV * 0.1 || 1;

    // 纵轴不从 0 起：日耗长期在 80~155 万之间，从 0 起会被压成一条直线，
    // 趋势完全看不出来。刻度照实标出上下界，不构成误导。
    // 绘图区的上下界由数据决定（只留 8% 呼吸位），刻度是画在里面的参考线，
    // 不反过来撑大坐标系 —— 这是纵向利用率能到 90% 以上的关键。
    var bottom = Math.max(0, minV - spread * 0.08);
    var top = maxV + spread * 0.1;
    if (top <= bottom) top = bottom + 1;
    var ticks = niceTicks(bottom, top, 6);

    var n = series.length;
    var x0 = padL, x1 = W - padR;
    var xOf = function (i) { return n <= 1 ? (x0 + x1) / 2 : x0 + (i / (n - 1)) * (x1 - x0); };
    var yOf = function (v) { return padT + plotH - ((v - bottom) / (top - bottom)) * plotH; };
    var baseY = r1(padT + plotH);

    var uid = "mtg" + (++trendUid);
    var avg = vals.reduce(function (a, b) { return a + b; }, 0) / vals.length;
    var svg = [];

    svg.push('<svg class="mt-svg" width="' + W + '" height="' + H +
      '" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="' +
      (o.aria || "每日消耗趋势") + '">');
    svg.push('<defs><linearGradient id="' + uid + '" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="' + TREND_C1 + '" stop-opacity="0.24"/>' +
      '<stop offset="62%" stop-color="' + TREND_C1 + '" stop-opacity="0.06"/>' +
      '<stop offset="100%" stop-color="' + TREND_C1 + '" stop-opacity="0"/>' +
      '</linearGradient></defs>');

    svg.push(axisY(ticks, padL, x1, yOf));

    // 均值参考线：一眼判断「今天在均值之上还是之下」
    var ay = r1(yOf(avg));
    svg.push('<line x1="' + r1(x0) + '" y1="' + ay + '" x2="' + r1(x1) +
      '" y2="' + ay + '" class="mt-avg"/>');
    svg.push('<text x="' + r1(x1) + '" y="' + (ay - 7) +
      '" class="mt-avg-label" text-anchor="end">均值 ' + fmtWan(avg) + '</text>');

    // 焦点日竖线（当前查看日期）
    var focusIdx = -1;
    series.forEach(function (p, i) { if (p.date === focusDate) focusIdx = i; });
    if (focusIdx >= 0) {
      svg.push('<line x1="' + r1(xOf(focusIdx)) + '" y1="' + padT + '" x2="' + r1(xOf(focusIdx)) +
        '" y2="' + baseY + '" class="mt-focus"/>');
    }

    var pts = [];
    series.forEach(function (p, i) {
      if (p.value == null) return;
      pts.push({ i: i, x: xOf(i), y: yOf(p.value), v: p.value, date: p.date, label: p.label });
    });

    // 面积 + 折线：按连续段分别画
    splitSegs(series).forEach(function (seg) {
      var sp = seg.map(function (i) { return { x: xOf(i), v: series[i].value }; });
      if (sp.length < 2) return;
      var line = straightPath(sp, yOf);
      if (!line) return;
      var area = line + " L " + r1(xOf(seg[seg.length - 1])) + " " + baseY +
        " L " + r1(xOf(seg[0])) + " " + baseY + " Z";
      svg.push('<path d="' + area + '" fill="url(#' + uid + ')" class="mt-area"/>');
      svg.push('<path d="' + line + '" class="mt-line" pathLength="1"/>');
    });

    // 点：普通点带白圈，焦点点放大并换色
    pts.forEach(function (p) {
      var isFocus = (p.date === focusDate);
      svg.push('<circle cx="' + r1(p.x) + '" cy="' + r1(p.y) + '" r="' + (isFocus ? 4.6 : 3.1) +
        '" class="mt-dot' + (isFocus ? " mt-dot-focus" : "") + '"/>');
    });

    // 末点数值：焦点日已由 tooltip 覆盖，不再重复标
    var lastPt = pts[pts.length - 1];
    if (lastPt && lastPt.date !== focusDate) {
      var endRight = lastPt.x > x1 - 66;
      svg.push('<text x="' + r1(lastPt.x + (endRight ? -10 : 10)) + '" y="' + r1(lastPt.y - 11) +
        '" class="mt-last-label" text-anchor="' + (endRight ? "end" : "start") + '">' +
        fmtWan(lastPt.v) + '</text>');
    }

    // 横轴标签：点位多了就抽稀，否则整月 30 个日号会糊成一片。
    //
    // 规则分三步，顺序不能换：
    //   1. 等间距取候选（每 every 个留一个）；
    //   2. 强制保留首日、末日、焦点日 —— 焦点日被抽掉会让人怀疑图没跟着切，
    //      首末被抽掉则看不出横轴覆盖到哪天；
    //   3. 再做一次「最小间距」清洗：从右往左扫，凡是与右边已保留的标签
    //      挨得比 every*0.72 更近的，一律删掉。
    // 第 3 步是必须的：前两步各自看都合理，叠起来就会出「15,16」「29,30」
    // 这种贴在一起的标签 —— 强保留点不会因为邻近而自动让位。
    var every = o.labelEvery || (n > 14 ? Math.ceil(n / 8) : 1);
    var keep = [];
    for (var li = 0; li < n; li++) {
      var forced = (li === 0 || li === n - 1 || series[li].date === focusDate);
      if (forced || li % every === 0) keep.push(li);
    }
    var minGap = Math.max(1, every * 0.72);
    var picked = [];
    for (var ri = keep.length - 1; ri >= 0; ri--) {
      var cur = keep[ri];
      var nextKept = picked.length ? picked[picked.length - 1] : null;
      if (nextKept != null && (nextKept - cur) < minGap) {
        // 让位规则：焦点日 > 末日 > 其他。焦点日绝不让位。
        if (series[cur].date === focusDate) { picked.pop(); picked.push(cur); }
        continue;
      }
      picked.push(cur);
    }
    picked.reverse().forEach(function (i) {
      var p = series[i];
      svg.push('<text x="' + r1(xOf(i)) + '" y="' + (H - padB + 19) +
        '" class="mt-axis-x' + (p.date === focusDate ? " mt-axis-x-focus" : "") +
        '" text-anchor="middle">' + p.label + '</text>');
    });

    // 悬停：竖直十字线 + 跟随点（数值走 HTML 气泡，不占 SVG 坐标系）
    svg.push('<line x1="0" y1="' + padT + '" x2="0" y2="' + baseY +
      '" class="mt-cross" opacity="0"/>');
    svg.push('<circle r="5" class="mt-hover-dot" cx="0" cy="0" opacity="0"/>');
    svg.push("</svg>");

    return {
      html: svg.join(""),
      meta: {
        mode: "day", W: W, H: H, padT: padT, plotH: plotH, points: pts,
        total: vals.reduce(function (a, b) { return a + b; }, 0)
      }
    };
  }

  /* ---------------- 主入口 ---------------- */
  function renderTrend() {
    var slot = document.getElementById("monthTrendSlot");
    if (!slot) return;

    // 锚点：区间视图取区间末，其余取当前查看日期
    var anchor = String(currentDate || "");
    if (GRAIN === "day" && isRangeAnchor(anchor)) anchor = anchor.split("~")[1];
    var ym = anchor.slice(0, 7);
    if (!ym) { slot.innerHTML = ""; TREND_META = null; return; }

    // 卡片实际可用宽度 = 插槽宽 - 卡片左右边框 - card-body 左右内边距
    var W = Math.round((slot.clientWidth || 0) - 2 - 44);
    // 面板隐藏时 clientWidth 为 0，先按 760 出图；切回来 ResizeObserver 会重画
    if (!(W > 240)) W = 760;
    trendRoW = Math.round(slot.clientWidth || 0);

    var built, head;

    if (GRAIN === "month") {
      /* ---------- 按月：当月每日趋势（与按日同一套曲线形态） ---------- */
      var mSeries = monthSeries(ym);
      if (!mSeries.length) { slot.innerHTML = ""; TREND_META = null; return; }

      // 当月每天都还没刷新时，别画一张空图
      var mGot = mSeries.filter(function (p) { return p.value != null; });
      if (!mGot.length) { slot.innerHTML = ""; TREND_META = null; return; }

      var y = Number(ym.slice(0, 4)), mo = Number(ym.slice(5, 7));
      var dim = mSeries.length;
      var partial = mGot.length < dim;

      // 焦点：本月内就停在当前查看日；别的月份取最后一个有数据的日子
      var mFocus = (ym === String(currentDate || "").slice(0, 7))
        ? currentDate
        : mGot[mGot.length - 1].date;

      // 横轴截到最后一个有数据的日子，和按日视图保持一致：
      // 12 月只刷新到 16 号时，右边半屏留白会让曲线挤在左边看不清。
      var mLastIdx = -1;
      mSeries.forEach(function (p, i) { if (p.value != null) mLastIdx = i; });
      var mShown = mLastIdx >= 0 ? mSeries.slice(0, mLastIdx + 1) : mSeries;

      // 不传 labelEvery：30 个点会让 dayTrendSvg 自己按点位数决定抽稀步长
      built = dayTrendSvg(mShown, mFocus, W, TREND_H, {
        aria: y + " 年 " + mo + " 月每日消耗趋势"
      });
      if (!built) { slot.innerHTML = ""; TREND_META = null; return; }

      head = '<div class="card-head"><div>' +
        '<h2>' + y + " 年 " + mo + " 月消耗趋势</h2>" +
        '<p>本月每日汽水音乐消耗（t-2 口径）· 已刷新 ' + mGot.length + "/" + dim + ' 天' +
        (partial ? '（横轴截至 ' + mo + "/" + mGot[mGot.length - 1].day + '）' : '（整月）') +
        '</p></div>' +
        '<div class="mt-legend">' +
        '<span class="mt-lg"><i class="mt-lg-line"></i>日消耗</span>' +
        '<span class="mt-lg"><i class="mt-lg-dash"></i>均值线</span>' +
        '</div></div>';

    } else {
      /* ---------- 按日：近 7 天 ---------- */
      var series7 = recentSeries(anchor, 7);
      if (!series7.length) { slot.innerHTML = ""; TREND_META = null; return; }

      built = dayTrendSvg(series7, anchor, W, TREND_H);
      if (!built) { slot.innerHTML = ""; TREND_META = null; return; }

      var got = series7.filter(function (p) { return p.value != null; });
      var first = series7[0], last = series7[series7.length - 1];
      head = '<div class="card-head"><div>' +
        '<h2>近 7 天消耗趋势</h2>' +
        '<p>' + first.label + " ~ " + last.label + ' 每日汽水音乐消耗（t-2 口径）· ' +
        got.length + "/" + series7.length + ' 天有数据</p></div>' +
        '<div class="mt-legend">' +
        '<span class="mt-lg"><i class="mt-lg-line"></i>日消耗</span>' +
        '<span class="mt-lg"><i class="mt-lg-dash"></i>均值线</span>' +
        '</div></div>';
    }

    // 趋势卡只保留图表本身：底部统计条已按要求去掉（2026-12-18）
    slot.innerHTML = '<div class="card">' + head +
      '<div class="card-body mt-body">' +
      '<div class="mt-chart">' + built.html +
      '<div class="mt-tip" hidden>' +
      '<span class="mt-tip-k"></span><span class="mt-tip-v"></span><span class="mt-tip-s"></span>' +
      '</div></div>' +
      '</div></div>';

    TREND_META = built.meta;
    bindTrendHover(slot);
    watchTrendResize(slot);
  }

  /** 悬停：吸附到最近的横坐标，移动十字线并把数值塞进 HTML 气泡 */
  function bindTrendHover(slot) {
    var wrap = slot.querySelector(".mt-chart");
    if (!wrap || !TREND_META) return;
    var svg = wrap.querySelector("svg");
    var tip = wrap.querySelector(".mt-tip");
    var cross = wrap.querySelector(".mt-cross");
    var dot = wrap.querySelector(".mt-hover-dot");
    if (!svg || !tip) return;
    var kEl = tip.querySelector(".mt-tip-k");
    var vEl = tip.querySelector(".mt-tip-v");
    var sEl = tip.querySelector(".mt-tip-s");
    var pts = TREND_META.points || [];
    if (!pts.length) return;

    function hide() {
      tip.hidden = true;
      if (cross) cross.setAttribute("opacity", "0");
      if (dot) dot.setAttribute("opacity", "0");
    }

    function show(e) {
      var rect = svg.getBoundingClientRect();
      var scale = TREND_META.W ? (rect.width / TREND_META.W) : 1;
      if (!(scale > 0)) scale = 1;
      var px = (e.clientX - rect.left) / scale;

      var best = 0, bd = Infinity;
      for (var i = 0; i < pts.length; i++) {
        var d = Math.abs(pts[i].x - px);
        if (d < bd) { bd = d; best = i; }
      }
      var p = pts[best];

      if (cross) {
        cross.setAttribute("x1", r1(p.x));
        cross.setAttribute("x2", r1(p.x));
        cross.setAttribute("opacity", "1");
      }
      if (dot) {
        if (TREND_META.mode === "bar") {
          dot.setAttribute("opacity", "0");
        } else {
          dot.setAttribute("cx", r1(p.x));
          dot.setAttribute("cy", r1(p.y));
          dot.setAttribute("opacity", "1");
        }
      }

      var share = TREND_META.total > 0 ? (p.v / TREND_META.total * 100) : 0;
      if (kEl) kEl.textContent = p.label;
      if (vEl) vEl.textContent = wan(p.v);
      if (sEl) {
        sEl.textContent = window.Utils.money(p.v) +
          (TREND_META.total > 0 ? " · 占 " + share.toFixed(1) + "%" : "");
      }

      tip.hidden = false;
      var tw = tip.offsetWidth || 120;
      var left = p.x * scale - tw / 2;
      left = Math.max(4, Math.min(Math.max(4, rect.width - tw - 4), left));
      tip.style.left = Math.round(left) + "px";
      tip.style.top = Math.max(2, Math.round(p.y * scale - (tip.offsetHeight || 56) - 12)) + "px";
    }

    svg.addEventListener("mousemove", show);
    svg.addEventListener("mouseleave", hide);
    svg.addEventListener("touchstart", function (e) {
      if (e.touches && e.touches[0]) show(e.touches[0]);
    }, { passive: true });
    svg.addEventListener("touchend", hide);
  }

  /** 容器宽度变化时重画（切标签页、拖窗口都会触发） */
  function watchTrendResize(slot) {
    if (!window.ResizeObserver || slot.__mtRo) return;
    var ro = new ResizeObserver(function (entries) {
      var w = Math.round(entries[0].contentRect.width);
      // 只认宽度：高度会因自己重绘而变，跟着重画会无限抖
      if (w === trendRoW) return;
      trendRoW = w;
      if (!(w > 240)) return;
      if (trendRoTimer) clearTimeout(trendRoTimer);
      trendRoTimer = setTimeout(function () { renderTrend(); }, 140);
    });
    ro.observe(slot);
    slot.__mtRo = ro;
  }

  function renderEmpty() {
    kpiEl.innerHTML =
      kpiCard({ label: "汽水音乐消耗（t-2）", color: "#2563eb", value: "—", sub: "请先在「每日 TOP20 追踪」导入数据" }) +
      kpiCard({ label: "较前一天", color: "#0d9488", value: "—", sub: "暂无可对比数据" }) +
      kpiCard({ label: "当月日耗", color: "#0891b2", value: "—", sub: "当月已刷新总消耗 ÷ 已刷新天数" });
    if (deltaSlot) deltaSlot.innerHTML = renderDeltaReason({ ok: false, why: "尚无已刷新数据，导入底表后可做涨跌归因" });
    // 无数据时清空趋势卡，避免留着上一次的旧图
    var mtSlot = document.getElementById("monthTrendSlot");
    if (mtSlot) mtSlot.innerHTML = "";
    TREND_META = null;
    lastUpdated.textContent = "—";
    ruleExample.textContent = "当天为 t，最新可查 t-2 日消耗。";
    dateSelect.value = "";
    dateSelect.removeAttribute("min");
    dateSelect.removeAttribute("max");
    renderDirections();
    renderGroups();
    // 暂无数据时也渲染一次：规则是独立于数据的，名单该显示还是要显示
    renderGroupRules();
  }

  /**
   * 合并同一帧内的重复渲染（2026-12-10 切页卡顿修正）。
   *
   * 页面加载时有四个地方会调 render()：初始、规则加载完成、方向聚合完成、
   * 云/快照数据加载完成。它们往往挤在同几十毫秒内，而每次 render 都要把
   * 37 天数据重新聚合一遍并重绘所有表格 —— 切页时「卡一下」主要就是这里。
   * 用 rAF 合并：同一帧内无论调几次，只画最后一次。
   */
  var renderPending = false;
  function scheduleRender() {
    if (renderPending) return;
    renderPending = true;
    (window.requestAnimationFrame || function (fn) { setTimeout(fn, 16); })(function () {
      renderPending = false;
      render();
    });
  }

  function render() {
    var dates = window.Store ? window.Store.getDates() : [];
    if (!dates.length) { renderEmpty(); return; }
    // 区间值（"a~b"）不在日期列表里，需单独校验，否则会被下面的兜底重置
    var isRangeCur = isRangeAnchor(currentDate);
    if (!userPickedDate) currentDate = dates[0]; // 默认展示最新已刷新日期（t-2）
    else if (isRangeCur) {
      var rg = parseRangeValue(currentDate);
      var hasHit = rg && dates.some(function (d) { return d >= rg.start && d <= rg.end; });
      if (!hasHit) currentDate = dates[0];
    }
    else if (!currentDate || dates.indexOf(currentDate) === -1) currentDate = dates[0];

    dateSelect.min = dates[dates.length - 1];
    dateSelect.max = dates[0];
    // 区间值只能落在 data 属性上，input.value 存起始日
    if (isRangeCur && currentDate.indexOf("~") !== -1) {
      dateSelect.setAttribute("data-dp-range", currentDate);
      dateSelect.value = currentDate.split("~")[0];
    } else {
      dateSelect.removeAttribute("data-dp-range");
      dateSelect.value = currentDate;
    }

    // 当前粒度下的聚合结果（day 粒度即原单日记录）
    var agg = aggregatePeriod(currentDate, GRAIN);
    if (!agg) { renderEmpty(); return; }
    var record = agg.record;
    var cur = dayTotalOfRaw(record);

    // 上一周期（按粒度自动回退：日-1天 / 周-1周 / 月-1月）
    var prevAgg = aggregatePrevPeriod(currentDate, GRAIN);
    var prev = prevAgg ? dayTotalOfRaw(prevAgg.record) : null;

    var isLatest = currentDate === dates[0];
    var range = periodRange(currentDate, GRAIN);
    var monthly = monthlyAverage(currentDate);
    // 按日 + 区间：标签与文案要体现"多日汇总"
    var inRange = GRAIN === "day" && !!(range && range.isRange);

    // 周期视图下展示周期合计 + 日均；单日视图保持原样
    var spendLabel, spendBody;
    if (GRAIN === "day" && !inRange) {
      spendLabel = "汽水音乐消耗（t-2）";
      spendBody =
        '<div class="kpi-value">' + (cur == null ? "—" : window.Utils.compact(cur)) + '</div>' +
        '<div class="kpi-sub">' + (cur == null ? "该日期暂无消耗数据" : window.Utils.money(cur)) +
          '<span class="ov-asof">' + (isLatest ? "最新已刷新" : "历史日期") + '</span></div>';
    } else {
      var unitName = inRange ? "区间" : GRAIN_LABEL[GRAIN];
      spendLabel = unitName + "消耗合计";
      var nd = agg.days.length;
      spendBody =
        '<div class="kpi-value">' + (cur == null ? "—" : window.Utils.compact(cur)) + '</div>' +
        '<div class="kpi-sub">' + (cur == null ? "该" + unitName + "暂无数据" : window.Utils.money(cur)) +
          '<span class="ov-asof">' + nd + ' 天有数据</span></div>';
    }

    var monthBody = monthly
      ? '<div class="kpi-value">' + window.Utils.compact(monthly.avg) + '</div>' +
        '<div class="kpi-sub">当月已刷新 ' + monthly.days + ' 天 · 合计 ' + window.Utils.compact(monthly.total) + '</div>'
      : '<div class="kpi-value">—</div><div class="kpi-sub">当月暂无已刷新数据</div>';

    // 环比卡：周期视图下与上一周期对比
    var deltaLabel = inRange
      ? "较上一区间"
      : (GRAIN === "day" ? "较前一天" : "较上一" + GRAIN_LABEL[GRAIN]);
    var deltaBody = prevAgg
      ? deltaHtml(cur, prev, prevAgg.label, true)
      : '<div class="kpi-value">—</div><div class="kpi-sub">没有更早的周期可比对</div>';

    kpiEl.innerHTML =
      kpiCard({ label: spendLabel, color: "#2563eb", body: spendBody }) +
      kpiCard({ label: deltaLabel, color: "#0d9488", body: deltaBody }) +
      kpiCard({ label: "当月日耗", color: "#0891b2", body: monthBody });

    // 涨跌原因：按方向维度归因，缺任一日全量底表时给出明确提示而不是静默留白
    if (deltaSlot) {
      deltaSlot.innerHTML = renderDeltaReason(
        prevAgg
          ? deltaReasonPeriod(agg, prevAgg)
          : { ok: false, why: "该周期没有更早的数据可比对", curDate: currentDate }
      );
    }

    // 消耗趋势：按日看近 7 天、按月看月合计，跟顶部唯一的日期控件走
    renderTrend();

    lastUpdated.textContent = "数据更新：" + (record.updatedAt || "—") + " · " + (record.source || "—");
    // 示例窗口共 180 个自然日（含起止两天）
    var anchor = (GRAIN === "day" && !(range && range.isRange)) ? currentDate : range.end;
    ruleExample.textContent = "以 " + anchor + " 为例：统计 " + shiftDate(anchor, -179) +
      " 至 " + anchor + " 上传的素材在该日的消耗。";

    renderDirections(agg);
    // 分组表跟随顶部那唯一的日期控件，不再有独立日期状态
    renderGroups();
    // 「拆分规则」里的小组名单也要跟着当前规则走，否则增删人员后页面文案会过期
    renderGroupRules();
  }

  /** 读取日期控件当前取值：区间放在 data-dp-range，单日即 value */
  function readDateValue() {
    if (!dateSelect) return "";
    return dateSelect.getAttribute("data-dp-range") || dateSelect.value || "";
  }

  /** 把 currentDate（可能是区间）写回到控件，供校验失败时回滚 */
  function restoreDateControl() {
    if (!dateSelect) return;
    var v = currentDate || "";
    if (v.indexOf("~") !== -1) {
      dateSelect.setAttribute("data-dp-range", v);
      dateSelect.value = v.split("~")[0];
    } else {
      dateSelect.removeAttribute("data-dp-range");
      dateSelect.value = v;
    }
    if (window.DatePicker && window.DatePicker.syncAll) window.DatePicker.syncAll();
  }

  dateSelect.addEventListener("change", function () {
    var selected = readDateValue();
    if (!selected) { restoreDateControl(); return; }

    // 日历可能写回区间（"a~b"），先按区间校验
    if (GRAIN === "day" && selected.indexOf("~") !== -1) {
      var rg = parseRangeValue(selected);
      if (!rg) { restoreDateControl(); return; }
      var hit = (window.Store ? window.Store.getDates() : []).filter(function (d) {
        return d >= rg.start && d <= rg.end;
      });
      if (!hit.length) {
        showToast("该时间段内暂无数据，请换一段日期", true);
        restoreDateControl();
        return;
      }
      userPickedDate = true;
      currentDate = selected;      // 区间整体作为锚点保存
      render();
      return;
    }

    var allDates = window.Store ? window.Store.getDates() : [];
    if (GRAIN === "day") {
      // 单日模式：必须落在有数据的日期上
      if (allDates.indexOf(selected) === -1) {
        showToast("该日期暂无数据，请选择已有数据的日期", true);
        restoreDateControl();
        return;
      }
    } else {
      // 周/月模式：允许选任意日期来定位周期，但该周期内必须至少有一天数据
      if (!datesInPeriod(selected, GRAIN).length) {
        showToast("该" + GRAIN_LABEL[GRAIN] + "内暂无数据，请换一个日期", true);
        restoreDateControl();
        return;
      }
    }

    userPickedDate = true;
    currentDate = selected;
    render();
  });

  /* ---------------- 日期维度：由日历面板驱动（按日 / 按周 / 按月） ----------------
   *
   * 维度切换控件已内嵌进日历面板（date-picker.js），这里只负责接收事件并重绘：
   *   · dp-grain-change → 用户在面板里切换了维度
   *   · change          → 用户选定了具体日期 / 区间 / 周 / 月
   *
   * 「按日」支持区间：value 形如 "2026-12-01~2026-12-02"，
   * 聚合时把区间内所有数据日合并，效果等同于把这两天当作一个虚拟单日。
   */
  var lastPickDate = null;     // 上一次点选的日期
  var lastPickAt = 0;          // 上次点选时间
  var DOUBLE_MS = 1500;        // 连击判定窗口

  function grainLabelText() {
    // 只有「按日」和「按月」两档；week 已在 2026-12-08 合并控件时去掉
    return GRAIN === "month" ? "选择所在月" : "查看日期";
  }

  /**
   * 切粒度时清理区间残留。
   *
   * 为什么必须有这一步：按日支持「区间」（形如 "2026-12-01~2026-12-05"），
   * 这个区间存在 input 的 data-dp-range 上。切到按月后，data 属性不会自己消失，
   * 而 readDateValue() 又优先读它 —— 于是之后在日历里点 11 月，读到的还是
   * 那个 12 月区间，被日期校验判为「该月内暂无数据」而丢弃，
   * 页面就永远停在 12 月。用户看到的现象是「按月点不动」。
   *
   * 处理：切到月时，把区间起点归位到当月 1 号并清掉 data-dp-range；
   * 切到日时不额外动作（区间是按日的合法形态）。
   */
  function normalizeRangeOnGrain(next) {
    if (!dateSelect) return;
    var v = String(currentDate || "");
    if (next === "month" || !isRangeAnchor(v)) {
      dateSelect.removeAttribute("data-dp-range");
    }
    if (next === "month" && isRangeAnchor(v)) {
      // 区间 → 取起点所在月（用户点的区间大概率就在这个月里）
      currentDate = v.split("~")[0];
    }
  }

  function setGrain(g, opts) {
    var next = (g === "month") ? "month" : "day";
    if (next === GRAIN) return;
    GRAIN = next;
    // 同步隐藏 input 上的粒度属性，日历面板打开时会据此渲染
    if (dateSelect) dateSelect.setAttribute("data-dp-grain", GRAIN);
    // 必须先清区间残留，再 render —— 否则 render 里读到的还是旧区间
    normalizeRangeOnGrain(next);
    // 同步标签文案
    var lab = document.getElementById("dpDateLabel");
    if (lab) lab.textContent = grainLabelText();
    if (!(opts && opts.silent)) render();
  }

  // 用户在日历面板内切换维度（只有 按日 / 按月）
  dateSelect.addEventListener("dp-grain-change", function () {
    var g = String(this.getAttribute("data-dp-grain") || "day");
    if (g !== "month") g = "day";
    if (g === GRAIN) return;
    GRAIN = g;
    normalizeRangeOnGrain(g);
    var lab = document.getElementById("dpDateLabel");
    if (lab) lab.textContent = grainLabelText();
    lastPickDate = null;
    if (window.DatePicker && window.DatePicker.syncAll) window.DatePicker.syncAll();
    render();
    var r = periodRange(currentDate, GRAIN);
    if (r && GRAIN !== "day") {
      showToast("按" + GRAIN_LABEL[GRAIN] + "查看：" + r.start + " ~ " + r.end);
    } else {
      showToast("已切到按日，可选择单日或日期区间");
    }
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

  /* 分组矩阵表：成员定位（2026-12-10）
   *
   * 表格 2390px 宽、31 列，亢宇在第 31 列（最右）。1440 视口下容器只有 1138px，
   * 要横拉 1254px 才看得到；macOS 又默认不显示横向滚动条，页面上毫无提示。
   * 用户多次反馈「分组里没有亢宇」——其实有，只是藏在最右边。
   *
   * 这里不做「一排人各一个按钮」（用户明确说不要），只给一个输入框：
   * 敲名字或代号 → 找到对应列 → 高亮 + 横向滚过去。没有匹配就给提示。
   */
  (function bindMemberLocate() {
    var input = document.getElementById("grpMemberSearch");
    if (!input) return;

    function clearMarks() {
      Array.prototype.forEach.call(
        document.querySelectorAll(".mx-table th.mx-locate, .mx-table td.mx-locate"),
        function (el) { el.classList.remove("mx-locate"); }
      );
    }

    function locate(term) {
      clearMarks();
      var t = String(term || "").trim();
      if (!t) return;
      var wrap = document.querySelector(".mx-wrap");
      if (!wrap) return;
      var heads = wrap.querySelectorAll("thead tr:last-child th");
      var idx = -1, label = "";
      Array.prototype.forEach.call(heads, function (th, i) {
        var name = (th.innerText || "").trim();
        // 成员列才有名字；「小计 / 其他 / 当日合计」不参与定位
        if (!name || /^(小计|其他|当日合计|总计|日均)$/.test(name)) return;
        if (idx === -1 && name.indexOf(t) !== -1) { idx = i; label = name; }
      });
      if (idx === -1) {
        showToast("没有叫「" + t + "」的成员列", true);
        return;
      }
      // 表头与数据行都要高亮，单独亮表头会让人对不上数字
      wrap.querySelectorAll("thead tr").forEach(function (tr) {
        if (tr.children[idx]) tr.children[idx].classList.add("mx-locate");
      });
      wrap.querySelectorAll("tbody tr").forEach(function (tr) {
        if (tr.children[idx + 1]) tr.children[idx + 1].classList.add("mx-locate");
      });
      var th = heads[idx];
      // offsetLeft 相对表格；表格左端还有 sticky 的日期列，多让 8px 免得被压住
      wrap.scrollTo({ left: Math.max(0, th.offsetLeft - 8), behavior: "smooth" });
      showToast("已定位到「" + label + "」这一列");
    }

    var timer = null;
    input.addEventListener("input", function () {
      // 输入时轻微防抖：表格 31 列，逐字符重排高亮没必要
      clearTimeout(timer);
      timer = setTimeout(function () { locate(input.value); }, 260);
    });
    input.addEventListener("keydown", function (e) {
      if (e.key === "Enter") { clearTimeout(timer); locate(input.value); }
      if (e.key === "Escape") { input.value = ""; clearMarks(); }
    });
  })();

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
      // 每一行都是一天，所以末列叫「当日合计」；总量与时序均值在页面里挂在
      // 名字下面（总计 / 日均两行）。复制时把这两行放到**最前面**，
      // 因为它们是汇总性质、且行数少，粘进 Excel 后一眼就能对账。
      var cols = matrixColumns();
      var head = ["日期"];
      cols.forEach(function (c) {
        c.members.forEach(function (m) { head.push(m.name + "(" + m.role + ")"); });
        head.push(c.group + "小计");
      });
      head.push("其他", "当日合计");

      var lines = [head.join("\t")];
      var fmtRow = function (cells) {
        return cells.map(function (v, i) {
          if (i === 0) return v;
          // 数值保留两位小数，Excel 里可直接参与计算
          var n = Number(v) || 0;
          return n ? n.toFixed(2) : "";
        }).join("\t");
      };
      // 先放总计 / 日均，再放逐日明细
      if (grpSummary) {
        lines.push(fmtRow(grpSummary.total));
        lines.push(fmtRow(grpSummary.avg));
      }
      matrixData.forEach(function (row) { lines.push(fmtRow(row.cells)); });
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
    if (status.dataChanged) scheduleRender();
  }

  /* 支持 URL 指定初始维度：?grain=week|month|day
   * 旧的 week/month 页面重定向过来时靠它自动落到对应粒度。
   * 维度控件已内嵌日历面板，这里只需同步状态与标签。 */
  (function initGrainFromUrl() {
    var m = String(window.location.search || "").match(/[?&]grain=(day|week|month)\b/i);
    if (!m) return;
    GRAIN = m[1].toLowerCase();
    if (dateSelect) dateSelect.setAttribute("data-dp-grain", GRAIN);
    var lab = document.getElementById("dpDateLabel");
    if (lab) lab.textContent = grainLabelText();
  })();

  // 四处触发统一走 scheduleRender，同一帧内只画一次。
  // 初始这次保持同步 render()：首屏必须立刻有内容，不能等到下一帧。
  render();
  // 规则加载完成后用统一口径重渲染（展示维度不变）
  if (window.RuleEngine) window.RuleEngine.onChange(scheduleRender);
  // 全量底表方向聚合加载后重渲染分方向表（合计改为全日总消耗）
  if (window.DirectionAgg) {
    window.DirectionAgg.onChange(scheduleRender);
    window.DirectionAgg.load().then(scheduleRender);
  }
  if (window.Cloud) {
    window.Cloud.bootstrap(onCloudChange).then(function (result) {
      scheduleRender();
      if (result && result.error) {
        showToast("数据加载失败：" + result.error + "。当前显示本机数据。", true);
      }
    });
  }
})();
