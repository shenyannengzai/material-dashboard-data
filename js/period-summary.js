/**
 * 周期数据汇总（周 / 月）
 * 页面 body[data-period] = "week" | "month"，共用本脚本。
 * 数据来自「每日 TOP20 追踪」（Store.material_daily）：按自然周（周一~周日）/自然月
 * 汇总各日消耗 dayTotal 与 TOP20 名单，计算周期消耗、环比、周期均日耗，
 * 并按素材方向 / 人员分组拆分名单消耗。
 */
(function () {
  var mode = document.body.getAttribute("data-period") === "month" ? "month" : "week";
  var isWeek = mode === "week";
  var unit = isWeek ? "周" : "月";
  var periodLabel = isWeek ? "自然周" : "自然月";

  var dateSelect = document.getElementById("periodDateSelect");
  var kpiEl = document.getElementById("periodKpi");
  var lastUpdated = document.getElementById("lastUpdated");
  var ruleExample = document.getElementById("ruleExample");
  var syncBadge = document.getElementById("syncBadge");
  var syncBadgeText = document.getElementById("syncBadgeText");
  var toastEl = document.getElementById("toast");
  var currentDate = null;
  var userPickedDate = false;
  var toastTimer = null;
  var dpModeAttr = dateSelect ? dateSelect.getAttribute("data-dp-mode") : "";
  var weekMode = dpModeAttr === "week";
  var monthMode = dpModeAttr === "month";
  var currentLabel = ""; // 标题中的周期标签：周/月模式显示周期范围
  var PALETTE = ["#2563eb", "#0d9488", "#d97706", "#7c3aed", "#db2777", "#0891b2", "#65a30d", "#4f46e5"];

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

  function pad(n) { return String(n).padStart(2, "0"); }
  function fmtDate(d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function parseDate(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ""));
    return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
  }
  function shiftDate(s, days) {
    var d = parseDate(s); if (!d) return "";
    d.setDate(d.getDate() + days); return fmtDate(d);
  }
  function shiftMonth(s, months) {
    var d = parseDate(s); if (!d) return "";
    d.setDate(1); d.setMonth(d.getMonth() + months); return fmtDate(d);
  }
  function wan(n) { return "¥" + ((Number(n) || 0) / 10000).toFixed(2) + "万"; }

  /** 周期起点：周=所在周一，月=所在月 1 日；作为周期唯一 key */
  function periodStart(dateStr) {
    if (isWeek) {
      var d = parseDate(dateStr); if (!d) return "";
      var dow = (d.getDay() + 6) % 7; // 周一=0
      d.setDate(d.getDate() - dow);
      return fmtDate(d);
    }
    return String(dateStr || "").slice(0, 7) + "-01";
  }

  /** 周期信息：起止日期、落入该周期的数据日期、上一周期的数据日期 */
  function periodInfo(dates, selected) {
    var key = periodStart(selected);
    if (!key) return null;
    var start = parseDate(key);
    var end = new Date(start);
    if (isWeek) end.setDate(end.getDate() + 6);
    else { end.setMonth(end.getMonth() + 1); end.setDate(0); }
    var inPeriod = dates.filter(function (d) { return periodStart(d) === key; });
    var prevKey = isWeek ? shiftDate(key, -7) : shiftMonth(key, -1);
    var prevDates = dates.filter(function (d) { return periodStart(d) === prevKey; });
    return { key: key, start: fmtDate(start), end: fmtDate(end), inPeriod: inPeriod, prevDates: prevDates };
  }

  function dayTotalOf(date) {
    var rec = window.Store && window.Store.getData(date);
    if (!rec || rec.dayTotal == null) return null;
    var v = Number(rec.dayTotal);
    return isNaN(v) ? null : v;
  }

  function sumDays(dates) {
    var sum = 0, n = 0;
    (dates || []).forEach(function (d) {
      var v = dayTotalOf(d);
      if (v == null) return;
      sum += v; n++;
    });
    return { total: sum, days: n, avg: n ? sum / n : null };
  }

  function rowsOf(dates) {
    var rows = [];
    (dates || []).forEach(function (d) {
      var rec = window.Store && window.Store.getData(d);
      if (rec && rec.rows) rows = rows.concat(rec.rows);
    });
    return rows;
  }

  function showToast(msg, isError) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.className = isError ? "toast error" : "toast";
    toastEl.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.hidden = true; }, 3600);
  }

  function deltaHtml(cur, prev, exact) {
    if (cur == null || prev == null) {
      return '<div class="kpi-value">—</div><div class="kpi-sub">上一' + unit + '消耗数据缺失，无法计算环比</div>';
    }
    var diff = cur - prev;
    var rate = prev !== 0 ? diff / prev : null;
    var cls = diff > 0 ? "ov-up" : (diff < 0 ? "ov-down" : "ov-flat");
    var sign = diff > 0 ? "+" : (diff < 0 ? "−" : "");
    var arrow = diff > 0 ? "↑" : (diff < 0 ? "↓" : "→");
    var rateText = rate == null ? "—" : (rate > 0 ? "+" : (rate < 0 ? "−" : "")) + (Math.abs(rate) * 100).toFixed(1) + "%";
    return '<div class="kpi-value ' + cls + '">' + sign + wan(Math.abs(diff)) + '</div>' +
      '<div class="ov-value-sub ' + cls + '">' + arrow + ' ' + rateText + '</div>' +
      '<div class="kpi-sub">上一' + unit + ' ' + window.Utils.compact(prev) + '</div>';
  }

  function kpiCard(opts) {
    return '<div class="kpi-card' + (opts.placeholder ? ' kpi-placeholder' : '') + '" style="--accent-color:' + opts.color + '">' +
      '<div class="kpi-label">' + opts.label + '</div>' +
      (opts.body || ('<div class="kpi-value">' + opts.value + '</div><div class="kpi-sub">' + opts.sub + '</div>')) +
      '</div>';
  }

  /**
   * 拆分口径统一由「取数规则引擎」提供，规则修改后实时重算。
   */
  function isGoldDirection(name) {
    if (window.RuleEngine && typeof window.RuleEngine.isGoldDirection === "function") {
      return window.RuleEngine.isGoldDirection(name);
    }
    var s = String(name == null ? "" : name);
    return s.indexOf("非金币") === -1 && s.indexOf("金币") !== -1;
  }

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
    var stats = defs.map(function (g, gi) { return { name: g.name, gi: gi, amount: 0, count: 0 }; });
    var other = { name: "其他", gi: -1, amount: 0, count: 0 };
    (rows || []).forEach(function (r) {
      var tokens = String(r["素材名称"] || "").split("-").map(function (t) { return t.trim().toLowerCase(); });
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

  function renderDirections(rows, dates) {
    var body = document.getElementById("directionBody");
    var title = document.getElementById("dirTitle");
    var subtitle = document.getElementById("dirSubtitle");
    if (!body) return;
    // 优先用所选周期内每日全量底表的方向聚合（合计=周期总消耗），回退 TOP20 口径
    var agg = window.DirectionAgg && dates && dates.length
      ? window.DirectionAgg.aggOfDates(dates) : null;
    var fullScope = !!agg;
    var stats = fullScope && window.RuleEngine && window.RuleEngine.statsFromAgg
      ? window.RuleEngine.statsFromAgg(agg) : directionStats(rows);
    var total = stats.reduce(function (a, x) { return a + x.amount; }, 0);
    var split = goldSplit(stats);
    if (title) title.textContent = "分方向数据 · " + (currentLabel || ((currentDate || "—") + " 所在" + unit));
    var scopeTip = fullScope && agg.missing && agg.missing.length
      ? "（" + agg.days + " 天有底表；" + agg.missing.join("、") + " 缺底表未计入）" : "";
    if (subtitle) subtitle.textContent = (fullScope
      ? "按所选" + unit + "内每日底表全部素材方向拆分消耗" + scopeTip + " · 共 " + stats.length + " 个方向 · 合计 " + window.Utils.compact(total)
      : "按所选" + unit + "内 TOP20 名单的素材方向拆分消耗 · 共 " + stats.length + " 个方向 · 合计 " + window.Utils.compact(total));
    if (!stats.length) {
      body.innerHTML = '<div class="empty-state"><strong>暂无方向数据</strong>该' + unit + '暂无名单数据，请先在「每日 TOP20 追踪」导入数据</div>';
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
    body.innerHTML =
      renderGoldSplit(split, total) +
      '<div class="card-body"><div class="chart-list">' + bars + '</div>' +
        (stats.length > 8 ? '<div class="kpi-dist-more">分布图仅展示消耗前 8 个方向，完整明细见下表</div>' : '') +
      '</div>' +
      '<div class="table-wrap"><table class="data-table">' +
        '<thead><tr><th class="rank-cell">排名</th><th>素材方向</th><th>类型</th><th class="spend-cell">消耗</th><th>占比</th><th>素材数</th></tr></thead>' +
        '<tbody>' + tableRows + '</tbody></table></div>' +
      '<div class="source-body" style="border-top:1px solid var(--border)">' +
        '<div class="source-row"><span class="source-label">金币消耗</span><span>' + window.Utils.money(split.gold.amount) + ' · ' + window.Utils.pct(total ? split.gold.amount / total : 0) + ' · ' + split.gold.count + ' 条素材</span></div>' +
        '<div class="source-row"><span class="source-label">非金币消耗</span><span>' + window.Utils.money(split.nongold.amount) + ' · ' + window.Utils.pct(total ? split.nongold.amount / total : 0) + ' · ' + split.nongold.count + ' 条素材</span></div>' +
        '<div class="source-row"><span class="source-label">' + (fullScope ? '所选' + unit + '合计' : 'TOP20 合计') + '</span><span>' + window.Utils.money(total) + ' · ' + (fullScope ? (agg.count || 0) : rows.length) + ' 条素材' + (fullScope ? '（' + agg.days + ' 天底表全量，非仅 TOP20）' : '') + '</span></div>' +
      '</div>';
  }

  /** 合并多天的 groupAgg 为一个（周/月维度） */
  function mergeGroupAgg(dates) {
    var merged = { byCode: {}, director: {}, other: { amount: 0, count: 0 }, total: 0, records: 0 };
    var hasAny = false;
    (dates || []).forEach(function (d) {
      var rec = window.Store && window.Store.getData(d);
      var agg = rec && rec.groupAgg;
      if (!agg) return;
      hasAny = true;
      Object.keys(agg.byCode || {}).forEach(function (c) {
        if (!merged.byCode[c]) merged.byCode[c] = { amount: 0, count: 0 };
        merged.byCode[c].amount += agg.byCode[c].amount;
        merged.byCode[c].count += agg.byCode[c].count;
      });
      Object.keys(agg.director || {}).forEach(function (c) {
        if (!merged.director[c]) merged.director[c] = { amount: 0, count: 0 };
        merged.director[c].amount += agg.director[c].amount;
        merged.director[c].count += agg.director[c].count;
      });
      merged.other.amount += agg.other ? agg.other.amount : 0;
      merged.other.count += agg.other ? agg.other.count : 0;
      merged.total += agg.total || 0;
      merged.records += agg.records || 0;
    });
    // 若该周期没有任何一天带 groupAgg（历史数据），返回 null 让调用方降级
    return hasAny ? merged : null;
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

  function renderGroups(rows, dates) {
    var body = document.getElementById("groupBody");
    var title = document.getElementById("grpTitle");
    var subtitle = document.getElementById("grpSubtitle");
    if (!body) return;
    var agg = dates ? mergeGroupAgg(dates) : null;
    var stats, memberInfo;
    if (agg) {
      stats = groupStatsFromAgg(agg);
      memberInfo = memberStatsFromAgg(agg);
    } else {
      stats = groupStats(rows);
      memberInfo = memberStats(rows);
    }
    var total = stats.reduce(function (a, x) { return a + x.amount; }, 0);
    if (title) title.textContent = "分组数据 · " + (currentLabel || ((currentDate || "—") + " 所在" + unit));
    if (subtitle) subtitle.textContent = "基于所选周期底表全部素材拆分 · 小组消耗 = 组长 + 后期 · 编导不计入组总 · 合计 " + window.Utils.compact(total);
    if (!stats.some(function (x) { return x.count > 0; })) {
      body.innerHTML = '<div class="empty-state"><strong>暂无分组数据</strong>该' + unit + '暂无 TOP20 名单，请先在「每日 TOP20 追踪」导入数据</div>';
      return;
    }
    var max = stats[0].amount || 1;
    var bars = stats.map(function (it, i) {
      return '<div class="chart-row">' +
        '<div class="chart-label" title="' + window.Utils.escapeHtml(it.name) + '">' + window.Utils.escapeHtml(it.name) + '</div>' +
        '<div class="chart-track"><div class="chart-fill" style="width:' + (it.amount / max * 100).toFixed(1) + '%;background:' + PALETTE[i % PALETTE.length] + '"></div></div>' +
        '<div class="chart-meta">' + wan(it.amount) + ' · ' + window.Utils.pct(total ? it.amount / total : 0) + '</div>' +
        '</div>';
    }).join('');
    var tableRows = [];
    stats.forEach(function (it) {
      tableRows.push('<tr class="group-head">' +
        '<td colspan="6"><span class="tag">' + window.Utils.escapeHtml(it.name) + '</span></td>' +
        '</tr>');

      if (it.gi < 0) {
        tableRows.push('<tr class="group-subrow">' +
          '<td class="sub-indent">└</td>' +
          '<td class="member-name-cell">未归属后期/组长</td>' +
          '<td><span class="role-tag">未命中代号</span></td>' +
          '<td class="member-spend-cell">' + window.Utils.money(it.amount) + '</td>' +
          '<td>' + window.Utils.pct(total ? it.amount / total : 0) + '</td>' +
          '<td>' + it.count + '</td></tr>');
        return;
      }

      var g = memberInfo.groups[it.gi];
      var counted = g.members.filter(function (m) { return m.counted; }).sort(function (a, b) { return b.amount - a.amount; });
      var directors = g.members.filter(function (m) { return !m.counted; }).sort(function (a, b) { return b.amount - a.amount; });
      counted.concat(directors).forEach(function (m) {
        tableRows.push('<tr class="group-subrow">' +
          '<td class="sub-indent">└</td>' +
          '<td class="member-name-cell">' + window.Utils.escapeHtml(m.name) + '</td>' +
          '<td><span class="' + (m.counted ? "role-tag" : "role-tag role-director") + '">' +
            m.role + (m.counted ? " · 计入组总" : " · 不计入组总") + '</span></td>' +
          '<td class="member-spend-cell">' + window.Utils.money(m.amount) + '</td>' +
          '<td>' + (m.counted ? window.Utils.pct(it.amount ? m.amount / it.amount : 0) : "—") + '</td>' +
          '<td>' + m.count + '</td>' +
          '</tr>');
      });
    });
    body.innerHTML =
      '<div class="card-body"><div class="chart-list">' + bars + '</div></div>' +
      '<div class="table-wrap"><table class="data-table">' +
        '<thead><tr><th>小组</th><th>成员名称</th><th>角色</th><th class="spend-cell">消耗</th><th>组内占比</th><th>素材数</th></tr></thead>' +
        '<tbody>' + tableRows.join('') + '</tbody></table></div>' +
      '<div class="source-body" style="border-top:1px solid var(--border)">' +
        '<div class="source-row"><span class="source-label">口径说明</span><span>基于所选周期内每日导入底表的全部素材拆分（非仅 TOP20）；组内占比以本组组长+后期消耗为分母；编导消耗单独展示、不计入组总（占比列显示—），成员行不可直接相加</span></div>' +
      '</div>';
  }

  function renderEmpty() {
    kpiEl.innerHTML =
      kpiCard({ label: "汽水音乐消耗（" + unit + "）", color: "#2563eb", value: "—", sub: "请先在「每日 TOP20 追踪」导入数据" }) +
      kpiCard({ label: "较上一" + unit, color: "#0d9488", value: "—", sub: "暂无可对比数据" }) +
      kpiCard({ label: unit + "均日耗", color: "#0891b2", value: "—", sub: unit + "已刷新总消耗 ÷ 已刷新天数" }) +
      kpiCard({ label: "大盘消耗", color: "#d97706", value: "—", sub: "暂未接入", placeholder: true }) +
      kpiCard({ label: "渗透率", color: "#7c3aed", value: "—", sub: "汽水音乐消耗 ÷ 大盘消耗", placeholder: true });
    lastUpdated.textContent = "—";
    ruleExample.textContent = "按" + periodLabel + "汇总，最新可查 t-2 日消耗。";
    dateSelect.value = "";
    dateSelect.removeAttribute("min");
    dateSelect.removeAttribute("max");
    renderDirections([]);
    renderGroups([]);
  }

  function render() {
    var dates = window.Store ? window.Store.getDates() : [];
    if (!dates.length) { renderEmpty(); return; }
    if (!userPickedDate) currentDate = dates[0];
    else if (!currentDate || dates.indexOf(currentDate) === -1) {
      // 周/月模式下锚点是周一或月初，锚点本身可能无数据；只要该周期内有数据即可
      if (!((weekMode || monthMode) && periodInfo(dates, currentDate).inPeriod.length)) currentDate = dates[0];
    }

    dateSelect.min = dates[dates.length - 1];
    dateSelect.max = dates[0];
    dateSelect.value = (weekMode || monthMode) ? periodStart(currentDate) : currentDate;

    var info = periodInfo(dates, currentDate);
    if (weekMode || monthMode) currentLabel = info.start + " ~ " + info.end;
    var cur = sumDays(info.inPeriod);
    var prev = sumDays(info.prevDates);

    var spendBody =
      '<div class="kpi-value">' + (cur.days ? window.Utils.compact(cur.total) : "—") + '</div>' +
      '<div class="kpi-sub">' + (cur.days ? window.Utils.money(cur.total) : "该" + unit + "暂无消耗数据") +
        '<span class="ov-asof">' + info.start + ' ~ ' + info.end + '</span></div>';
    var avgBody = cur.avg != null
      ? '<div class="kpi-value">' + window.Utils.compact(cur.avg) + '</div><div class="kpi-sub">已刷新 ' + cur.days + ' 天 · 合计 ' + window.Utils.compact(cur.total) + '</div>'
      : '<div class="kpi-value">—</div><div class="kpi-sub">本' + unit + '暂无已刷新数据</div>';

    kpiEl.innerHTML =
      kpiCard({ label: "汽水音乐消耗（本" + unit + "）", color: "#2563eb", body: spendBody }) +
      kpiCard({ label: "较上一" + unit, color: "#0d9488", body: deltaHtml(cur.days ? cur.total : null, prev.days ? prev.total : null, true) }) +
      kpiCard({ label: unit + "均日耗", color: "#0891b2", body: avgBody }) +
      kpiCard({ label: "大盘消耗", color: "#d97706", value: "—", sub: "保留位置，暂不取数", placeholder: true }) +
      kpiCard({ label: "渗透率", color: "#7c3aed", value: "—", sub: "汽水音乐消耗 ÷ 大盘消耗", placeholder: true });

    var rec = window.Store.getData(currentDate);
    lastUpdated.textContent = "数据更新：" + (rec && rec.updatedAt || "—") + " · " + (rec && rec.source || "—");
    var sampleStart = shiftDate(info.end, -179);
    var endObj = parseDate(info.end);
    var fullDays = weekMode ? 7 : new Date(endObj.getFullYear(), endObj.getMonth() + 1, 0).getDate();
    var partialTip = ((weekMode || monthMode) && cur.days > 0 && cur.days < fullDays)
      ? "；当" + unit + "未满 " + fullDays + " 天，按截至目前已刷新的 " + cur.days + " 天数据计算" : "";
    ruleExample.textContent = "以 " + currentDate + " 为例：所在" + periodLabel + " " + info.start + " ~ " + info.end +
      "，统计 " + sampleStart + " 至 " + info.end + " 上传的素材在该" + unit + "的消耗" + partialTip + "。";

    var rows = rowsOf(info.inPeriod);
    renderDirections(rows, info.inPeriod);
    renderGroups(rows, info.inPeriod);
  }

  if (dateSelect) {
    dateSelect.addEventListener("change", function () {
      var selected = this.value;
      if (!selected) {
        this.value = (weekMode || monthMode) ? periodStart(currentDate || "") : (currentDate || "");
        return;
      }
      if (weekMode || monthMode) {
        // 选中值为该周周一 / 该月 1 号，校验该周期是否至少有一天数据（含未满的当期）
        var info = window.Store ? periodInfo(window.Store.getDates(), selected) : null;
        if (!info || !info.inPeriod.length) {
          showToast("该" + unit + "暂无数据，请选择已有数据的" + unit, true);
          this.value = currentDate ? periodStart(currentDate) : "";
          return;
        }
      } else if (window.Store && window.Store.getDates().indexOf(selected) === -1) {
        showToast("该日期暂无数据，请选择已有数据的日期", true);
        this.value = currentDate || "";
        return;
      }
      userPickedDate = true;
      currentDate = selected;
      render();
    });
  }

  Array.prototype.forEach.call(document.querySelectorAll(".ov-tabs .tab[data-ov-tab]"), function (tab) {
    tab.addEventListener("click", function () {
      var active = this.getAttribute("data-ov-tab");
      Array.prototype.forEach.call(document.querySelectorAll(".ov-tabs .tab[data-ov-tab]"), function (t) {
        var on = t === tab;
        t.classList.toggle("tab-active", on);
        t.setAttribute("aria-selected", on ? "true" : "false");
      });
      Array.prototype.forEach.call(document.querySelectorAll(".tab-content[data-ov-panel]"), function (p) {
        p.hidden = p.getAttribute("data-ov-panel") !== active;
      });
    });
  });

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
  // 全量底表方向聚合加载后重渲染分方向表（合计改为所选周期总消耗）
  if (window.DirectionAgg) {
    window.DirectionAgg.onChange(render);
    window.DirectionAgg.load().then(function () { render(); });
  }
  if (window.Cloud) {
    window.Cloud.bootstrap(onCloudChange).then(function (result) {
      render();
      if (result && result.error) showToast("数据加载失败：" + result.error + "。当前显示本机数据。", true);
    });
  }
})();
