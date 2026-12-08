/** 通用工具 */
window.Utils = (function () {
  function money(n) {
    const v = Number(n) || 0;
    return "¥" + v.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function compact(n) {
    const v = Number(n) || 0;
    if (v >= 10000) return "¥" + (v / 10000).toFixed(2) + "万";
    return money(v);
  }
  function pct(n) { return ((Number(n) || 0) * 100).toFixed(1) + "%"; }
  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function directionFromName(name) {
    const parts = String(name || "").split("-");
    return (parts.length > 1 ? parts[1] : parts[0] || "未分类").trim() || "未分类";
  }
  /** 展示用：保留完整方向名（含 LUNA_ 前缀），与原表素材方向定义一致 */
  function cleanDirection(d) {
    return String(d == null ? "" : d).trim() || "未分类";
  }
  function nowStamp() {
    const d = new Date();
    const p = function (n) { return String(n).padStart(2, "0"); };
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) +
      " " + p(d.getHours()) + ":" + p(d.getMinutes());
  }
  return { money: money, compact: compact, pct: pct, escapeHtml: escapeHtml, directionFromName: directionFromName, cleanDirection: cleanDirection, nowStamp: nowStamp };
})();

/** 数据存储：localStorage 持久化，失败时回退内存 */
window.Store = (function () {
  var KEY = "mogong_top20_dashboard_v1";
  var canUseStorage = true;
  try {
    localStorage.setItem("__probe__", "1");
    localStorage.removeItem("__probe__");
  } catch (e) { canUseStorage = false; }

  function initialState() {
    var seed = window.SEED_DATA || [];
    var meta = window.SEED_META || {};
    var state = { version: 1, dates: {} };
    state.dates[meta.date || "2026-11-22"] = {
      rows: seed.slice(),
      dayTotal: meta.dayTotal != null ? meta.dayTotal : null,
      dayRecords: meta.dayRecords != null ? meta.dayRecords : seed.length,
      top20Total: seed.reduce(function (a, r) { return a + (Number(r["消耗"]) || 0); }, 0),
      source: "初始导入（11.22消耗.csv）",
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
          if (parsed && parsed.dates && Object.keys(parsed.dates).length) {
            state = parsed;
            return state;
          }
        }
      } catch (e) { /* 忽略损坏数据，使用初始数据 */ }
    }
    state = initialState();
    persist();
    return state;
  }

  function persist() {
    if (canUseStorage) {
      try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* 容量不足时仅保留内存态 */ }
    }
  }

  return {
    getDates: function () {
      return Object.keys(getState().dates).sort(function (a, b) { return b.localeCompare(a); });
    },
    getData: function (date) {
      return getState().dates[date] || null;
    },
    hasDate: function (date) {
      return !!getState().dates[date];
    },
    addData: function (date, record) {
      getState().dates[date] = record;
      persist();
      emitChange("add", date);
    },
    removeData: function (date) {
      delete getState().dates[date];
      persist();
      emitChange("remove", date);
    },
    replaceAll: function (dates) {
      getState().dates = dates || {};
      persist();
      // replaceAll 由云端拉取调用，不触发回推，避免循环
    },
    getAll: function () {
      return getState().dates;
    },
    setChangeHandler: function (fn) { changeHandler = typeof fn === "function" ? fn : null; },
    isPersistent: function () { return canUseStorage; }
  };
})();

