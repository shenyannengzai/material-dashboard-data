/** 双周看板：本地存储与 CSV 合并筛选解析 */
window.BWStore = (function () {
  var KEY = "mogong_biweekly_dashboard_v1";
  var canUseStorage = true;
  try {
    localStorage.setItem("__bw_probe__", "1");
    localStorage.removeItem("__bw_probe__");
  } catch (e) { canUseStorage = false; }

  function initialState() {
    var rows = (window.BW_SEED_ROWS || []).slice();
    var meta = window.BW_SEED_META || {};
    var total = meta.total != null ? meta.total : rows.reduce(function (a, r) { return a + (Number(r["消耗"]) || 0); }, 0);
    var state = { version: 1, periods: {} };
    state.periods[meta.period || "2026-11-22"] = {
      rows: rows,
      total: total,
      materialCount: meta.materialCount != null ? meta.materialCount : rows.length,
      threshold: meta.threshold != null ? meta.threshold : 2000,
      dateRange: meta.dateRange || "2026-11-22",
      creationRange: meta.creationRange || "",
      source: meta.source || "初始导入",
      updatedAt: meta.updatedAt || window.Utils.nowStamp()
    };
    return state;
  }

  var state = null;
  var changeHandler = null; // 数据变更钩子：由 Cloud 注册，实现写入即同步
  function emitChange(type, key) {
    if (typeof changeHandler === "function") {
      try { changeHandler(type, key); } catch (e) { /* 同步钩子异常不影响本地写入 */ }
    }
  }
  function getState() {
    if (state) return state;
    if (canUseStorage) {
      try {
        var raw = localStorage.getItem(KEY);
        if (raw) {
          var parsed = JSON.parse(raw);
          if (parsed && parsed.periods && Object.keys(parsed.periods).length) {
            state = parsed;
            return state;
          }
        }
      } catch (e) { /* 数据损坏时回退初始数据 */ }
    }
    state = initialState();
    persist();
    return state;
  }

  function persist() {
    if (canUseStorage) {
      try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* 容量不足仅保留内存态 */ }
    }
  }

  return {
    getPeriods: function () {
      return Object.keys(getState().periods).sort(function (a, b) { return b.localeCompare(a); });
    },
    getData: function (period) { return getState().periods[period] || null; },
    hasPeriod: function (period) { return !!getState().periods[period]; },

    /**
     * 双周数据的口径决定日期筛选是**单日**维度：
     * 每一期统计的是「近双周上传的素材，在该期起止日内的消耗」，
     * 所以用户想看某天的情况，就是问「这一天落在哪一期里」。
     *
     * 一期的起止日从 record.dateRange（如 2026-11-06~2026-11-25）解析，
     * 拿不到再退回键名本身（键名既可能是单日 "2026-11-22" 也可能是区间串）。
     */
    rangeOf: function (period) {
      var rec = this.getData(period);
      var r = (rec && rec.dateRange) || period || "";
      return String(r);
    },

    /** 某期覆盖的起止日 → {start, end}；单日则 start===end */
    boundsOf: function (period) {
      var m = String(this.rangeOf(period)).match(
        /(\d{4}-\d{2}-\d{2})\s*[~～]\s*(\d{4}-\d{2}-\d{2})/);
      if (m) return { start: m[1], end: m[2] };
      var one = String(this.rangeOf(period)).match(/(\d{4}-\d{2}-\d{2})/);
      return one ? { start: one[1], end: one[1] } : null;
    },

    /**
     * 把某一天映射回覆盖它的那一期（日期筛选的核心）。
     * 优先精确命中同一天；否则找 start<=day<=end 的那一期；
     * 多期重叠时取起止最窄的一条（更贴合该日）。
     */
    periodForDate: function (day) {
      var d = String(day || "").slice(0, 10);
      if (!d) return null;
      var periods = this.getPeriods();
      if (!periods.length) return null;
      if (this.hasPeriod(d)) return d;

      var hit = null, width = Infinity;
      for (var i = 0; i < periods.length; i++) {
        var b = this.boundsOf(periods[i]);
        if (!b) continue;
        if (d >= b.start && d <= b.end) {
          var w = new Date(b.end) - new Date(b.start);
          if (w < width) { width = w; hit = periods[i]; }
        }
      }
      if (hit) return hit;

      // 落在所有期之外：退回「起止日离该天最近」的一期，避免面板整片禁用
      var near = null, best = Infinity;
      for (var j = 0; j < periods.length; j++) {
        var bb = this.boundsOf(periods[j]);
        if (!bb) continue;
        var dist = d < bb.start
          ? new Date(bb.start) - new Date(d)
          : (d > bb.end ? new Date(d) - new Date(bb.end) : 0);
        if (dist < best) { best = dist; near = periods[j]; }
      }
      return near;
    },

    addData: function (period, record) { getState().periods[period] = record; persist(); emitChange("add", period); },
    removeData: function (period) { delete getState().periods[period]; persist(); emitChange("remove", period); },
    replaceAll: function (periods) { getState().periods = periods || {}; persist(); }, // 云端拉取调用，不回推
    getAll: function () { return getState().periods; },
    setChangeHandler: function (fn) { changeHandler = typeof fn === "function" ? fn : null; }
  };
})();

