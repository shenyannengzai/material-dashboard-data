/**
 * 数据同步模块
 *
 * 运行模式（LOCAL_MODE）：
 *   云端数据库已停用（402 欠费隔离），看板改为「本地 + 静态快照」模式：
 *     · 读：data/*.json（随站点发布）+ 远端 GitHub snap.js（最新）
 *     · 写：只写浏览器 localStorage，不再回传云端
 *     · 飞书同步：点按钮生成请求文件，由本地脚本写入飞书
 *   本开关打开时，所有云端读写路径直接短路，避免导入/删除时弹出
 *   「云端同步失败」这类已无意义的告警。功能本身保持不变。
 */
window.Cloud = (function () {
  var LOCAL_MODE = true; // 云端已停用；若将来恢复云端，改回 false 即可

  var PUBLIC_CONFIG = {
    endpoint: "https://material-dashboard-97048.app.workbuddy.host",
    oauthRelayBaseUrl: "https://www.workbuddy.cn/v2/as/genie-baas/oauth",
    publishableKey: "wbpk_kuUFBppL85PvwGtqsmT62W_yEJrcIC0ApJuaH0enOjXs8u4JZe8p4wn"
  };

  var TABLE = "material_daily";
  var BW_TABLE = "material_biweekly";
  var MR_TABLE = "material_review";
  var POLL_INTERVAL = 12000;      // 正常轮询间隔（毫秒）
  var POLL_MAX_INTERVAL = 180000; // 云端异常时最长退避间隔（3 分钟）
  var SIG_KEY = "wb_cloud_meta_sig_v1"; // 各表 updated_at 指纹，用于跳过无变化的全量拉取
  var cloud = null;
  var sdkReady = false;
  var onChange = function () {};
  var lastError = "";
  var pendingSyncs = []; // 正在进行的同步任务
  var pollTimer = null;
  var pollInterval = POLL_INTERVAL;
  var pollFails = 0;
  var pollCycles = 0;
  var pollingPaused = false; // 本地写入进行中时暂停轮询，避免覆盖

  /**
   * 每张表的「变更指纹」：{ 主键: updated_at }。
   * 轮询时先只取 stat_date + updated_at（几十行、约 1KB），指纹没变就不拉全量，
   * 避免每 12 秒把整表 rows/group_agg 大字段重复传输与解析，显著降低云端读压力与浏览器内存。
   */
  var META = {
    daily: { table: TABLE, key: "stat_date" },
    biweekly: { table: BW_TABLE, key: "period" },
    review: { table: MR_TABLE, key: "review_date" }
  };
  var metaSig = { daily: null, biweekly: null, review: null };

  function loadSigCache() {
    try {
      var raw = window.localStorage.getItem(SIG_KEY);
      if (!raw) return;
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        metaSig.daily = parsed.daily || null;
        metaSig.biweekly = parsed.biweekly || null;
        metaSig.review = parsed.review || null;
      }
    } catch (e) { /* 隐私模式或损坏数据忽略 */ }
  }

  function saveSigCache() {
    try { window.localStorage.setItem(SIG_KEY, JSON.stringify(metaSig)); } catch (e) { /* 忽略 */ }
  }

  /** 由返回行本地计算指纹，省掉一次额外请求 */
  function sigFromRows(rows, key) {
    var map = {};
    (rows || []).forEach(function (row) {
      var k = row[key];
      if (k) map[k] = row.updated_at || "";
    });
    return JSON.stringify(map);
  }

  /** 轻量指纹查询：只取主键 + updated_at */
  async function fetchMeta(def) {
    var res = await cloud.database.from(def.table).select(def.key + ",updated_at");
    if (res.error) return { ok: false, error: res.error.message || "云端数据读取失败" };
    return { ok: true, sig: sigFromRows(res.data || [], def.key) };
  }

  /** 本地是否已有可用数据；没有数据时不允许跳过全量拉取 */
  function hasLocalData(store) {
    try {
      var all = store && typeof store.getAll === "function" ? store.getAll() : null;
      return Boolean(all && Object.keys(all).length);
    } catch (e) { return false; }
  }

  /**
   * 云端只存压缩统计，但导入过的浏览器本地仍有完整明细。
   * 若本次导入的条数与云端统计一致，则保留本地明细（明细可继续查看/复制/同步飞书），
   * 条数不一致说明云端被其他设备更新过，以云端为准。
   */
  function preferLocalDetail(remote, local, mode) {
    if (!remote || !local || !window.StatsCompact) return remote;
    if (!window.StatsCompact.isCompact(remote)) return remote;
    if (!window.StatsCompact.hasDetail(local)) return remote;
    var rs = window.StatsCompact.statsOf(remote, mode);
    var ls = window.StatsCompact.statsOf(local, mode);
    if (rs.count !== ls.count) return remote;
    var merged = {};
    Object.keys(remote).forEach(function (k) { merged[k] = remote[k]; });
    merged.rows = local.rows;
    return merged;
  }

  function initClient() {
    if (!window.WorkBuddyCloud || typeof window.WorkBuddyCloud.createWorkBuddyCloud !== "function") {
      lastError = "云端组件加载失败，请检查网络后刷新页面";
      return false;
    }
    cloud = window.WorkBuddyCloud.createWorkBuddyCloud({
      endpoint: PUBLIC_CONFIG.endpoint,
      oauthRelayBaseUrl: PUBLIC_CONFIG.oauthRelayBaseUrl,
      publishableKey: PUBLIC_CONFIG.publishableKey
    });
    sdkReady = Boolean(cloud && cloud.database);
    if (!sdkReady) lastError = "云端服务暂不可用，请稍后重试";
    return sdkReady;
  }

  function setStatus(kind, message, dataChanged) {
    onChange({
      kind: kind,
      message: message || "",
      error: lastError,
      dataChanged: Boolean(dataChanged)
    });
  }

  function available() { return sdkReady; }
  function error() { return lastError; }

  /**
   * 自动上线状态回调（由 auto-publish.js 触发）。
   * 管理员导入数据后会自动把快照推到远端，这里把过程反映到徽标上，
   * 让「数据变了 → 已上线」这件事对使用者可见。
   */
  window.__onAutoPublishStatus = function (info) {
    if (!info) return;
    if (info.kind === "publishing") {
      setStatus("publishing", info.message || "正在同步上线…");
    } else if (info.kind === "published") {
      // 已推送成功：远端就是最新，直接按「实时数据」展示
      if (window.Snapshot && typeof window.Snapshot.isRemote === "function" && window.Snapshot.isRemote()) {
        setStatus("live", info.message || "已上线");
      } else {
        setStatus("snapshot", info.message || "已上线（刷新后生效）");
      }
    } else if (info.kind === "publishfail") {
      // 上线失败不影响本机使用，用提示色而不是报错色
      var st1 = snapStatus();
      setStatus(st1.kind, info.message || "自动上线失败", false);
    } else if (info.kind === "nopublish") {
      // 本机没配发布凭证（浏览器里没存 GitHub 令牌）。
      //
      // 2026-12-08 起不再弹令牌浮层，徽标也不再用红色报错：
      // 数据上线本来由服务端定时链路保证（每天 9:00 push_snapshot），
      // 浏览器端凭据缺失并不等于「数据没上线」，标红属于误报。
      // 这里保持当前快照状态，只把原因说清楚。
      var st2 = snapStatus();
      setStatus(st2.kind, "本机数据仅存本地 · 线上由每日 9:00 自动更新", false);
    }
  };

  /** ---------- 静态快照通道（云端不可用时的兜底数据源） ---------- */

  var snapshotState = { daily: false, review: false, biweekly: false, tried: false };

  function snapshotAny() {
    return snapshotState.daily || snapshotState.review || snapshotState.biweekly;
  }

  /**
   * 合并本地记录与快照记录：以快照为准，本地独有的日期保留。
   * 快照由云端数据重建，是"已发布的事实"，同一日期冲突时以快照为准；
   * 但在快照里找不到的本地日期（例如用户本地新导入、尚未发布）会保留下来。
   * dropSeed=true 时丢弃本地占位种子数据（source 含「初始导入」），否则种子会顶掉真实快照。
   */
  function mergeRecords(localMap, snapMap, field, dropSeed) {
    var out = {};
    localMap = localMap || {};
    snapMap = snapMap || {};
    Object.keys(snapMap).forEach(function (k) { out[k] = snapMap[k]; });
    Object.keys(localMap).forEach(function (k) {
      if (out[k]) return; // 快照已覆盖，快照优先
      var local = localMap[k];
      if (dropSeed && local && String(local.source || "").indexOf("初始导入") === 0) return;
      out[k] = local;
    });
    return out;
  }

  /** 把一份快照数据写入各仓库，返回是否有内容变化 */
  function applySnapshotData(daily, review, biweekly) {
    var changed = false;
    try {
      if (daily && window.Store) {
        var mergedDaily = Object.keys(window.Store.getAll() || {}).length
          ? mergeRecords(window.Store.getAll(), daily, "updatedAt")
          : daily;
        window.Store.replaceAll(mergedDaily);
        snapshotState.daily = true;
        changed = true;
      }
    } catch (e) { /* 快照缺失不影响主流程 */ }

    try {
      if (review && window.MRStore) {
        var mergedReview = Object.keys(window.MRStore.getAll() || {}).length
          ? mergeRecords(window.MRStore.getAll(), review, "updatedAt")
          : review;
        window.MRStore.replaceAll(mergedReview);
        snapshotState.review = true;
        changed = true;
      }
    } catch (e) { /* 忽略 */ }

    try {
      if (biweekly && window.BWStore) {
        var mergedBw = Object.keys(window.BWStore.getAll() || {}).length
          ? mergeRecords(window.BWStore.getAll(), biweekly, "updatedAt", true)
          : biweekly;
        window.BWStore.replaceAll(mergedBw);
        snapshotState.biweekly = true;
        changed = true;
      }
    } catch (e) { /* 忽略 */ }

    return changed;
  }

  /**
   * 首次加载时灌入快照，分两段：
   *   ① 先读站点自带的本地快照（同源、快），立即渲染，避免首屏空白或闪种子数据；
   *   ② 再尝试远端快照（JSONP），拿到后覆盖并重渲染。
   * 远端失败时停留 ①，页面照样可用。
   */
  async function applySnapshot(onPartial) {
    if (snapshotState.tried) return snapshotState;
    snapshotState.tried = true;
    if (!window.Snapshot) return snapshotState;

    // ① 本地快照
    try {
      var localDaily = await window.Snapshot.loadDaily();
      var localReview = await window.Snapshot.loadReview();
      var localBw = await window.Snapshot.loadBiweekly();
      if (applySnapshotData(localDaily, localReview, localBw) && typeof onPartial === "function") {
        try { onPartial(); } catch (e) { /* 渲染回调异常不影响后续 */ }
      }
    } catch (e) { /* 忽略 */ }

    // ② 数据包快照（data/snap.js，最权威，覆盖上一步读到的分文件结果）
    //    数据源已改为站点自有域名，不再用 isRemote() 区分远端/本地：
    //    只要合并包能解析出数据就应用，避免沿用旧判断导致数据不被覆盖。
    try {
      var bundledDaily = await window.Snapshot.loadDaily();
      if (bundledDaily && Object.keys(bundledDaily).length) {
        var bundledReview = await window.Snapshot.loadReview();
        var bundledBw = await window.Snapshot.loadBiweekly();
        applySnapshotData(bundledDaily, bundledReview, bundledBw);
        // 不管数据有无变化都刷新状态，否则徽标会停在旧文案
        if (typeof onPartial === "function") {
          try { onPartial(); } catch (e) { /* 忽略 */ }
        }
      }
    } catch (e) { /* 忽略 */ }

    return snapshotState;
  }


  /**
   * 徽标口径。
   *
   * 数据源已改为站点自有域名：前端读的 data/* 就是随本次发布固化下来的最新数据，
   * 不再有"远端 / 本地"之分，所以能拿到快照即视为最新，避免旧徽标把最新数据
   * 误标成"静态快照"而让人以为没更新。
   */
  function snapStatus() {
    var hasData = Boolean(snapshotAny());
    return {
      kind: hasData ? "live" : "snapshot",
      message: hasData ? "已加载最新数据" : "暂无数据"
    };
  }

  /**
   * 读取失败时的状态：有快照兜底就不能显示红色「同步异常」。
   *
   * 云端已停用，轮询每 12 秒必然失败；若无条件 setStatus("error")，页面明明
   * 正常展示快照数据，徽标却变红，让人误以为坏了。这里只在「连快照都没有」
   * 时才报错 —— 那种情况页面确实是空的。
   */
  function statusOnPullFail() {
    if (snapshotAny()) {
      var st = snapStatus();
      setStatus(st.kind, st.message);
      return;
    }
    setStatus("error");
  }

  /** 记录一次同步任务，供 UI 等待同步完成后给出准确提示 */
  function trackSync(promise) {
    var entry = promise.then(
      function (r) { return r; },
      function (e) { return { ok: false, error: (e && e.message) || "同步失败" }; }
    );
    pendingSyncs.push(entry);
    entry.then(function () {
      var i = pendingSyncs.indexOf(entry);
      if (i >= 0) pendingSyncs.splice(i, 1);
    });
    return entry;
  }

  /** 等待所有已触发的同步结束，返回是否全部成功 */
  function flushSyncs() {
    // 本地模式：没有云端同步任务，直接视为成功，避免导入/删除后误报失败
    if (LOCAL_MODE) return Promise.resolve({ ok: true, local: true });
    var list = pendingSyncs.slice();
    return Promise.all(list).then(function (results) {
      var failed = results.filter(function (r) { return r && r.ok === false; });
      return failed.length
        ? { ok: false, error: failed[0].error || lastError || "同步失败" }
        : { ok: true };
    });
  }

  /**
   * 注册数据仓库变更钩子：任何 add/remove 都即时写入/删除云端共享数据。
   * replaceAll 由 pull() 调用，仓库层不触发钩子，因此不会形成回推循环。
   */
  function installChangeHandlers() {
    // 本地模式：数据只存浏览器，不再回写云端，也就不注册任何回推钩子
    if (LOCAL_MODE) return;
    if (window.Store && typeof window.Store.setChangeHandler === "function") {
      window.Store.setChangeHandler(function (type, key) {
        if (!sdkReady) return;
        pollingPaused = true;
        var task = type === "add" ? pushDate(key) : type === "remove" ? deleteDate(key) : null;
        if (!task) { pollingPaused = false; return; }
        trackSync(task).then(function () { pollingPaused = false; });
      });
    }
    if (window.BWStore && typeof window.BWStore.setChangeHandler === "function") {
      window.BWStore.setChangeHandler(function (type, key) {
        if (!sdkReady) return;
        pollingPaused = true;
        var task = type === "add" ? pushBiweekly(key) : type === "remove" ? deleteBiweekly(key) : null;
        if (!task) { pollingPaused = false; return; }
        trackSync(task).then(function () { pollingPaused = false; });
      });
    }
    if (window.MRStore && typeof window.MRStore.setChangeHandler === "function") {
      window.MRStore.setChangeHandler(function (type, key) {
        if (!sdkReady) return;
        pollingPaused = true;
        var task = type === "add" ? pushMaterialReview(key) : type === "remove" ? deleteMaterialReview(key) : null;
        if (!task) { pollingPaused = false; return; }
        trackSync(task).then(function () { pollingPaused = false; });
      });
    }
  }

  /** 把服务端行映射为看板数据结构 */
  function rowToRecord(row) {
    return {
      rows: row.rows || [],
      dayTotal: row.day_total == null ? null : Number(row.day_total),
      dayRecords: row.day_records == null ? (row.rows || []).length : Number(row.day_records),
      top20Total: row.top20_total == null ? null : Number(row.top20_total),
      groupAgg: row.group_agg || null,
      // 归类签名：规则增删人员后据此重算分组结果。
      // 历史数据没有这个字段（为 null），重算时自动跳过并在界面说明。
      groupSigs: row.group_sigs || null,
      source: row.source || "云端共享",
      updatedAt: row.updated_at || ""
    };
  }

  function recordToRow(date, record) {
    return {
      stat_date: date,
      rows: record.rows,
      day_total: record.dayTotal,
      day_records: record.dayRecords,
      top20_total: record.top20Total,
      group_agg: record.groupAgg || null,
      group_sigs: record.groupSigs || null,
      source: record.source,
      updated_at: record.updatedAt
    };
  }

  /** 从云端拉取全部日期数据（公开读取，无需登录）；指纹未变化时跳过全量传输 */
  async function pull(opts) {
    opts = opts || {};
    if (!sdkReady) return { ok: false, error: "云端未就绪" };

    // 增量判断：只取 stat_date + updated_at，指纹一致说明数据没变，不拉全量大字段
    var prevSig = metaSig.daily;
    if (!opts.force && prevSig && hasLocalData(window.Store)) {
      var meta = await fetchMeta(META.daily);
      if (meta.ok && meta.sig === prevSig) {
        lastError = "";
        return { ok: true, changed: false, skipped: true, count: Object.keys(window.Store.getAll()).length };
      }
    }

    var result = await cloud.database.from(TABLE).select("*").order("stat_date", { ascending: true });
    if (result.error) {
      lastError = result.error.message || "云端数据读取失败";
      statusOnPullFail();
      return { ok: false, error: lastError };
    }
    var remoteRows = result.data || [];
    // 云端无数据时绝不覆盖本地已有数据，避免访客打开后首页空白
    if (!remoteRows.length) {
      var localSnapshot = window.Store.getAll();
      if (localSnapshot && Object.keys(localSnapshot).length) {
        setStatus("cloud", opts.silent ? "" : "云端暂无数据，已保留本地数据", false);
        return { ok: true, count: Object.keys(localSnapshot).length, changed: false };
      }
    }
    var dates = {};
    remoteRows.forEach(function (row) { dates[row.stat_date] = rowToRecord(row); });
    window.Store.replaceAll(dates);
    var nextSig = sigFromRows(remoteRows, "stat_date");
    var changed = prevSig !== nextSig;
    metaSig.daily = nextSig;
    saveSigCache();
    lastError = "";
    setStatus("cloud", opts.silent ? "" : "已从云端同步 " + Object.keys(dates).length + " 个日期", changed);
    return { ok: true, count: Object.keys(dates).length, changed: changed };
  }

  /** 把某个日期写入云端共享数据（按 owner+日期 覆盖） */
  async function pushDate(date) {
    if (!sdkReady) return { ok: false, error: "云端未就绪" };
    var record = window.Store.getData(date);
    if (!record) return { ok: false, error: "本地无该日期数据" };
    var result = await cloud.database
      .from(TABLE)
      .upsert(recordToRow(date, record), { onConflict: "owner_id,stat_date" });
    if (result.error) {
      lastError = result.error.message || "云端写入失败";
      setStatus("error");
      return { ok: false, error: lastError };
    }
    lastError = "";
    setStatus("cloud", "已实时同步到云端");
    return { ok: true };
  }

  async function deleteDate(date) {
    if (!sdkReady) return { ok: false, error: "云端未就绪" };
    var result = await cloud.database.from(TABLE).delete().eq("stat_date", date).select();
    if (result.error) {
      lastError = result.error.message || "云端删除失败";
      setStatus("error");
      return { ok: false, error: lastError };
    }
    lastError = "";
    setStatus("cloud", "已从云端删除");
    return { ok: true };
  }

  /** ---------- 双周新素材 2000+ 数据 ---------- */

  function bwRowToRecord(row) {
    return {
      rows: row.rows || [],
      total: row.total == null ? null : Number(row.total),
      materialCount: row.material_count == null ? (row.rows || []).length : Number(row.material_count),
      threshold: row.threshold == null ? 2000 : Number(row.threshold),
      dateRange: row.date_range || "",
      creationRange: row.creation_range || "",
      source: row.source || "云端共享",
      updatedAt: row.updated_at || ""
    };
  }

  function bwRecordToRow(period, record) {
    // 云端只存压缩统计，2000+ 条明细不再逐条上云
    var payload = window.StatsCompact ? window.StatsCompact.forCloud(record, "biweekly") : record.rows;
    return {
      period: period,
      rows: payload,
      total: record.total,
      material_count: record.materialCount,
      threshold: record.threshold,
      date_range: record.dateRange,
      creation_range: record.creationRange,
      source: record.source,
      updated_at: record.updatedAt
    };
  }

  async function pullBiweekly(opts) {
    opts = opts || {};
    if (!window.BWStore) return { ok: true, count: 0 }; // 每日页面不加载双周仓库
    if (!sdkReady) return { ok: false, error: "云端未就绪" };

    var prevSig = metaSig.biweekly;
    if (!opts.force && prevSig && hasLocalData(window.BWStore)) {
      var meta = await fetchMeta(META.biweekly);
      if (meta.ok && meta.sig === prevSig) {
        lastError = "";
        return { ok: true, changed: false, skipped: true, count: Object.keys(window.BWStore.getAll()).length };
      }
    }

    var result = await cloud.database.from(BW_TABLE).select("*").order("period", { ascending: true });
    if (result.error) {
      lastError = result.error.message || "双周数据读取失败";
      statusOnPullFail();
      return { ok: false, error: lastError };
    }
    var remoteRows = result.data || [];
    // 云端无数据时绝不覆盖本地已有数据，避免访客打开后页面空白
    if (!remoteRows.length) {
      var localSnapshot = window.BWStore.getAll();
      if (localSnapshot && Object.keys(localSnapshot).length) {
        setStatus("cloud", opts.silent ? "" : "云端暂无数据，已保留本地数据", false);
        return { ok: true, count: Object.keys(localSnapshot).length, changed: false };
      }
    }
    var periods = {};
    remoteRows.forEach(function (row) {
      if (row.period) {
        var remote = bwRowToRecord(row);
        periods[row.period] = preferLocalDetail(remote, window.BWStore.getData(row.period), "biweekly");
      }
    });
    window.BWStore.replaceAll(periods);
    var nextSig = sigFromRows(remoteRows, "period");
    var changed = prevSig !== nextSig;
    metaSig.biweekly = nextSig;
    saveSigCache();
    lastError = "";
    setStatus("cloud", opts.silent ? "" : "云端数据已同步", changed);
    return { ok: true, count: Object.keys(periods).length, changed: changed };
  }

  async function pushBiweekly(period) {
    if (!sdkReady) return { ok: false, error: "云端未就绪" };
    var record = window.BWStore.getData(period);
    if (!record) return { ok: false, error: "本地无该周期数据" };
    var result = await cloud.database
      .from(BW_TABLE)
      .upsert(bwRecordToRow(period, record), { onConflict: "owner_id,period" });
    if (result.error) {
      lastError = result.error.message || "双周数据写入失败";
      setStatus("error");
      return { ok: false, error: lastError };
    }
    lastError = "";
    setStatus("cloud", "已实时同步到云端");
    return { ok: true };
  }

  async function deleteBiweekly(period) {
    if (!sdkReady) return { ok: false, error: "云端未就绪" };
    var result = await cloud.database.from(BW_TABLE).delete().eq("period", period).select();
    if (result.error) {
      lastError = result.error.message || "双周数据删除失败";
      setStatus("error");
      return { ok: false, error: lastError };
    }
    lastError = "";
    setStatus("cloud", "已从云端删除");
    return { ok: true };
  }

  /** ---------- 每日新过审素材 ---------- */

  function mrRowToRecord(row) {
    return {
      rows: row.rows || [],
      source: row.source || "云端共享",
      updatedAt: row.updated_at || "",
      keptCount: row.kept_count == null ? null : Number(row.kept_count),
      removedCount: row.removed_count == null ? 0 : Number(row.removed_count)
    };
  }

  function mrRecordToRow(reviewDate, record) {
    // 云端只存压缩统计（数量/方向分布/精简CID索引），明细保留在本地，避免逐条素材撑大云库
    var payload = window.StatsCompact ? window.StatsCompact.forCloud(record, "review") : record.rows;
    return {
      review_date: reviewDate,
      rows: payload,
      source: record.source,
      updated_at: record.updatedAt,
      kept_count: record.keptCount,
      removed_count: record.removedCount
    };
  }

  async function pullMaterialReview(opts) {
    opts = opts || {};
    if (!window.MRStore) return { ok: true, count: 0 }; // 其他页面不加载该仓库
    if (!sdkReady) return { ok: false, error: "云端未就绪" };

    var prevSig = metaSig.review;
    if (!opts.force && prevSig && hasLocalData(window.MRStore)) {
      var meta = await fetchMeta(META.review);
      if (meta.ok && meta.sig === prevSig) {
        lastError = "";
        return { ok: true, changed: false, skipped: true, count: Object.keys(window.MRStore.getAll()).length };
      }
    }

    var result = await cloud.database.from(MR_TABLE).select("*").order("review_date", { ascending: true });
    if (result.error) {
      lastError = result.error.message || "新过审素材读取失败";
      statusOnPullFail();
      return { ok: false, error: lastError };
    }
    var remoteRows = result.data || [];
    // 云端无数据时绝不覆盖本地已有数据，避免访客打开后页面空白
    if (!remoteRows.length) {
      var localSnapshot = window.MRStore.getAll();
      if (localSnapshot && Object.keys(localSnapshot).length) {
        setStatus("cloud", opts.silent ? "" : "云端暂无数据，已保留本地数据", false);
        return { ok: true, count: Object.keys(localSnapshot).length, changed: false };
      }
    }
    var dates = {};
    remoteRows.forEach(function (row) {
      if (row.review_date) {
        var remote = mrRowToRecord(row);
        dates[row.review_date] = preferLocalDetail(remote, window.MRStore.getData(row.review_date), "review");
      }
    });
    window.MRStore.replaceAll(dates);
    var nextSig = sigFromRows(remoteRows, "review_date");
    var changed = prevSig !== nextSig;
    metaSig.review = nextSig;
    saveSigCache();
    lastError = "";
    setStatus("cloud", opts.silent ? "" : "云端数据已同步", changed);
    return { ok: true, count: Object.keys(dates).length, changed: changed };
  }

  async function pushMaterialReview(reviewDate) {
    if (!sdkReady) return { ok: false, error: "云端未就绪" };
    var record = window.MRStore.getData(reviewDate);
    if (!record) return { ok: false, error: "本地无该日期数据" };
    var result = await cloud.database
      .from(MR_TABLE)
      .upsert(mrRecordToRow(reviewDate, record), { onConflict: "owner_id,review_date" });
    if (result.error) {
      lastError = result.error.message || "新过审素材写入失败";
      setStatus("error");
      return { ok: false, error: lastError };
    }
    lastError = "";
    setStatus("cloud", "已实时同步到云端");
    return { ok: true };
  }

  async function deleteMaterialReview(reviewDate) {
    if (!sdkReady) return { ok: false, error: "云端未就绪" };
    var result = await cloud.database.from(MR_TABLE).delete().eq("review_date", reviewDate).select();
    if (result.error) {
      lastError = result.error.message || "新过审素材删除失败";
      setStatus("error");
      return { ok: false, error: lastError };
    }
    lastError = "";
    setStatus("cloud", "已从云端删除");
    return { ok: true };
  }

  /** 首次启动时把本机数据合并到云端（云端已有的不覆盖），之后以云端为准 */
  async function mergeLocalToCloud() {
    var remote = await cloud.database.from(TABLE).select("stat_date");
    if (remote.error) return { ok: false, error: remote.error.message || "云端数据读取失败" };
    var remoteDates = {};
    (remote.data || []).forEach(function (row) { remoteDates[row.stat_date] = true; });

    var pushed = 0;
    var dates = window.Store.getDates();
    for (var i = 0; i < dates.length; i++) {
      if (remoteDates[dates[i]]) continue;
      var record = window.Store.getData(dates[i]);
      var write = await cloud.database.from(TABLE).upsert(recordToRow(dates[i], record), {
        onConflict: "owner_id,stat_date"
      });
      if (write.error) return { ok: false, error: write.error.message };
      pushed++;
    }
    return { ok: true, pushed: pushed };
  }

  async function mergeLocalBiweeklyToCloud() {
    if (!window.BWStore) return { ok: true, pushed: 0 };
    var remote = await cloud.database.from(BW_TABLE).select("period");
    if (remote.error) return { ok: false, error: remote.error.message || "双周云端数据读取失败" };
    var remotePeriods = {};
    (remote.data || []).forEach(function (row) { remotePeriods[row.period] = true; });

    var pushed = 0;
    var periods = window.BWStore.getPeriods();
    for (var i = 0; i < periods.length; i++) {
      if (remotePeriods[periods[i]]) continue;
      var record = window.BWStore.getData(periods[i]);
      var write = await cloud.database.from(BW_TABLE).upsert(bwRecordToRow(periods[i], record), {
        onConflict: "owner_id,period"
      });
      if (write.error) return { ok: false, error: write.error.message };
      pushed++;
    }
    return { ok: true, pushed: pushed };
  }

  async function mergeLocalMaterialReviewToCloud() {
    if (!window.MRStore) return { ok: true, pushed: 0 };
    var remote = await cloud.database.from(MR_TABLE).select("review_date");
    if (remote.error) return { ok: false, error: remote.error.message || "新过审素材云端读取失败" };
    var remoteDates = {};
    (remote.data || []).forEach(function (row) { remoteDates[row.review_date] = true; });

    var pushed = 0;
    var dates = window.MRStore.getAllDates(); // 含 __history__
    for (var i = 0; i < dates.length; i++) {
      if (remoteDates[dates[i]]) continue;
      var record = window.MRStore.getData(dates[i]);
      var write = await cloud.database.from(MR_TABLE).upsert(mrRecordToRow(dates[i], record), {
        onConflict: "owner_id,review_date"
      });
      if (write.error) return { ok: false, error: write.error.message };
      pushed++;
    }
    return { ok: true, pushed: pushed };
  }

  /**
   * 轮询调度：正常 12 秒一次；连续失败时指数退避（12s→24s→48s→96s→180s 封顶），
   * 成功后立刻恢复正常频率。云端异常（欠费/隔离/超时）时不再每 12 秒反复打接口。
   */
  function schedulePoll(delay) {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(runPoll, delay == null ? pollInterval : delay);
  }

  async function pollOnce(force) {
    if (pollingPaused || pendingSyncs.length) return true; // 本地写入进行中，本轮跳过不算失败
    if (document.hidden) return true; // 页面不可见不拉取，省云端读次数
    var opts = { silent: true, force: Boolean(force) };
    var results = await Promise.all([
      pull(opts).catch(function (e) { return { ok: false, error: e && e.message }; }),
      pullBiweekly(opts).catch(function (e) { return { ok: false, error: e && e.message }; }),
      pullMaterialReview(opts).catch(function (e) { return { ok: false, error: e && e.message }; })
    ]);
    return results.every(function (r) { return r && r.ok; });
  }

  async function runPoll() {
    pollTimer = null;
    pollCycles++;
    // 兜底：updated_at 仅到分钟精度，同一分钟内多次导入可能指纹相同。
    // 每 25 轮（约 5 分钟）强制全量同步一次，保证最终一致。
    var force = pollCycles % 25 === 0;
    var ok = false;
    try { ok = await pollOnce(force); } catch (e) { ok = false; }
    if (ok) {
      pollFails = 0;
      pollInterval = POLL_INTERVAL;
    } else {
      pollFails = Math.min(pollFails + 1, 6);
      pollInterval = Math.min(POLL_INTERVAL * Math.pow(2, pollFails), POLL_MAX_INTERVAL);
    }
    schedulePoll(pollInterval);
  }

  /** 定时拉取：让其他设备/访客的更新自动出现在当前页面 */
  function startPolling() {
    if (!sdkReady) return;
    if (!pollTimer) schedulePoll(POLL_INTERVAL);
    if (startPolling._bound) return;
    startPolling._bound = true;
    // 切回页面时立即刷新一次，并把退避重置回正常频率
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) return;
      pollFails = 0;
      pollInterval = POLL_INTERVAL;
      if (pollingPaused || pendingSyncs.length) return;
      pollOnce().then(function (ok) {
        if (!ok) {
          pollFails = 1;
          pollInterval = Math.min(POLL_INTERVAL * 2, POLL_MAX_INTERVAL);
        }
        schedulePoll(pollInterval);
      });
    });
  }

  /** 启动：初始化 → 静态快照兜底 → 注册变更钩子 → 合并初始数据 → 拉取 → 开始轮询 */
  async function bootstrap(changeCallback) {
    if (changeCallback) onChange = changeCallback;
    installChangeHandlers();
    loadSigCache();

    // 本地模式：只加载快照（本地→远端），完全不碰云端数据库
    if (LOCAL_MODE) {
      await applySnapshot(function () {
        var st0 = snapStatus(); setStatus(st0.kind, st0.message, true);
      });
      // 远端可能比本地慢：等它加载结束再定状态，否则徽标会停在「静态快照」
      if (window.Snapshot && typeof window.Snapshot.waitRemote === "function") {
        try {
          await window.Snapshot.waitRemote();
          var rDaily = await window.Snapshot.loadDaily();
          var rReview = await window.Snapshot.loadReview();
          var rBw = await window.Snapshot.loadBiweekly();
          applySnapshotData(rDaily, rReview, rBw);
        } catch (e) { /* 远端不可用则保持本地快照 */ }
      }
      var stLocal = snapStatus();
      setStatus(stLocal.kind, stLocal.message, true);
      return { error: "", local: true, snapshot: snapshotAny() };
    }

    // 先灌入静态快照：本地快照先到先渲染，远端快照随后覆盖，云端停用也能立刻有数据
    await applySnapshot(function () {
      var st0 = snapStatus(); setStatus(st0.kind, st0.message, true);
    });
    var hasSnapshotData = snapshotAny();

    if (!initClient()) {
      // SDK 都没加载成功：有快照就用快照，摘掉错误状态避免无意义告警
      if (hasSnapshotData) {
        var st1 = snapStatus(); setStatus(st1.kind, st1.message);
        return { error: "", snapshot: true };
      }
      setStatus("error");
      return { error: lastError };
    }

    setStatus("syncing");
    // 双周/新过审页面不加载每日种子数据，跳过每日数据的本地合并，避免空数据覆盖云端
    var skipDailySeed = window.BW_PAGE || window.MR_PAGE;
    var seeded = skipDailySeed ? { ok: true, pushed: 0 } : await mergeLocalToCloud();
    if (!seeded.ok) {
      lastError = seeded.error || "云端数据初始化失败";
      // 有快照数据时不报错：页面照常展示，只是标记为快照来源
      if (hasSnapshotData) {
        var st2 = snapStatus(); setStatus(st2.kind, st2.message);
        startPolling();
        return { error: "", snapshot: true, pushed: 0 };
      }
      setStatus("error");
      // 初始化失败同样启动退避轮询，云端恢复后自动重连，无需用户刷新
      startPolling();
      return { error: lastError };
    }
    var bwSeeded = await mergeLocalBiweeklyToCloud();
    var mrSeeded = await mergeLocalMaterialReviewToCloud();
    var bwError = bwSeeded.ok ? "" : bwSeeded.error;
    var mrError = mrSeeded.ok ? "" : mrSeeded.error;
    var pulled = await pull({ silent: true });
    var bwPulled = await pullBiweekly({ silent: true });
    var mrPulled = await pullMaterialReview({ silent: true });
    var syncError = !pulled.ok ? pulled.error
      : (bwError || (mrError || (!bwPulled.ok ? bwPulled.error : (!mrPulled.ok ? mrPulled.error : ""))));

    // 有静态快照时，云端异常不再视为致命错误：页面已有数据可看，只是标记来源为快照
    if (syncError && hasSnapshotData) {
      lastError = syncError;
      var st3 = snapStatus(); setStatus(st3.kind, st3.message);
      startPolling();
      return {
        error: "",
        snapshot: true,
        pushed: seeded.pushed || 0,
        bwPushed: bwSeeded.pushed || 0,
        mrPushed: mrSeeded.pushed || 0
      };
    }

    if (syncError) lastError = syncError;
    setStatus(syncError ? "error" : "cloud", syncError ? "" : "已连接云端 · 实时共享");
    // 首次连接失败也启动轮询（带退避）：云端恢复后无需刷新页面即可自动重新连上
    startPolling();
    return {
      error: syncError,
      pushed: seeded.pushed || 0,
      bwPushed: bwSeeded.pushed || 0,
      mrPushed: mrSeeded.pushed || 0
    };
  }

  /** 轮询飞书同步队列，等待监听脚本真正写入完成后再提示成功 */
  /** 查询 Supabase 队列里某条请求的处理状态 */
  async function readSupabaseStatus(cfg, id) {
    var url = cfg.supabaseUrl.replace(/\/+$/, "") +
      "/rest/v1/sync_queue?select=id,status,last_error&id=eq." + encodeURIComponent(id);
    var res = await fetch(url, {
      headers: {
        "apikey": cfg.supabaseAnonKey,
        "Authorization": "Bearer " + cfg.supabaseAnonKey
      }
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    var data = await res.json();
    return Array.isArray(data) ? data[0] : data;
  }

  async function waitFeishuSync(id, opts) {
    opts = opts || {};
    var interval = opts.interval || 2000;
    var maxAttempts = opts.maxAttempts || 60; // 最长等待约 2 分钟
    if (!id) return { ok: false, error: "同步任务编号缺失" };

    // 下载式请求：本地没有状态可查，直接告知已提交
    if (lastEnqueueVia === "download") {
      return { ok: false, pending: true, error: "同步请求已生成（已下载到「下载」文件夹），处理完成后会写入飞书" };
    }

    // Supabase 队列：请求已入队，实际写入由本地脚本执行
    var cfg = await loadSupabaseConfig();
    if (cfg && lastEnqueueVia === "supabase") {
      for (var k = 0; k < maxAttempts; k++) {
        await new Promise(function (resolve) { setTimeout(resolve, interval); });
        var task = null;
        try { task = await readSupabaseStatus(cfg, id); } catch (e) { continue; }
        if (!task) continue;
        if (task.status === "done") return { ok: true };
        if (task.status === "failed") {
          return { ok: false, error: task.last_error || "写入飞书失败" };
        }
      }
      return { ok: false, pending: true, error: "同步请求已排队，处理完成后会写入飞书" };
    }

    for (var i = 0; i < maxAttempts; i++) {
      await new Promise(function (resolve) { setTimeout(resolve, interval); });
      if (!sdkReady) return { ok: false, error: "云端未就绪" };
      var result = await cloud.database.from("feishu_sync_queue")
        .select("id,status,last_error").eq("id", id);
      if (result.error) return { ok: false, error: result.error.message || "同步状态读取失败" };
      var cloudTask = (result.data || [])[0];
      if (!cloudTask) return { ok: false, error: "找不到同步任务" };
      if (cloudTask.status === "done") return { ok: true };
      if (cloudTask.status === "failed") {
        return { ok: false, error: cloudTask.last_error || "写入飞书失败" };
      }
    }
    return { ok: false, error: "同步任务仍在处理中，请稍后在飞书表格查看" };
  }

  /** 写入飞书同步队列：按钮点击后提交一条待同步任务，由本地监听脚本消费 */
  /** 云端队列不可用时的引导命令（同步改由本地脚本读快照写入飞书） */
  var FEISHU_HINT = {
    top20: "python3 scripts/process_sync_queue.py",
    biweekly: "python3 scripts/process_sync_queue.py",
    review: "python3 scripts/process_sync_queue.py"
  };

  /**
   * Supabase 同步队列（云端停用后的替代方案）。
   * 连接信息由 scripts/set_supabase.py 写入 data/config.json（anon key 本就是公开设计）。
   */
  var sbConfig = null;
  var sbConfigPromise = null;

  function loadSupabaseConfig() {
    if (sbConfig) return Promise.resolve(sbConfig);
    if (sbConfigPromise) return sbConfigPromise;
    sbConfigPromise = fetch("data/config.json", { cache: "no-store" })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (cfg) {
        sbConfig = cfg && cfg.supabaseUrl && cfg.supabaseAnonKey ? cfg : null;
        return sbConfig;
      })
      .catch(function () { return null; });
    return sbConfigPromise;
  }

  /** 往 Supabase 队列写一条同步请求 */
  async function enqueueSupabase(cfg, board, targetDate) {
    var url = cfg.supabaseUrl.replace(/\/+$/, "") + "/rest/v1/sync_queue";
    var res = await fetch(url, {
      method: "POST",
      headers: {
        "apikey": cfg.supabaseAnonKey,
        "Authorization": "Bearer " + cfg.supabaseAnonKey,
        "Content-Type": "application/json",
        "Prefer": "return=representation"
      },
      body: JSON.stringify({ board: board, target_date: targetDate })
    });
    if (!res.ok) {
      var detail = "";
      try { detail = (await res.text()).slice(0, 160); } catch (e) { /* 忽略 */ }
      throw new Error("HTTP " + res.status + (detail ? "：" + detail : ""));
    }
    var data = null;
    try { data = await res.json(); } catch (e) { /* 忽略 */ }
    var id = Array.isArray(data) && data[0] ? data[0].id : (data && data.id);
    return id;
  }

  /**
   * 下载式同步请求：不依赖任何第三方队列。
   * 浏览器触发下载不需要权限，请求文件落到「下载」文件夹，
   * 由 scripts/watch_download_queue.py 扫描处理后写入飞书。
   */
  var lastEnqueueVia = "";

  function downloadSyncRequest(board, targetDate) {
    var payload = {
      board: board,
      target_date: targetDate,
      created_at: new Date().toISOString(),
      source: "dashboard"
    };
    var stamp = String(Date.now());
    // 文件名净化：双周周期形如 2026-11-06~2026-11-25，波浪号在部分系统/工具链上会被转义或报错
    var safeDate = String(targetDate == null ? "" : targetDate)
      .replace(/[~]/g, "_")
      .replace(/[\\/:*?"<>|]/g, "-");
    var name = "dashboard-sync-" + board + "-" + safeDate + "-" + stamp + ".json";
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      try { document.body.removeChild(a); URL.revokeObjectURL(url); } catch (e) { /* 忽略 */ }
    }, 1000);
    return name;
  }

  async function enqueueFeishuSync(board, targetDate, rows) {
    // 1) 优先走 Supabase 队列（配置后点按钮即入队）
    var cfg = await loadSupabaseConfig();
    if (cfg) {
      try {
        var id = await enqueueSupabase(cfg, board, targetDate);
        lastEnqueueVia = "supabase";
        return { ok: true, id: id, via: "supabase" };
      } catch (e) {
        return {
          ok: false,
          error: "同步请求提交失败：" + (e && e.message || e),
          hint: FEISHU_HINT[board] || ""
        };
      }
    }

    // 2) 未配置 Supabase：生成同步请求文件（落到下载目录，由本地脚本处理）
    try {
      var fileName = downloadSyncRequest(board, targetDate);
      lastEnqueueVia = "download";
      return { ok: true, via: "download", fileName: fileName, id: "local-" + Date.now() };
    } catch (e) {
      return {
        ok: false,
        error: "无法生成同步请求：" + (e && e.message || e),
        hint: FEISHU_HINT[board] || ""
      };
    }
  }

  return {
    bootstrap: bootstrap,
    available: available,
    error: error,
    enqueueFeishuSync: enqueueFeishuSync,
    waitFeishuSync: waitFeishuSync,
    /** 本次页面是否已用静态快照兜底（供各页面决定是否把云端异常降级为提示） */
    isSnapshot: snapshotAny,
    /** 是否处于本地模式（云端已停用） */
    isLocalMode: function () { return LOCAL_MODE; },
    pushDate: pushDate,
    deleteDate: deleteDate,
    flushSyncs: flushSyncs,
    pull: pull,
    pushBiweekly: pushBiweekly,
    deleteBiweekly: deleteBiweekly,
    pullBiweekly: pullBiweekly,
    pushMaterialReview: pushMaterialReview,
    deleteMaterialReview: deleteMaterialReview,
    pullMaterialReview: pullMaterialReview,
    setOnChange: function (fn) { onChange = fn; }
  };
})();