/** CSV 解析与数据标准化 */
window.DataParser = (function () {
  var DATE_KEYS = ["数据统计时间", "数据拉取时间", "墨攻数据拉取时间", "统计时间", "日期"];
  var CID_KEYS = ["素材cid", "cid", "素材id"];
  var NAME_KEYS = ["素材名称", "素材名", "名称"];
  var SPEND_KEYS = ["消耗", "消耗金额", "花费", "cost", "spend"];
  var DIRECTION_KEYS = ["素材方向", "方向"];

  function norm(s) {
    return String(s == null ? "" : s).replace(/[\s_\-]/g, "").toLowerCase();
  }

  function findKey(headers, aliases) {
    var normalized = headers.map(norm);
    for (var i = 0; i < aliases.length; i++) {
      var idx = normalized.indexOf(norm(aliases[i]));
      if (idx !== -1) return idx;
    }
    return -1;
  }

  /** 支持引号包裹与逗号的 CSV 解析 */
  function parseCSV(text) {
    var rows = [], row = [], field = "", inQuotes = false;
    var src = String(text || "").replace(/^\uFEFF/, "");
    for (var i = 0; i < src.length; i++) {
      var c = src.charAt(i);
      if (inQuotes) {
        if (c === '"') {
          if (src.charAt(i + 1) === '"') { field += '"'; i++; }
          else inQuotes = false;
        } else { field += c; }
      } else if (c === '"') {
        inQuotes = true;
      } else if (c === ',') {
        row.push(field.trim()); field = "";
      } else if (c === '\n') {
        row.push(field.trim()); field = "";
        if (row.some(function (v) { return v !== ""; })) rows.push(row);
        row = [];
      } else if (c !== '\r') {
        field += c;
      }
    }
    if (field !== "" || row.length) {
      row.push(field.trim());
      if (row.some(function (v) { return v !== ""; })) rows.push(row);
    }
    return rows;
  }

  function toNumber(v) {
    var s = String(v == null ? "" : v).replace(/[¥,，\s]/g, "");
    var n = parseFloat(s);
    return isNaN(n) ? 0 : n;
  }

  /**
   * 将表格文本标准化为按日期分组的数据集
   * 返回 { ok, error, format, groups: { date: record } }
   */
  function buildDataset(text, fallbackDate) {
    var table = parseCSV(text);
    if (table.length < 2) return { ok: false, error: "未识别到有效数据行，请确认包含表头及数据内容" };

    var headers = table[0];
    var iDate = findKey(headers, DATE_KEYS);
    var iCid = findKey(headers, CID_KEYS);
    var iName = findKey(headers, NAME_KEYS);
    var iSpend = findKey(headers, SPEND_KEYS);
    var iDir = findKey(headers, DIRECTION_KEYS);

    if (iName === -1 || iSpend === -1 || iCid === -1) {
      return {
        ok: false,
        error: "表头识别失败：需包含「素材cid」「素材名称」「消耗」三列" +
          (iDate === -1 ? "，日期列需命名为「数据统计时间」或「墨攻数据拉取时间」" : "")
      };
    }

    var format = iDir !== -1 ? "top20" : "raw";
    var buckets = {};

    for (var r = 1; r < table.length; r++) {
      var cells = table[r];
      var name = (cells[iName] || "").trim();
      var cid = (cells[iCid] || "").trim();
      if (!name && !cid) continue;
      var date = iDate !== -1 ? (cells[iDate] || "").trim() : "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) date = fallbackDate || "";
      if (!date) continue;

      var spend = toNumber(cells[iSpend]);
      var rawDirection = iDir !== -1 && (cells[iDir] || "").trim()
        ? (cells[iDir] || "").trim()
        : window.Utils.directionFromName(name);
      // 按「取数逻辑修改器」规则归一化素材方向（别名预处理 + 按序命中）
      var direction = window.RuleEngine
        ? window.RuleEngine.normalizeDirection(rawDirection)
        : window.Utils.cleanDirection(rawDirection);

      if (!buckets[date]) buckets[date] = { all: [], date: date };
      buckets[date].all.push({
        "墨攻数据拉取时间": date,
        "素材cid": cid,
        "素材名称": name,
        "消耗": spend,
        "素材方向": direction
      });
    }

    var dates = Object.keys(buckets);
    if (!dates.length) return { ok: false, error: "未识别到有效日期，请填写数据统计时间或检查表内日期格式（YYYY-MM-DD）" };

    var groups = {};
    dates.forEach(function (date) {
      var all = buckets[date].all;
      var sorted = all.slice().sort(function (a, b) { return b["消耗"] - a["消耗"]; });
      var rows = sorted.slice(0, 20);
      // 全量底表按「原始方向」聚合：分方向表格用它拆全日消耗（而非仅 TOP20）。
      // 存原始方向，展示时按当前规则实时归一化。
      var dirs = {};
      all.forEach(function (r) {
        var raw = window.RuleEngine && window.RuleEngine.rawDirectionOf
          ? window.RuleEngine.rawDirectionOf(r)
          : window.Utils.directionFromName(r["素材名称"] || "");
        if (!raw || raw === "未分类") raw = "未分类";
        if (!dirs[raw]) dirs[raw] = { amount: 0, count: 0 };
        dirs[raw].amount += Number(r["消耗"]) || 0;
        dirs[raw].count++;
      });
      var dayTotal = format === "raw" ? all.reduce(function (a, x) { return a + x["消耗"]; }, 0) : null;
      // 归类签名：留着「当初怎么归类的依据」，之后规则增删人员可据此精确重算。
      // 只对 raw（CSV 全量底表）有意义——TOP20 表格拿不到全量，重算必然不准。
      // 体积实测 10-12 KB/天（最近数据），换来「加人也能补算」的能力。
      var groupSigs = (format === "raw" && window.RuleEngine && window.RuleEngine.buildGroupSigs)
        ? window.RuleEngine.buildGroupSigs(all)
        : null;
      groups[date] = {
        rows: rows,
        dayTotal: dayTotal,
        dayRecords: all.length,
        top20Total: rows.reduce(function (a, x) { return a + x["消耗"]; }, 0),
        groupAgg: window.buildGroupAgg(all),
        groupSigs: groupSigs,
        directionAgg: format === "raw" ? {
          dirs: dirs,
          total: dayTotal,
          count: all.length,
          source: "CSV 原始消耗数据导入"
        } : null,
        source: format === "raw" ? "CSV 原始消耗数据导入" : "TOP20 表格导入",
        updatedAt: window.Utils.nowStamp()
      };
    });

    return { ok: true, format: format, dates: dates, groups: groups, totalRows: table.length - 1 };
  }

  return { parseCSV: parseCSV, buildDataset: buildDataset, toNumber: toNumber };
})();