window.BWDataParser = (function () {
  var DATE_KEYS = ["消耗日期", "数据统计时间", "数据拉取时间", "墨攻数据拉取时间", "统计时间", "日期"];
  var CID_KEYS = ["素材cid", "cid", "素材id"];
  var NAME_KEYS = ["素材名称", "素材名", "名称"];
  var SPEND_KEYS = ["消耗", "消耗金额", "花费", "cost", "spend"];
  var DIR_KEYS = ["素材方向", "方向"];
  var CREATE_KEYS = ["素材创建时间", "创建时间"];

  function norm(s) { return String(s == null ? "" : s).replace(/[\s_\-]/g, "").toLowerCase(); }

  function findKey(headers, aliases) {
    var normalized = headers.map(norm);
    for (var i = 0; i < aliases.length; i++) {
      var idx = normalized.indexOf(norm(aliases[i]));
      if (idx !== -1) return idx;
    }
    return -1;
  }

  function normalizeDate(value, fallback) {
    var s = String(value == null ? "" : value).trim().replace(/\//g, "-");
    var m = s.match(/(\d{4}-\d{2}-\d{2})/);
    if (m) return m[1];
    return fallback || "";
  }

  /**
   * 合并筛选：按素材 CID 汇总跨日期消耗，筛出 >= threshold 的素材。
   * 返回 { ok, error, period, record, matchedRows, totalRows }
   */
  function build(text, fallbackDate, threshold) {
    var src = String(text || "").replace(/^\uFEFF/, "");
    var firstLine = src.split("\n")[0] || "";
    if (firstLine.indexOf("\t") !== -1 && firstLine.indexOf(",") === -1) {
      src = src.replace(/\t/g, ",");
    }
    var table = window.DataParser.parseCSV(src);
    if (table.length < 2) return { ok: false, error: "未识别到有效数据行，请确认包含表头及数据内容" };

    var headers = table[0];
    var iDate = findKey(headers, DATE_KEYS);
    var iCreate = findKey(headers, CREATE_KEYS);
    var iCid = findKey(headers, CID_KEYS);
    var iName = findKey(headers, NAME_KEYS);
    var iSpend = findKey(headers, SPEND_KEYS);
    var iDir = findKey(headers, DIR_KEYS);

    if (iCid === -1 || iName === -1 || iSpend === -1) {
      return { ok: false, error: "表头识别失败：需包含「素材CID」「素材名称」「消耗」三列，日期列可用「消耗日期」或「数据统计时间」" };
    }

    var min = Number(threshold);
    if (!isFinite(min) || min < 0) min = 2000;

    var all = [];
    for (var r = 1; r < table.length; r++) {
      var cells = table[r];
      var name = (cells[iName] || "").trim();
      var cid = (cells[iCid] || "").trim();
      if (!name && !cid) continue;
      var spend = window.DataParser.toNumber(cells[iSpend]);
      var date = normalizeDate(iDate !== -1 ? cells[iDate] : "", fallbackDate);
      if (!date) continue;
      all.push({
        date: date,
        creation: iCreate !== -1 ? normalizeDate(cells[iCreate], "") : "",
        cid: cid,
        name: name,
        spend: spend,
        direction: window.Utils.cleanDirection(
          iDir !== -1 && (cells[iDir] || "").trim()
            ? (cells[iDir] || "").trim()
            : window.Utils.directionFromName(name))
      });
    }

    // 先按素材 CID 合并跨日期消耗，再按合计筛选阈值
    var merged = {};
    all.forEach(function (h) {
      var key = h.cid || h.name;
      if (!merged[key]) {
        merged[key] = { cid: h.cid, name: h.name, spend: 0, direction: h.direction, dates: {}, creations: {}, sourceRows: 0 };
      }
      var m = merged[key];
      m.spend += h.spend;
      m.dates[h.date] = true;
      m.sourceRows++;
      if (h.creation) m.creations[h.creation] = true;
    });

    var qualified = Object.keys(merged).filter(function (k) { return merged[k].spend >= min; });
    if (!qualified.length) {
      return { ok: false, error: "合并后没有消耗 ≥ " + window.Utils.money(min) + " 的素材，请检查阈值或数据内容" };
    }

    var dates = {}, creations = {}, matchedRows = 0;
    qualified.forEach(function (k) {
      var m = merged[k];
      matchedRows += m.sourceRows;
      Object.keys(m.dates).forEach(function (d) { dates[d] = true; });
      Object.keys(m.creations).forEach(function (d) { creations[d] = true; });
    });

    var dateList = Object.keys(dates).sort();
    var creationList = Object.keys(creations).sort();
    var dateRange = dateList.length === 1 ? dateList[0] : dateList[0] + "~" + dateList[dateList.length - 1];
    var creationRange = creationList.length
      ? (creationList.length === 1 ? creationList[0] : creationList[0] + " ~ " + creationList[creationList.length - 1])
      : "";
    var rows = qualified.map(function (k) {
      var m = merged[k];
      return {
        "消耗日期": dateRange,
        "素材cid": m.cid,
        "素材名称": m.name,
        "消耗": Math.round(m.spend * 100) / 100,
        "素材方向": m.direction || "未分类"
      };
    }).sort(function (a, b) { return b["消耗"] - a["消耗"]; });

    var total = Math.round(rows.reduce(function (a, r) { return a + r["消耗"]; }, 0) * 100) / 100;
    return {
      ok: true,
      period: dateRange,
      matchedRows: matchedRows,
      totalRows: table.length - 1,
      record: {
        rows: rows,
        total: total,
        materialCount: rows.length,
        threshold: min,
        dateRange: dateRange,
        creationRange: creationRange,
        source: "CSV 合并筛选导入（≥" + window.Utils.money(min) + "）",
        updatedAt: window.Utils.nowStamp()
      }
    };
  }

  return { build: build, normalizeDate: normalizeDate };
})();
