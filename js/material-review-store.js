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
     * 去重基准 CID 集合 —— 只由「飞书每日过审素材名单」构成：
     * 1) 飞书「每日新过审素材汇总」全量快照（定长 32 位 blob）
     * 2) 手动导入的历史过审素材（同样是飞书表导出，作为快照的补充）
     *
     * 不再并入「已入库每日名单滚动累积」。
     * 原因：素材被驳回后可以重新过审，同一个 CID 出现在后续日期的名单里是正常的。
     * 用滚动累积去重会把它当成重复行剔掉，导致新过审的素材凭空消失；
     * 而用户要的口径就是「拿飞书那份总名单对一遍」，多了反而错。
     *
     * 参数 excludeDate 保留只为兼容旧调用点，当前口径下不再需要排除自身：
     * 导入是整日覆盖（addData 直接替换该日期记录），不会自我累加。
     */
    getHistoryCids: function (excludeDate) { // eslint-disable-line no-unused-vars
      var set = Object.create(null);
      // 1) 实时基准（由 scripts/sync_feishu_review_history.py 从飞书汇总表拉取）
      //    这是唯一可信来源：静态快照停在 2026-11-25，之后新增的名单全不在里面，
      //    实测与飞书当前 1247 个 CID 交集为 0，等于去重失效。
      var live = window.MR_FEISHU_LIVE_CIDS;
      if (live && live.length) {
        for (var j = 0; j < live.length; j++) set[live[j]] = true;
        return set;
      }
      // 2) 回退：旧静态快照（仅在实时基准未加载时兜底）
      var blob = window.MR_FEISHU_HISTORY_BLOB || "";
      for (var i = 0; i + 32 <= blob.length; i += 32) {
        set[blob.substr(i, 32)] = true;
      }
      // 3) 手动导入的历史 CID（飞书表导出的补充）
      addRecordCids(set, getState().dates[HISTORY_KEY]);
      return set;
    },
    /** 当前去重基准是否来自实时飞书名单 */
    isLiveBase: function () {
      return !!(window.MR_FEISHU_LIVE_CIDS && window.MR_FEISHU_LIVE_CIDS.length);
    },
    /** 实时基准的更新时间与条数 */
    liveBaseInfo: function () {
      return {
        live: this.isLiveBase(),
        count: (window.MR_FEISHU_LIVE_CIDS || []).length,
        updatedAt: window.MR_FEISHU_LIVE_UPDATED || "",
      };
    },
    /** 飞书历史名单条数（静态快照） */
    feishuHistoryCount: function () {
      var blob = window.MR_FEISHU_HISTORY_BLOB || "";
      return Math.floor(blob.length / 32);
    },
    /** 当前去重基准总数（飞书快照 + 手动导入的飞书导出补充） */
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
    },
    /** 文件内自我重复：同一份表里同一个 CID 出现多行，只留第一行。
     *  飞书名单只会告诉我们「这个 CID 以前过审过」，管不了「这次表里重复贴了两遍」，
     *  所以这一层必须单独做，否则名单里会出现重复行。 */
    dedupeSelf: function (rows) {
      var seen = Object.create(null);
      var kept = [], removed = 0;
      (rows || []).forEach(function (r) {
        var key = normCid(r.cid);
        if (key && seen[key]) { removed++; return; }
        if (key) seen[key] = true;
        kept.push(r);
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
   * 从素材名里提取素材创建日（MMDD）。
   *
   * 为什么不能只认一种写法：素材名里的日期有四种格式，早期只匹配第一种，
   * 导致 780 条里有 315 条被误判成「没有日期」。
   *   ...-1209 (5)     空格+括号
   *   ...-1209-(5)     短横+括号
   *   ...-1209-3       短横+数字
   *   ...-1209         纯结尾
   *
   * 为什么必须取「最后一个」合法 MMDD：
   *   xb-LUNA_单曲-流行-剪辑制作-yay-恋曲1990-1209 (3)
   *   这里的 1990 是歌名「恋曲1990」的一部分，1209 才是日期。
   *   取第一个会得到 1990 年。
   *
   * @param {string} name 素材名称
   * @param {string} year 年份，默认取当前年（素材名只有月日）
   * @returns {string} YYYY-MM-DD，解析不到返回 ""
   */
  function dateFromName(name, year) {
    var s = String(name == null ? "" : name);
    var y = year || String(new Date().getFullYear());
    var last = "";

    /* 6 位格式：MMDDNN（如 113001 = 11月30日 第01条、120405 = 12月4日 第05条）。
       必须先匹配、并且能覆盖掉后面的 4 位匹配，否则 113001 会被切成
       1130（非法月）/ 3001（非法日）导致整条丢失。 */
    var re6 = /(?<![0-9])(\d{2})(\d{2})(\d{2})(?![0-9])/g;
    var m6;
    while ((m6 = re6.exec(s)) !== null) {
      var m6mm = parseInt(m6[1], 10), m6dd = parseInt(m6[2], 10);
      if (m6mm >= 1 && m6mm <= 12 && m6dd >= 1 && m6dd <= 31) {
        last = y + "-" + m6[1] + "-" + m6[2];
      }
    }
    if (last) return last;

    /* 4 位格式：MMDD，四种写法都覆盖
         ...-1209 (5)   /  ...-1209-(5)  /  ...-1209-3  /  ...-1209
       必须取最后一个合法值：恋曲1990-1209 里 1990 是歌名，1209 才是日期。 */
    var re4 = /(?<![0-9])(\d{2})(\d{2})(?![0-9])/g;
    var m;
    while ((m = re4.exec(s)) !== null) {
      var mm = parseInt(m[1], 10), dd = parseInt(m[2], 10);
      if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
        last = y + "-" + m[1] + "-" + m[2];
      }
    }
    return last;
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
      /* 两个日期含义完全不同，不能混用：
       *   key（桶名）      = 这批素材的「拉取/上传日」，用户选的那天。整份文件归入同一桶。
       *   row.reviewDate   = 素材自己的「创建时间」，来自素材名末尾的 MMDD。
       *
       * 2026-12-10 修正：原先 reviewDate 直接取 CSV 的「审核状态更新日期」列，
       * 而那一列每行都是同一个拉取日，表格里就变成一列全一样的 12-10。
       * 用户要的是「12-10 这一批里，各素材分别是哪天创建的」——所以才需要从名字解析。
       * 名称里解析不到时才回落到列值 / 拉取日。 */
      var rawDate = iDate !== -1 ? (cells[iDate] || "") : "";
      var colDate = normalizeDate(rawDate, "");
      if (!colDate && iDate !== -1 && norm(headers[iDate]) === norm("审核状态")) {
        colDate = dateFromStatus(rawDate);
      }
      // 素材创建日：优先名称解析，取不到才用列里的日期
      var nameDate = dateFromName(name, fallbackDate ? String(fallbackDate).slice(0, 4) : "");
      var date = nameDate || colDate || fallbackDate || "";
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
      /* 分桶只按「拉取日」，绝不按素材创建日拆开。
       * 用户的原话：「我今天拉出的是 12.10 新过审的素材，那就在 12.10 显示筛选出去重素材就行了，
       * 这批素材有些创建日期是前几天的」。整份文件就是一整批，混着几天创建的很正常。 */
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
