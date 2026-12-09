/**
 * 取数规则引擎：把「取数逻辑修改器」维护的 data_rules 解析成可执行口径。
 * 三个数据概览页（每日/每周/每月）统一从这里拿规则：
 *   - 素材方向：别名预处理 + 按序命中，输出带 LUNA_ 前缀的标准方向
 *   - 小组/成员：从「小组/后期/编导/特殊条件」规则生成 GROUP_DEF 与人员代号映射
 *   - 分组聚合：按上面的口径把底表素材拆到各成员/小组
 *
 * 规则只从 data/rules.json 静态快照读取（LOCAL_MODE = true）。
 * 云端已于 2026-12-09 停用（欠费 402），下方 CONFIG 里的 endpoint / key 只是历史残留，
 * 任何 walk 都不会真的去请求它。将来若要恢复云端，删掉 snapshot 分支并把
 * LOCAL_MODE 改回 false 即可。
 */
(function () {
  var CONFIG = {
    endpoint: "https://material-dashboard-97048.app.workbuddy.host",
    oauthRelayBaseUrl: "https://www.workbuddy.cn/v2/as/genie-baas/oauth",
    publishableKey: "wbpk_kuUFBppL85PvwGtqsmT62W_yEJrcIC0ApJuaH0enOjXs8u4JZe8p4wn"
  };
  var TABLE = "data_rules";
  // 云端已停用：规则只从 data/rules.json 快照读取，不再请求云端数据库
  var LOCAL_MODE = true;
  var VERSION = 8;
  var POLL_MS = 8000;                       // 云端规则轮询间隔：修改器变更后 8 秒内同步到所有页面
  var POLL_MAX_MS = 240000;                 // 云端异常时的最长退避间隔（4 分钟）
  var SYNC_KEY = "wb_dashboard_rule_sync_v1"; // 跨标签页即时通知用的 localStorage / BroadcastChannel 通道
  var OVERRIDE_KEY = "wb_rules_override_v1";  // 取数逻辑修改器在本机保存的规则覆盖层
  var CACHE_KEY = "wb_data_rules_cache_v1";   // 规则本地缓存：二次打开先用缓存渲染，省一次云端全量读取

  /** 组结构：规则表仅声明成员代号，组长/编导角色沿用既有口径（规则未单独成组声明） */
  var STRUCTURE = {
    "一组": { leader: "gx", directors: ["zzj", "sjy"] },
    "二组": { leader: "wyf", directors: ["ljr", "wym"] },
    "三组": { leader: "tnt", directors: ["cxy"] }
  };

  /** 内置快照：与云端初始规则一致，云端不可用时兜底 */
  var FALLBACK_RAW = {
    aliases: [
      ["金币音乐（旧）", "金币音乐旧"], ["金币音乐(旧)", "金币音乐旧"],
      ["金币（下沉）", "金币下沉"], ["金币(下沉)", "金币下沉"],
      ["歌单", "歌曲合集"]
    ],
    directions: [
      ["金币音乐新high", "LUNA_金币音乐新high"],
      ["歌曲合集", "LUNA_歌曲合集"],
      ["金币音乐新mid", "LUNA_金币音乐新mid"],
      ["单曲会员", "LUNA_单曲会员"],
      ["金币音乐新", "LUNA_金币音乐新"],
      ["常规听抖音", "LUNA_常规听抖音"],
      ["金币音乐旧", "LUNA_金币音乐旧"],
      ["助眠听抖音", "LUNA_助眠听抖音"],
      ["金币下沉", "LUNA_金币下沉"],
      ["舞台听抖音", "LUNA_舞台听抖音"],
      ["金币非下沉", "LUNA_金币非下沉"],
      ["免费听", "LUNA_常规免费听"],
      ["音综单曲", "LUNA_音综单曲"],
      ["会员权益", "LUNA_会员权益"],
      ["流行", "LUNA_流行"],
      ["热歌", "LUNA_热歌"]
    ],
    editors: [
      [["cjx"], "操基翔"], [["yay"], "杨学志"], [["czk"], "蔡照坤"], [["xry"], "徐如懿"],
      [["wwh"], "吴卫衡"], [["wwf"], "吴文菲"], [["mqq"], "马芩芩"], [["pzt"], "潘泽腾"],
      [["qbk"], "钱本科"], [["liuy"], "刘颖"], [["zx"], "邹旭"], [["lwz"], "刘文哲"],
      [["JJW"], "金雯"], [["zsh"], "周顺洪"], [["Lazy", "lyl"], "刘宇浪"],
      [["zyb"], "周亚兵"], [["tnt"], "唐能"], [["wyf"], "王亚锋"], [["gx"], "龚鑫"],
      [["sky"], "亢宇"]
    ],
    directors: [
      [["zzj"], "周子竣"], [["wym"], "王雨萌"], [["sjy"], "桑金叶"],
      [["cxy"], "程笑妍"], [["ljr"], "李君茹"]
    ],
    specials: [
      [["zp", "槑"], "gx"], [["zp", "顙"], "gx"],
      [["zp", "珺"], "wyf"], [["zp", "檬"], "wyf"]
    ],
    groups: [
      ["一组", ["gx", "cjx", "czk", "wwh", "mqq", "qbk"]],
      ["二组", ["wyf", "zx", "JJW", "Lazy", "lyl", "yay", "xry", "wwf", "pzt", "zyb"]],
      ["三组", ["tnt", "liuy", "lwz", "zsh", "sky"]]
    ]
  };

  /**
   * 把原始规则编译成可执行结构。
   * raw.groups: [组名, 组长+后期代号数组]；组长/编导从 STRUCTURE 取。
   */
  function compile(raw) {
    var codeToName = {}, nameToCode = {}, canonical = {};

    function register(codes, name) {
      var primary = null;
      (codes || []).forEach(function (c) {
        var lower = String(c).toLowerCase();
        if (primary === null) primary = lower;
        canonical[lower] = primary;
        codeToName[lower] = name;
        nameToCode[name] = primary;
      });
    }
    (raw.editors || []).concat(raw.directors || []).forEach(function (p) { register(p[0], p[1]); });

    var groups = (raw.groups || []).map(function (g) {
      var name = g[0];
      var st = STRUCTURE[name] || { leader: (g[1] || [])[0], directors: [] };
      var leader = String(st.leader).toLowerCase();
      var codes = [];
      (g[1] || []).forEach(function (c) {
        var cc = canonical[String(c).toLowerCase()] || String(c).toLowerCase();
        if (codes.indexOf(cc) === -1) codes.push(cc);
      });
      var dirs = (st.directors || []).map(function (c) {
        return canonical[String(c).toLowerCase()] || String(c).toLowerCase();
      });
      // 保证组长在 codes 内；编导不进入 codes（不计入组总）
      if (codes.indexOf(leader) === -1) codes.unshift(leader);
      codes = codes.filter(function (c) { return dirs.indexOf(c) === -1 && c !== leader; });
      return { name: name, leader: leader, codes: codes, directors: dirs };
    });

    // 代号全局唯一：同一代号若被写进多个组，按「自上而下先命中」归第一个出现的组。
    // 否则 groupDef() 会让两组都统计同一个人，导致分组合计大于总消耗（重复计算）。
    var claimed = {};
    // 组长先占位，保证组长一定归自己的组
    groups.forEach(function (g, gi) { claimed[g.leader] = gi; });
    groups.forEach(function (g, gi) {
      var keep = function (c) {
        if (claimed[c] != null && claimed[c] !== gi) return false;
        claimed[c] = gi;
        return true;
      };
      g.codes = g.codes.filter(keep);
      g.directors = g.directors.filter(keep);
    });

    var codeMap = {};
    groups.forEach(function (g, gi) {
      codeMap[g.leader] = { gi: gi, role: "producer", name: codeToName[g.leader] || g.leader, group: g.name };
      g.codes.forEach(function (c) {
        codeMap[c] = { gi: gi, role: "producer", name: codeToName[c] || c, group: g.name };
      });
      g.directors.forEach(function (c) {
        codeMap[c] = { gi: gi, role: "director", name: codeToName[c] || c, group: g.name };
      });
    });

    var specials = (raw.specials || []).map(function (sp) {
      var code = nameToCode[sp[1]] || String(sp[1]).toLowerCase();
      return {
        tokens: (sp[0] || []).map(function (t) { return String(t).toLowerCase(); }),
        code: canonical[code] || code
      };
    });

    return {
      aliases: raw.aliases || [],
      directions: raw.directions || [],
      canonical: canonical,
      codeToName: codeToName,
      nameToCode: nameToCode,
      groups: groups,
      codeMap: codeMap,
      specials: specials
    };
  }

  var state = compile(FALLBACK_RAW);

  function parseRules(rows) {
    var bySection = {};
    (rows || []).forEach(function (r) {
      var s = r.section || "未分组";
      if (!bySection[s]) bySection[s] = [];
      bySection[s].push(r);
    });
    function pick(prefix) {
      var key = Object.keys(bySection).filter(function (k) { return k.indexOf(prefix) === 0; })[0];
      return key ? bySection[key] : [];
    }

    var raw = { aliases: [], directions: [], editors: [], directors: [], specials: [], groups: [] };

    pick("素材方向 · 别名预处理").forEach(function (r) {
      var variants = [r.key_text];
      variants.push(String(r.key_text).replace(/（/g, "(").replace(/）/g, ")"));
      variants.push(String(r.key_text).replace(/\(/g, "（").replace(/\)/g, "）"));
      var seen = {};
      variants.forEach(function (v) {
        if (!seen[v]) { seen[v] = 1; raw.aliases.push([v, r.value_text]); }
      });
    });
    pick("素材方向 · 匹配规则").forEach(function (r) {
      raw.directions.push([r.key_text, r.value_text]);
    });
    pick("后期 · 关键词").forEach(function (r) {
      raw.editors.push([String(r.key_text).split(/\s*\/\s*/), r.value_text]);
    });
    pick("编导").forEach(function (r) {
      raw.directors.push([String(r.key_text).split(/\s*\/\s*/), r.value_text]);
    });
    pick("后期 · 特殊条件").forEach(function (r) {
      var parts = String(r.key_text).split("+").map(function (x) { return x.trim(); });
      if (parts.length < 2) return;
      var tokens = [];
      parts.forEach(function (part) {
        String(part).split(/\s*\/\s*/).forEach(function (t) { if (t && tokens.indexOf(t) === -1) tokens.push(t); });
      });
      raw.specials.push([tokens, r.value_text]);
    });
    var nameToCode = {};
    raw.directors.forEach(function (d) {
      (d[0] || []).forEach(function (c) { nameToCode[d[1]] = String(c).toLowerCase(); });
    });
    pick("小组").forEach(function (r) {
      var codes = [];
      String(r.key_text).split(/，|,|、/).forEach(function (part) {
        var seg = part.replace(/^.*?或/, "").trim();
        seg.split(/\s*\/\s*/).forEach(function (c) {
          c = c.trim().toLowerCase();
          if (/^[a-z][a-z0-9]*$/.test(c) && codes.indexOf(c) === -1) codes.push(c);
        });
      });
      var st = STRUCTURE[r.value_text];
      if (st) {
        var lead = String(st.leader).toLowerCase();
        if (codes.indexOf(lead) === -1) codes.unshift(lead);
      }
      raw.groups.push([r.value_text, codes]);
    });

    if (!raw.groups.length || !raw.directions.length) return FALLBACK_RAW;
    return raw;
  }

  var cloud = null;
  var listeners = [];
  var loaded = false;
  var loading = false;
  var lastSignature = "";

  function initClient() {
    if (!window.WorkBuddyCloud || typeof window.WorkBuddyCloud.createWorkBuddyCloud !== "function") return false;
    cloud = window.WorkBuddyCloud.createWorkBuddyCloud(CONFIG);
    return Boolean(cloud && cloud.database);
  }

  function emit() {
    listeners.forEach(function (fn) { try { fn(); } catch (e) { /* 单个监听异常不影响其它 */ } });
  }

  /** 用规则口径覆盖全局分组定义与聚合函数，并让通用方向清洗函数也优先走规则 */
  function applyGlobals() {
    window.GROUP_DEF = groupDef();
    window.buildGroupAgg = buildGroupAgg;
    if (window.Utils && typeof window.Utils.cleanDirection === "function") {
      window.Utils.cleanDirection = function (d) {
        var s = String(d == null ? "" : d).trim();
        return s ? normalizeDirection(s) : "未分类";
      };
    }
  }

  function signature(rows) {
    return (rows || []).map(function (r) {
      return [r.section, r.key_text, r.value_text, r.sort_order].join("\u0001");
    }).join("\u0002");
  }

  /** 规则本地缓存：命中时先用缓存口径渲染，再后台校验，减少一次云端全量读取的等待 */
  function readCache() {
    try {
      var raw = window.localStorage.getItem(CACHE_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || !parsed.rows || !parsed.rows.length) return null;
      return parsed;
    } catch (e) { return null; }
  }

  function writeCache(rows, sig) {
    try {
      window.localStorage.setItem(CACHE_KEY, JSON.stringify({ sig: sig, rows: rows, at: Date.now() }));
    } catch (e) { /* 容量不足忽略 */ }
  }

  /**
   * 取数逻辑修改器保存的「本机覆盖层」。
   *
   * 云端数据库已停用，规则分三层，优先级由高到低：
   *   1. 本机覆盖层（编辑器改动，立即对所有看板页面生效）
   *   2. 远端 snap.js 的 rules（已发布，对所有访客生效）
   *   3. 站点自带 data/rules.json（兜底）
   * 该覆盖层只存本机，清掉/换设备即回到已发布版本。
   */
  function readOverride() {
    try {
      var raw = window.localStorage.getItem(OVERRIDE_KEY);
      if (!raw) return null;
      var obj = JSON.parse(raw);
      var rows = obj && obj.rules;
      return Array.isArray(rows) && rows.length ? rows : null;
    } catch (e) { return null; }
  }

  function applyRows(rows, force) {
    if (!rows || !rows.length) return false;
    var sig = signature(rows);
    if (!force && loaded && sig === lastSignature) return false;
    lastSignature = sig;
    state = compile(parseRules(rows));
    loaded = true;
    applyGlobals();
    emit();
    return true;
  }

  /** 编辑器保存：写覆盖层并立刻重算全部口径 */
  function saveOverride(rows) {
    try {
      window.localStorage.setItem(OVERRIDE_KEY, JSON.stringify({
        rules: rows, at: Date.now()
      }));
    } catch (e) { return false; }
    var ok = applyRows(rows, true);
    try {
      window.localStorage.setItem(SYNC_KEY, Date.now() + "-override");
    } catch (e) { /* 忽略 */ }
    return ok;
  }

  /** 恢复已发布版本（清掉本机覆盖层） */
  function clearOverride() {
    try {
      window.localStorage.removeItem(OVERRIDE_KEY);
    } catch (e) { /* 忽略 */ }
    loaded = false;
    lastSignature = "";
    // 广播给本机其他已打开的页面，让它们也回到发布版口径
    try {
      window.localStorage.setItem(SYNC_KEY, Date.now() + "-clear");
    } catch (e) { /* 忽略 */ }
    return loadRules(true).catch(function () { return false; });
  }

  function hasOverride() {
    return Boolean(readOverride());
  }

  function getOverride() {
    return readOverride() || [];
  }

  /** 云端读不到规则时，回落到发布时携带的 data/rules.json（新访客没有本地缓存） */
  async function rulesFromSnapshot() {
    // 编辑器改过的规则优先级最高：本机立即生效，不必等远端
    var ov = readOverride();
    if (ov) {
      applyRows(ov, false);
      return true;
    }
    if (!window.Snapshot || typeof window.Snapshot.loadRules !== "function") return false;
    try {
      var rows = await window.Snapshot.loadRules();
      if (!rows || !rows.length) return false;
      return applyRows(rows, false);
    } catch (e) { return false; }
  }

  async function loadRules(force) {
    if (loading) return false;
    loading = true;
    try {
      if (LOCAL_MODE) {
        await rulesFromSnapshot();
        return false;
      }
      if (!cloud && !initClient()) {
        await rulesFromSnapshot();
        return false;
      }
      var result = await cloud.database.from(TABLE)
        .select("section,key_text,value_text,sort_order")
        .order("sort_order", { ascending: true });
      if (result.error) {
        // 云端异常：有快照就用快照口径，保证各页面统计口径一致
        await rulesFromSnapshot();
        throw result.error;
      }
      var rows = result.data || [];
      if (!rows.length) return false;
      var sig = signature(rows);
      if (!force && loaded && sig === lastSignature) return false;
      lastSignature = sig;
      state = compile(parseRules(rows));
      loaded = true;
      writeCache(rows, sig);
      applyGlobals();
      emit();
      return true;
    } finally {
      loading = false;
    }
  }

  /** 修改器保存后调用：立刻跨标签页广播并重新拉规则，所有页面同步重渲染 */
  function notifyChanged() {
    try {
      window.localStorage.setItem(SYNC_KEY, Date.now() + "-" + Math.random().toString(36).slice(2));
    } catch (e) { /* 隐私模式下忽略 */ }
    if (typeof BroadcastChannel !== "undefined") {
      try {
        var ch = new BroadcastChannel(SYNC_KEY);
        ch.postMessage("changed");
        ch.close();
      } catch (e) { /* 忽略 */ }
    }
    return loadRules(true).catch(function () { return false; });
  }

  /**
   * 规则实时同步：页面可见时按 8 秒轮询，隐藏时完全不请求；
   * 云端异常时指数退避（8s→16s→…→240s 封顶），避免持续无效请求压云端。
   */
  var ruleTimer = null;
  var ruleInterval = POLL_MS;
  var ruleFails = 0;

  function scheduleRuleCheck(delay) {
    if (ruleTimer) clearTimeout(ruleTimer);
    ruleTimer = setTimeout(runRuleCheck, delay == null ? ruleInterval : delay);
  }

  async function runRuleCheck() {
    ruleTimer = null;
    if (document.hidden) { scheduleRuleCheck(ruleInterval); return; }
    var ok = false;
    try { ok = await loadRules().then(function (changed) { return true; }).catch(function () { return false; }); }
    catch (e) { ok = false; }
    if (ok) {
      ruleFails = 0;
      ruleInterval = POLL_MS;
    } else {
      ruleFails = Math.min(ruleFails + 1, 6);
      ruleInterval = Math.min(POLL_MS * Math.pow(2, ruleFails), POLL_MAX_MS);
    }
    scheduleRuleCheck(ruleInterval);
  }

  function startLiveSync() {
    // 先用本地缓存的规则接管口径，避免首屏按旧快照渲染
    var cached = readCache();
    if (cached) {
      lastSignature = cached.sig || "";
      state = compile(parseRules(cached.rows));
      loaded = true;
      applyGlobals();
    }
    scheduleRuleCheck(POLL_MS);
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) return;
      ruleFails = 0;
      ruleInterval = POLL_MS;
      loadRules().catch(function () { return false; }).then(function () { scheduleRuleCheck(POLL_MS); });
    });
    try {
      window.addEventListener("storage", function (e) {
        if (e.key === SYNC_KEY) loadRules(true);
      });
    } catch (e) { /* 忽略 */ }
    if (typeof BroadcastChannel !== "undefined") {
      try {
        var channel = new BroadcastChannel(SYNC_KEY);
        channel.onmessage = function () { loadRules(true); };
      } catch (e) { /* 忽略 */ }
    }
  }

  /** 方向归一化：别名预处理 + 按序命中，输出标准方向；未命中保留原名 */
  function normalizeDirection(value) {
    var s = String(value == null ? "" : value).trim();
    if (!s) return "未识别";
    state.aliases.forEach(function (a) {
      if (a[0]) s = s.split(a[0]).join(a[1]);
    });
    for (var i = 0; i < state.directions.length; i++) {
      var rule = state.directions[i];
      if (s.indexOf(rule[0]) !== -1) return rule[1];
    }
    return s;
  }

  /**
   * 从素材行取"方向原始值"。
   * 导入时数据已被当时的规则归一化为 LUNA_xxx，但素材名称里保留了原始方向片段
   * （形如 xb-LUNA_金币音乐旧-剪辑制作-...，取第二段）。优先用名称里的原始片段，
   * 这样取数规则（别名/匹配词/输出）改动后能对同一批素材重新计算，而不是被固化值锁死。
   */
  function rawDirectionOf(row) {
    if (!row) return "未分类";
    var name = String(row["素材名称"] || row.name || "");
    var parts = name.split("-");
    if (parts.length > 1 && parts[1].trim()) return parts[1].trim();
    return String(row["素材方向"] || row.direction || "未分类").trim() || "未分类";
  }

  /** 按当前规则对一条素材取归一化方向（全站拆分表格统一入口） */
  function directionOf(row) {
    return normalizeDirection(rawDirectionOf(row));
  }

  /**
   * 按当前规则实时聚合素材方向消耗。
   * 返回 [{ name, amount, count, gold }]，按消耗降序。
   */
  function directionStats(rows) {
    var map = {};
    (rows || []).forEach(function (r) {
      var d = directionOf(r);
      if (!map[d]) map[d] = { name: d, amount: 0, count: 0 };
      map[d].amount += Number(r["消耗"]) || 0;
      map[d].count++;
    });
    return Object.keys(map).map(function (d) {
      return { name: d, amount: map[d].amount, count: map[d].count, gold: isGoldDirection(d) };
    }).sort(function (a, b) { return b.amount - a.amount; });
  }

  /**
   * 从「全量底表方向聚合」按当前规则实时生成方向统计。
   * agg.dirs 形如 { "LUNA_金币音乐旧": { amount, count } }，key 是原始方向。
   * 与 directionStats(rows) 返回同构：[{ name, amount, count, gold }]，按消耗降序。
   * 用途：daily.json 只存 TOP20 明细，分方向表格改从这个全量聚合取数，
   *       合计等于当日全量总消耗（dayTotal），而不是 TOP20 消耗。
   */
  function statsFromAgg(agg) {
    var map = {};
    var dirs = (agg && agg.dirs) || {};
    Object.keys(dirs).forEach(function (raw) {
      var slot = dirs[raw] || {};
      var d = normalizeDirection(raw);
      if (!map[d]) map[d] = { name: d, amount: 0, count: 0 };
      map[d].amount += Number(slot.amount) || 0;
      map[d].count += Number(slot.count) || 0;
    });
    return Object.keys(map).map(function (d) {
      return { name: d, amount: map[d].amount, count: map[d].count, gold: isGoldDirection(d) };
    }).sort(function (a, b) { return b.amount - a.amount; });
  }

  /** 把方向聚合拆成金币 / 非金币两组（金币判定同样走当前规则） */
  function goldSplit(stats) {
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

  /** 规则里是否存在某类输出口径（金币 / 单曲），避免硬编码判定 */
  function hasDirectionOutput(keyword) {
    return state.directions.some(function (rule) {
      return String(rule[1] || "").indexOf(keyword) !== -1;
    });
  }

  /** 金币属性：先按规则归一化方向，再由规则输出值判定，无金币口径时不命中 */
  function isGoldDirection(raw) {
    if (!hasDirectionOutput("金币")) return false;
    var d = normalizeDirection(raw);
    return d.indexOf("非金币") === -1 && d.indexOf("金币") !== -1;
  }

  /** 单曲方向：同理，由规则输出的“单曲”口径决定 */
  function isSingleDirection(raw) {
    if (!hasDirectionOutput("单曲")) return false;
    return normalizeDirection(raw).indexOf("单曲") !== -1;
  }

  function person(code) {
    var hit = state.codeMap[code];
    return hit ? hit.name : code;
  }

  /** 按规则生成的分组定义：小组消耗 = 组长 + 后期；编导单列不计入组总 */
  function groupDef() {
    return state.groups.map(function (g) {
      var editors = g.codes.filter(function (c) { return c !== g.leader; })
        .map(function (c) { return { name: person(c), code: c }; });
      var directors = g.directors.map(function (c) { return { name: person(c), code: c }; });
      return {
        name: g.name,
        leader: { name: person(g.leader), code: g.leader },
        editors: editors,
        directors: directors
      };
    });
  }

  /**
   * 「后期 · 特殊条件」：素材名需同时命中全部关键词才归属某代号。
   * 例如 zp+槑 → gx。这层判断藏在 ownerOf() 内部，界面无从得知，
   * 只能靠说明文字口头告知——一旦规则改了，文字就过期。
   * 这里把它以只读形式暴露出去，让说明区能照着规则自动生成。
   */
  function specialDef() {
    return (state.specials || []).map(function (sp) {
      return {
        tokens: (sp.tokens || []).slice(),
        code: sp.code,
        name: person(sp.code)
      };
    });
  }

  function ownerOf(name) {
    var raw = String(name || "");
    var lower = raw.toLowerCase();
    for (var i = 0; i < state.specials.length; i++) {
      var sp = state.specials[i];
      if (sp.tokens.every(function (t) { return lower.indexOf(t) !== -1; })) return sp.code;
    }
    var tokens = raw.split("-").map(function (t) { return t.trim().toLowerCase(); });
    for (var j = 0; j < tokens.length; j++) {
      var code = state.canonical[tokens[j]] || tokens[j];
      var hit = state.codeMap[code];
      if (hit && hit.role === "producer") return code;
    }
    return null;
  }

  function directorOf(name) {
    var tokens = String(name || "").split("-").map(function (t) { return t.trim().toLowerCase(); });
    for (var j = 0; j < tokens.length; j++) {
      var code = state.canonical[tokens[j]] || tokens[j];
      var hit = state.codeMap[code];
      if (hit && hit.role === "director") return code;
    }
    return null;
  }

  /** 按规则口径把底表素材聚合为与现有 groupAgg 相同的结构 */
  function buildGroupAgg(rows) {
    var byCode = {}, director = {}, other = { amount: 0, count: 0 }, total = 0;
    (rows || []).forEach(function (r) {
      var amount = Number(r["消耗"]) || 0;
      total += amount;
      var name = r["素材名称"] || "";
      var owner = ownerOf(name);
      var dir = directorOf(name);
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
  }

  /* ---------------- 归类签名：让分组结果能被重算 ----------------

   * 背景：groupAgg 在导入那一刻算好并存下来，之后增删小组人员不会重算。
   * 要让「加人」也能精确重算，就必须留着当初的归类依据。
   * 但全量素材 30 万条 / 21 MB，不可能塞进每天的记录里。
   *
   * 关键观察：一条素材最终落到谁头上，**只取决于两个值**——
   *   1) 归属代号（首个命中的组长/后期代号，或命中特殊条件时特殊条件指定的代号）
   *   2) 编导代号（首个命中的编导代号）
   * 素材名里其余的部分对结果毫无影响。所以只需按这两个值把素材并成一组，
   * 记下「消耗合计 + 条数」，就能在任意新规则下精确重算。
   *
   * 但有个前提：判断归属需要拿到**当时的代号序列**，而不是当时的结论。
   * 若只存结论（如 owner="gx"），规则把一个人的代号换成别名后就对不上了。
   * 因此签名里保留「看起来像代号的 token 序列」，去掉纯中文标签、日期数字等噪声，
   * 这样体积可控（实测约 10-12 KB/天），又保留了重算所需的信息。
   */

  /** 有可能是人员代号的 token：纯小写字母（可含数字，如 zp13）或单个汉字 */
  var SIG_TOKEN_RE = /^(?:[a-z][a-z0-9]{0,6}|[\u4e00-\u9fff])$/;

  /** 从素材名提取归类签名（保持出现顺序、去重） */
  function sigOf(name) {
    var parts = String(name || "").split("-");
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var t = parts[i].trim().toLowerCase();
      if (!t) continue;
      if (!SIG_TOKEN_RE.test(t)) continue;
      if (out.indexOf(t) === -1) out.push(t);
    }
    return out;
  }

  /** 特殊条件是否命中（按整串名称做子串匹配，与 token 匹配不同） */
  function specialHitOf(name) {
    var low = String(name || "").toLowerCase();
    for (var i = 0; i < state.specials.length; i++) {
      var sp = state.specials[i];
      var all = true;
      for (var j = 0; j < sp.tokens.length; j++) {
        if (low.indexOf(sp.tokens[j]) === -1) { all = false; break; }
      }
      if (all) return sp.code;
    }
    return null;
  }

  /** 按 token 序列取归属与编导代号（与 ownerOf / directorOf 同口径，但不看特殊条件） */
  function codesOfTokens(tokens) {
    var owner = null, dir = null;
    for (var i = 0; i < tokens.length; i++) {
      var code = state.canonical[tokens[i]] || tokens[i];
      var hit = state.codeMap[code];
      if (!hit) continue;
      if (!owner && hit.role === "producer") owner = code;
      if (!dir && hit.role === "director") dir = code;
    }
    return { owner: owner, dir: dir };
  }

  /**
   * 为一天的底表生成「归类签名」，与 groupAgg 一起存下来。
   *
   * 输出两段：
   *   sigs —— [token串, 消耗, 条数]，token串为 "-" 分隔（不用 "/" 是因为
   *           素材名本身可能含 "/"，避免与分隔符混淆时误判）
   *   sp   —— [完整素材名, 消耗]，命中特殊条件的素材。
   *           特殊条件按子串匹配且可命中数字（如 zp13 含 zp），
   *           无法用 token 表达，只能保留原名的这几百条（实测约 400-600 条/天）。
   */
  function buildGroupSigs(rows) {
    var sigMap = {}, sp = [], total = 0, count = 0;
    (rows || []).forEach(function (r) {
      var amount = Number(r["消耗"]) || 0;
      var name = r["素材名称"] || "";
      total += amount; count++;
      if (specialHitOf(name)) {
        sp.push([name, Math.round(amount * 100) / 100]);
        return;
      }
      var key = sigOf(name).join("-");
      if (!sigMap[key]) sigMap[key] = [0, 0];
      sigMap[key][0] += amount;
      sigMap[key][1]++;
    });
    var sigs = Object.keys(sigMap).map(function (k) {
      return [k, Math.round(sigMap[k][0] * 100) / 100, sigMap[k][1]];
    });
    return { sigs: sigs, sp: sp, total: Math.round(total * 100) / 100, records: count };
  }

  /**
   * 用「归类签名」按**当前**规则重算 groupAgg。
   * 口径与 buildGroupAgg 完全一致（已用 35 天真实底表逐日比对，差额 0）。
   * 返回 null 表示这份记录没有签名（旧数据），调用方应退回原有逻辑。
   */
  function rebuildGroupAggFromSigs(sig) {
    if (!sig || !sig.sigs) return null;
    var byCode = {}, director = {}, other = { amount: 0, count: 0 }, total = 0;

    function add(target, code, amount, n) {
      if (!target[code]) target[code] = { amount: 0, count: 0 };
      target[code].amount += amount;
      target[code].count += n;
    }

    sig.sigs.forEach(function (row) {
      var tokens = row[0] ? String(row[0]).split("-") : [];
      var amount = Number(row[1]) || 0;
      var n = Number(row[2]) || 0;
      total += amount;
      var hit = codesOfTokens(tokens);
      if (hit.owner) add(byCode, hit.owner, amount, n);
      else { other.amount += amount; other.count += n; }
      if (hit.dir) add(director, hit.dir, amount, n);
    });

    // 特殊条件：属主可能落在组长/后期，也可能落在编导，两处都要处理
    (sig.sp || []).forEach(function (row) {
      var name = row[0], amount = Number(row[1]) || 0;
      total += amount;
      var code = specialHitOf(name);
      var tokens = String(name).split("-").map(function (t) { return t.trim().toLowerCase(); });
      var dir = codesOfTokens(tokens).dir;
      if (code) {
        // code 可能是编导：它是编导时不该算进组总
        var hit = state.codeMap[code];
        if (hit && hit.role === "director") {
          add(director, code, amount, 1);
        } else {
          add(byCode, code, amount, 1);
        }
      } else {
        other.amount += amount; other.count += 1;
      }
      if (dir && dir !== code) add(director, dir, amount, 1);
    });

    return {
      byCode: byCode,
      director: director,
      other: other,
      total: Math.round(total * 100) / 100,
      records: sig.records || 0,
      rebuiltAt: new Date().toISOString().slice(0, 19).replace("T", " ")
    };
  }

  /** 该记录是否带签名（可重算） */
  function hasGroupSigs(record) {
    return !!(record && record.groupSigs && record.groupSigs.sigs);
  }

  window.RuleEngine = {
    version: VERSION,
    groupDef: groupDef,
    normalizeDirection: normalizeDirection,
    rawDirectionOf: rawDirectionOf,
    directionOf: directionOf,
    directionStats: directionStats,
    statsFromAgg: statsFromAgg,
    goldSplit: goldSplit,
    isGoldDirection: isGoldDirection,
    isSingleDirection: isSingleDirection,
    ownerOf: ownerOf,
    directorOf: directorOf,
    specialDef: specialDef,
    buildGroupAgg: buildGroupAgg,
    buildGroupSigs: buildGroupSigs,
    rebuildGroupAggFromSigs: rebuildGroupAggFromSigs,
    hasGroupSigs: hasGroupSigs,
    onChange: function (fn) { if (typeof fn === "function") listeners.push(fn); },
    isLoaded: function () { return loaded; },
    notifyChanged: notifyChanged,
    /** 编辑器在本机保存规则：立即重算所有口径 */
    saveOverride: saveOverride,
    /** 恢复已发布版本（清掉本机覆盖层） */
    clearOverride: clearOverride,
    hasOverride: hasOverride,
    getOverride: getOverride,
    load: function () {
      return loadRules().catch(function () { return false; });
    }
  };

  // 立即用内置快照接管全局口径，云端规则返回后再刷新一次；随后持续监听规则变化
  applyGlobals();
  window.RuleEngine.load();
  startLiveSync();
})();
