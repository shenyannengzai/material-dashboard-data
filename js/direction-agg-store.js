/**
 * 全量底表方向聚合加载器。
 *
 * daily.json 出于体积只保留当日 TOP20 明细（rows），因此「分方向数据」若直接
 * 统计 rows，合计只是 TOP20 消耗（约 1/4），远小于当日总消耗 dayTotal。
 * 本模块加载由 scripts/build_direction_agg.py 从每日消耗底表 CSV 生成的聚合
 * （原始方向 → 消耗/条数），供分方向表格使用，合计 == dayTotal。
 *
 * 数据来源优先级：
 *   1) 远端 snap.js 里的 __SNAPSHOT__.directionAgg（随站点发布，线上用它）
 *   2) 本地 data/direction-agg.json（本地/离线兜底）
 *
 * 存的是「原始方向」，展示时由 RuleEngine.statsFromAgg 按当前取数规则实时归一化，
 * 因此修改取数规则后分方向数据仍会实时跟随。
 */
window.DirectionAgg = (function () {
  "use strict";

  var data = null;        // { date: { dirs, total, count } }
  var loaded = false;
  var listeners = [];
  var promise = null;

  /* 本机新增/覆盖的方向聚合持久化键。
     为什么需要它：put() 以前只写内存，刷新页面后刚导入那天的聚合就丢了，
     分方向表会退化为该日 TOP20 口径（合计只剩约 1/4）；线上导入后由
     AutoPublish 打包 snap.js 时，也只有持久化过才拿得到这批数据。 */
  var LS_KEY = "wb_direction_agg_v1";

  function readPersisted() {
    try {
      var raw = localStorage.getItem(LS_KEY);
      if (!raw) return {};
      var obj = JSON.parse(raw);
      return obj && typeof obj === "object" ? obj : {};
    } catch (e) { return {}; }
  }

  function persist() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(data || {})); }
    catch (e) { /* 容量不足时仅保留内存态 */ }
  }

  /** 把持久化数据补进已加载集合（同日期以已加载的为准，只补缺口） */
  function mergePersisted() {
    var saved = readPersisted();
    var keys = Object.keys(saved);
    if (!keys.length) return false;
    if (!data) data = {};
    var changed = false;
    keys.forEach(function (d) {
      if (!data[d] || !data[d].dirs) { data[d] = saved[d]; changed = true; }
    });
    return changed;
  }

  function notify() {
    listeners.forEach(function (fn) {
      try { fn(); } catch (e) { /* 单个渲染异常不影响其它 */ }
    });
  }

  function adopt(obj) {
    if (!obj || typeof obj !== "object") return false;
    // 兼容两种结构：{dates:{...}} 与直接的 {date:{...}}
    var dates = obj.dates && typeof obj.dates === "object" ? obj.dates : obj;
    if (!Object.keys(dates).length) return false;
    data = dates;
    loaded = true;
    notify();
    return true;
  }

  function loadLocal() {
    return fetch("data/direction-agg.json", { cache: "no-store" })
      .then(function (res) { return res.ok ? res.json() : null; })
      .catch(function () { return null; });
  }

  function waitRemote() {
    // 远端 snap.js 由 Snapshot 模块以 <script> 注入；最多等 1.5s，超时用本地。
    return new Promise(function (resolve) {
      var waited = 0;
      var timer = setInterval(function () {
        var s = window.__SNAPSHOT__;
        if (s && s.directionAgg && Object.keys(s.directionAgg).length) {
          clearInterval(timer);
          resolve(s.directionAgg);
        } else if (waited >= 1500) {
          clearInterval(timer);
          resolve(null);
        }
        waited += 100;
      }, 100);
    });
  }

  function load() {
    if (promise) return promise;
    promise = waitRemote().then(function (remote) {
      if (remote && adopt(remote)) { mergePersisted(); notify(); return true; }
      return loadLocal().then(function (local) {
        var ok = adopt(local);
        mergePersisted();
        notify();
        return ok || loaded;
      });
    }).catch(function () { return false; });
    return promise;
  }

  return {
    load: load,
    isLoaded: function () { return loaded; },
    get: function (date) { return data && data[date] ? data[date] : null; },
    getAll: function () { return data || {}; },
    onChange: function (fn) { if (typeof fn === "function") listeners.push(fn); },
    /** 导入新底表时写入某天的聚合（本机即时生效，并持久化，刷新不丢） */
    put: function (date, value) {
      if (!value) return;
      // 每次写入前都把已持久化的历史日期并进来（只补缺口，不覆盖），
      // 避免「只导了一天就把其余日期冲掉」。
      if (!data) data = {};
      mergePersisted();
      data[date] = value;
      loaded = true;
      persist();
      notify();
    },
    /** 供渲染层判断：某日期是否有全量底表聚合 */
    has: function (date) { return !!(data && data[date] && data[date].dirs); },
    /**
     * 合并多个日期的聚合为一个（供周/月视图），返回 {dirs,total,count,days,missing} 或 null。
     * 只要所选周期内有任意一天存在全量底表聚合就返回该部分（个别日期缺底表时
     * 不整周退化为 TOP20），并用 missing 记录缺失天数以便前端标注口径。
     */
    aggOfDates: function (dates) {
      if (!data || !dates || !dates.length) return null;
      var dirs = {}, total = 0, count = 0, days = 0, missing = [];
      for (var i = 0; i < dates.length; i++) {
        var slot = data[dates[i]];
        if (!slot || !slot.dirs) { missing.push(dates[i]); continue; }
        days++;
        Object.keys(slot.dirs).forEach(function (raw) {
          if (!dirs[raw]) dirs[raw] = { amount: 0, count: 0 };
          dirs[raw].amount += Number(slot.dirs[raw].amount) || 0;
          dirs[raw].count += Number(slot.dirs[raw].count) || 0;
        });
        total += Number(slot.total) || 0;
        count += Number(slot.count) || 0;
      }
      if (!days) return null;
      return { dirs: dirs, total: total, count: count, days: days, missing: missing };
    }
  };
})();
