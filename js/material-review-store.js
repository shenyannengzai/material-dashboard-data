/** 每日新过审素材：本地存储 + 历史去重逻辑 */
window.MRStore = (function () {
  var KEY = "mogong_material_review_v1";
  var HISTORY_KEY = "__history__"; // 历史过审素材保留键（同表存储，一并同步云端）
  var MR_DEDUP_VERSION_KEY = "mogong_mr_dedup_version_v1";

  /** 规范化 CID：小写、去非 hex、取前 32 位，与飞书历史名单口径一致 */
  function normCid(cid) {
    return String(cid == null ? "" : cid).toLowerCase().replace(/[^0-9a-f]/g, "").substr(0, 32);
  }
  var canUseStorage = true;
  try {
    localStorage.setItem("__mr_probe__", "1");
    localStorage.removeItem("__mr_probe__");
  } catch (e) { canUseStorage = false; }

  function initialState() {
    var state = { version: 1, dates: {}, historyKey: HISTORY_KEY };
    var groups = window.MR_SEED_GROUPS || {};
    var src = window.MR_SEED_SOURCE || "初始导入";
    Object.keys(groups).forEach(function (d) {
      var rows = groups[d] || [];
      state.dates[d] = {
        rows: rows,
        source: src + "（按审核状态更新日期分组）",
        updatedAt: window.Utils.nowStamp(),
        keptCount: rows.length,
        removedCount: 0
      };
    });
    // 历史过审素材集合：初始为空，由页面上传入口导入（飞书表需登录无法直读）
    state.dates[HISTORY_KEY] = {
      rows: (window.MR_HISTORY_ROWS || []).slice(),
      source: "历史过审素材（飞书表导出）",
      updatedAt: window.Utils.nowStamp()
    };
    return state;
  }

  var state = null;
  var changeHandler = null;
  function emitChange(type, key) {
    if (typeof changeHandler === "function") {
      try { changeHandler(type, key); } catch (e) { /* 同步钩子异常不影响本地写入 */ }
    }
  }

  /**
   * 把一个日期记录的 CID 并入去重集合。
   * 兼容两种形态：完整明细（逐条 r.cid）与云端压缩统计（定长 32 位 cids 串）。
   */
  function addRecordCids(set, rec) {
    if (!rec) return;
    if (window.StatsCompact && window.StatsCompact.isCompact(rec)) {
      var blob = window.StatsCompact.statsOf(rec, "review").cids || "";
      for (var i = 0; i + 32 <= blob.length; i += 32) set[blob.substr(i, 32)] = true;
      return;
    }
    (((rec || {}).rows) || []).forEach(function (r) {
      if (r && r.cid) {
        var k = normCid(r.cid);
        if (k) set[k] = true;
      }
    });
  }
  function getState() {
    if (state) return state;
    if (canUseStorage) {
      try {
        var raw = localStorage.getItem(KEY);
        if (raw) {
          var parsed = JSON.parse(raw);
          if (parsed && parsed.dates && Object.keys(parsed.dates).length) {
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
    HISTORY_KEY: HISTORY_KEY,
    // 返回正常日期（排除历史保留键），按日期倒序
    getDates: function () {
      return Object.keys(getState().dates).filter(function (d) { return d !== HISTORY_KEY; })
        .sort(function (a, b) { return b.localeCompare(a); });
    },
    getAllDates: function () {
      return Object.keys(getState().dates).sort(function (a, b) { return b.localeCompare(a); });
    },
    getData: function (date) { return getState().dates[date] || null; },
    hasDate: function (date) { return !!getState().dates[date]; },
    addData: function (date, record) { getState().dates[date] = record; persist(); emitChange("add", date); },
    removeData: function (date) { delete getState().dates[date]; persist(); emitChange("remove", date); },
    replaceAll: function (dates) { getState().dates = dates || {}; persist(); }, // 云端拉取调用，不回推
    getAll: function () { return getState().dates; },
    setChangeHandler: function (fn) { changeHandler = typeof fn === "function" ? fn : null; },

    /**
     * 历史过审素材 CID 集合（用于去重），三部分组成：
     * 1) 飞书「每日新过审素材汇总」全量快照
     * 2) 手动导入的历史
     * 3) 滚动累积：所有已入库日期的新过审名单（当日名单导入后自动并入，后续导入据此迭代）
     * @param {string} excludeDate 当前正在导入的日期——排除它自身，避免覆盖导入时自我去重
     */
    getHistoryCids: function (excludeDate) {
      var set = Object.create(null);
      // 1) 飞书汇总分表的全量历史 CID（定长 32 位 blob）
      var blob = window.MR_FEISHU_HISTORY_BLOB || "";
      for (var i = 0; i + 32 <= blob.length; i += 32) {
        set[blob.substr(i, 32)] = true;
      }
      // 2) 手动导入的历史 CID（补充飞书表之外的素材）
      var rec = getState().dates[HISTORY_KEY];
      addRecordCids(set, rec);
      // 3) 滚动累积：已入库的每日新过审名单，作为后续导入的去重基准
      Object.keys(getState().dates).forEach(function (d) {
        if (d === HISTORY_KEY || (excludeDate && d === excludeDate)) return;
        addRecordCids(set, getState().dates[d]);
      });
      return set;
    },
    /** 飞书历史名单条数（静态快照） */
    feishuHistoryCount: function () {
      var blob = window.MR_FEISHU_HISTORY_BLOB || "";
      return Math.floor(blob.length / 32);
    },
    /** 当前去重基准总数（飞书快照 + 手动历史 + 已入库每日名单滚动累积） */
    dedupBaseCount: function () {
      return Object.keys(this.getHistoryCids()).length;
    },
    getHistoryRecord: function () { return getState().dates[HISTORY_KEY] || { rows: [] }; },
    historyCount: function () { return Object.keys(this.getHistoryCids()).length; },

    /** 历史名单版本标记：用于判断是否需要用最新飞书名单重算去重 */
    getDedupVersion: function () {
      if (!canUseStorage) return "";
      try { return localStorage.getItem(MR_DEDUP_VERSION_KEY) || ""; } catch (e) { return ""; }
    },
    setDedupVersion: function (v) {
      if (!canUseStorage) return;
      try { localStorage.setItem(MR_DEDUP_VERSION_KEY, v || ""); } catch (e) { /* 容量不足忽略 */ }
    },

    /** 规范化 CID：小写、去非 hex、取前 32 位，与飞书历史名单口径一致 */
    normCid: normCid,
    /** 用历史 CID 集合过滤素材行，返回 { rows, removedCount } */
    excludeHistory: function (rows, historySet) {
      var kept = [], removed = 0;
      (rows || []).forEach(function (r) {
        var key = normCid(r.cid);
        if (key && historySet[key]) removed++;
        else kept.push(r);
      });
      return { rows: kept, removedCount: removed };
    }
  };
})();

/** 新过审素材 CSV / TSV 解析：提取审核状态更新日期、素材CID、素材名称、素材方向 */
window.MRDataParser = (function () {
  var DATE_KEYS = ["审核状态更新日期", "审核状态", "过审时间", "审核时间", "数据统计时间", "日期"];
  var CID_KEYS = ["素材cid", "cid", "素材id"];
  var NAME_KEYS = ["素材名称", "文件名", "素材名", "名称"];
  var DIR_KEYS = ["素材方向", "方向"];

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
  /** 从审核状态单元格里提取最新 approved 日期（如 luna_CN_zh_uc_approved_2026-11-24 20:23:44） */
  function dateFromStatus(value) {
    var ds = String(value == null ? "" : value).match(/approved_(\d{4}-\d{2}-\d{2})/g) || [];
    var dates = ds.map(function (x) { var m = x.match(/(\d{4}-\d{2}-\d{2})/); return m ? m[1] : ""; }).filter(Boolean);
    return dates.length ? dates.sort().pop() : "";
  }

  /**
   * 解析文本，返回 { ok, error, dates, groups, totalRows, mode }
   * mode: 'new'（新过审素材，按审核日期分桶）| 'history'（历史素材，单一列表）
   */
  function build(text, fallbackDate, mode) {
    var src = String(text || "").replace(/^\uFEFF/, "");
    var firstLine = src.split("\n")[0] || "";
    if (firstLine.indexOf("\t") !== -1 && firstLine.indexOf(",") === -1) {
      src = src.replace(/\t/g, ",");
    }
    var table = window.DataParser.parseCSV(src);
    if (table.length < 2) return { ok: false, error: "未识别到有效数据行，请确认包含表头及数据内容" };

    var headers = table[0];
    var iDate = findKey(headers, DATE_KEYS);
    var iCid = findKey(headers, CID_KEYS);
    var iName = findKey(headers, NAME_KEYS);
    var iDir = findKey(headers, DIR_KEYS);
    if (iCid === -1 || iName === -1) {
      return { ok: false, error: "表头识别失败：需包含「素材CID」与「素材名称」两列，日期可用「审核状态更新日期」或「审核状态」" };
    }

    var buckets = {};
    var dates = {};
    var totalRows = 0;
    for (var r = 1; r < table.length; r++) {
      var cells = table[r];
      var name = (cells[iName] || "").trim();
      var cid = (cells[iCid] || "").trim();
      if (!name && !cid) continue;
      totalRows++;
      // 日期优先取独立的日期列；若是审核状态列则从里面提取 approved 日期
      var rawDate = iDate !== -1 ? (cells[iDate] || "") : "";
      var date = normalizeDate(rawDate, "");
      if (!date && iDate !== -1 && norm(headers[iDate]) === norm("审核状态")) {
        date = dateFromStatus(rawDate);
      }
      if (!date && mode !== "history") date = fallbackDate || "";
      if (!date) date = fallbackDate || "2026-11-25";

      var row = {
        reviewDate: date,
        cid: cid,
        name: name,
        direction: window.Utils.cleanDirection(
          iDir !== -1 && (cells[iDir] || "").trim()
            ? (cells[iDir] || "").trim()
            : window.Utils.directionFromName(name))
      };
      // 新过审素材：整份导入文件统一归入用户选择的上传日期（fallbackDate），
      // 不按文件内审核状态日期拆分；原始审核日期仍保留在 row.reviewDate 供名单维度展示。
      var key = mode === "history" ? "__history__" : (fallbackDate || date || "2026-11-25");
      if (!buckets[key]) { buckets[key] = []; dates[key] = true; }
      buckets[key].push(row);
    }
    if (!totalRows) return { ok: false, error: "没有解析到有效素材行，请检查数据内容" };

    var groups = {};
    Object.keys(buckets).forEach(function (k) {
      groups[k] = {
        rows: buckets[k],
        source: mode === "history" ? "历史过审素材（飞书表导出）" : "新过审素材导入",
        updatedAt: window.Utils.nowStamp(),
        keptCount: buckets[k].length,
        removedCount: 0
      };
    });
    return {
      ok: true,
      dates: Object.keys(dates).sort(),
      groups: groups,
      totalRows: totalRows,
      mode: mode
    };
  }

  return { build: build, normalizeDate: normalizeDate, dateFromStatus: dateFromStatus };
})();