/**
 * 全量素材分组聚合（与 overview.js / period-summary.js 的 GROUPS 定义一致）。
 * 基于导入 CSV 的全部素材（非仅 TOP20）按素材名称中的人员代号拆分消耗。
 * 归属规则：首个命中的组长/后期代号决定小组；编导代号不参与组总归属，但单独记录；
 *           未命中任何组长/后期代号归入「其他」。
 * 返回 { byCode: {code:{amount,count}}, director: {code:{amount,count}},
 *        other: {amount,count}, total: 消耗合计, records: 素材条数 }
 */
window.GROUP_DEF = [
  { name: "一组", leader: { name: "龚鑫", code: "gx" },
    editors: [{ name: "操基翔", code: "cjx" }, { name: "蔡照坤", code: "czk" },
      { name: "吴卫衡", code: "wwh" }, { name: "马芩芩", code: "mqq" }, { name: "钱本科", code: "qbk" }],
    directors: [{ name: "周子俊", code: "zzj" }, { name: "桑金叶", code: "sjy" }] },
  { name: "二组", leader: { name: "王亚锋", code: "wyf" },
    editors: [{ name: "邹旭", code: "zx" }, { name: "金雯", code: "JJW" },
      { name: "刘宇浪", code: "Lazy" }, { name: "杨学志", code: "yay" },
      { name: "徐如懿", code: "xry" }, { name: "吴文菲", code: "wwf" }],
    directors: [{ name: "李君茹", code: "ljr" }, { name: "王雨萌", code: "wym" }] },
  { name: "三组", leader: { name: "唐能", code: "tnt" },
    editors: [{ name: "刘文哲", code: "lwz" }, { name: "刘颖", code: "liuy" },
      { name: "周顺洪", code: "zsh" }],
    directors: [{ name: "程笑妍", code: "cxy" }] }
];

window.buildGroupAgg = function (rows) {
  var defs = window.GROUP_DEF || [];
  var codeMap = {};
  defs.forEach(function (g, gi) {
    function add(p, role) {
      codeMap[String(p.code).toLowerCase()] = { code: String(p.code).toLowerCase(), role: role, gi: gi };
    }
    add(g.leader, "leader");
    g.editors.forEach(function (p) { add(p, "editor"); });
    g.directors.forEach(function (p) { add(p, "director"); });
  });
  var byCode = {}, director = {}, other = { amount: 0, count: 0 }, total = 0;
  (rows || []).forEach(function (r) {
    var amount = Number(r["消耗"]) || 0;
    total += amount;
    var tokens = String(r["素材名称"] || "").split("-").map(function (t) { return t.trim().toLowerCase(); });
    var owner = null, dir = null;
    tokens.forEach(function (t) {
      var hit = codeMap[t];
      if (!hit) return;
      if ((hit.role === "leader" || hit.role === "editor") && !owner) owner = hit.code;
      if (hit.role === "director" && !dir) dir = hit.code;
    });
    if (owner) {
      if (!byCode[owner]) byCode[owner] = { amount: 0, count: 0 };
      byCode[owner].amount += amount; byCode[owner].count++;
    } else {
      other.amount += amount; other.count++;
    }
    if (dir) {
      if (!director[dir]) director[dir] = { amount: 0, count: 0 };
      director[dir].amount += amount; director[dir].count++;
    }
  });
  return { byCode: byCode, director: director, other: other, total: total, records: (rows || []).length };
};


/**
 * 统计压缩：把逐条素材明细压缩为「按方向的统计 + 精简 CID 索引」。
 *
 * 目的：明细 rows 是云端体积的绝对主体（单条约 148~158 字节，双周一期 2000 条约 316KB）。
 * 看板只需要「数量 / 消耗 / 方向分布」这些统计即可展示与复制，因此云端只存压缩后的统计，
 * 本地仍保留完整明细（localStorage 不占云端配额），飞书同步因此不受影响。
 *
 * 压缩后 record.rows 形如：
 *   [{ __compact: 1, count: 206, total: 0, dirs: [["方向", 数量, 消耗], ...], cids: "32位hex..." }]
 */
window.StatsCompact = (function () {
  function normCid(v) {
    return String(v == null ? "" : v).toLowerCase().replace(/[^0-9a-f]/g, "").substr(0, 32);
  }

  function isCompact(record) {
    if (!record) return false;
    var rows = record.rows;
    return Array.isArray(rows) && rows.length === 1 && rows[0] && rows[0].__compact;
  }

  /**
   * 由完整明细生成压缩统计。
   * mode = "review"（新过审，无消耗）| "biweekly"（双周，含消耗）
   */
  function build(rows, mode) {
    var map = {}, total = 0, cids = [];
    (rows || []).forEach(function (r) {
      var dir = mode === "biweekly"
        ? String(r["素材方向"] || "未分类")
        : String(r.direction || "未分类");
      var amount = mode === "biweekly" ? (Number(r["消耗"]) || 0) : 0;
      if (!map[dir]) map[dir] = { count: 0, amount: 0 };
      map[dir].count++;
      map[dir].amount += amount;
      total += amount;
      if (mode === "review") {
        var c = normCid(r.cid);
        if (c) cids.push(c);
      }
    });
    var dirs = Object.keys(map).map(function (d) {
      return [d, map[d].count, Math.round(map[d].amount * 100) / 100];
    }).sort(function (a, b) { return (b[2] - a[2]) || (b[1] - a[1]); });
    return {
      __compact: 1,
      count: (rows || []).length,
      total: Math.round(total * 100) / 100,
      dirs: dirs,
      cids: cids.join("")
    };
  }

  /** 统一取统计口径：无论明细还是压缩，都返回 {count,total,dropped,dirs,cids} */
  function statsOf(record, mode) {
    if (!record) return { count: 0, total: 0, dropped: 0, dirs: [], cids: "" };
    if (isCompact(record)) {
      var c = record.rows[0];
      return {
        count: Number(c.count) || 0,
        total: Number(c.total) || 0,
        dropped: Number(c.dropped) || 0,
        dirs: (c.dirs || []).map(function (d) {
          return { name: d[0], count: Number(d[1]) || 0, amount: Number(d[2]) || 0 };
        }),
        cids: c.cids || ""
      };
    }
    var built = build(record.rows || [], mode);
    return {
      count: built.count,
      total: built.total,
      dropped: Number(record.removedCount) || 0,
      dirs: built.dirs.map(function (d) { return { name: d[0], count: d[1], amount: d[2] }; }),
      cids: built.cids
    };
  }

  /** 写云端时使用：已是压缩则原样返回，否则生成单元素压缩数组，并带上剔除数 */
  function forCloud(record, mode) {
    if (!record) return [];
    if (isCompact(record)) return record.rows;
    var compact = build(record.rows || [], mode);
    if (mode === "review") compact.dropped = Number(record.removedCount) || 0;
    return [compact];
  }

  /** 明细是否可用（压缩后即无逐条明细） */
  function hasDetail(record) {
    return Boolean(record && Array.isArray(record.rows) && record.rows.length && !isCompact(record));
  }

  return { isCompact: isCompact, build: build, statsOf: statsOf, forCloud: forCloud, hasDetail: hasDetail, normCid: normCid };
})();
