/**
 * 分组结果重算（2026-12-08）
 *
 * 背景：分组聚合 groupAgg 是**导入那一刻**按当时规则算好、随记录存下来的。
 * 之后在「取数逻辑修改器」里增删小组人员，它不会自动跟着变——
 * 被删的人仍然留在 byCode 里却没有列显示，加的人则无从归位。
 *
 * 现在导入时会同时存一份「归类签名」（store.js 的 groupSigs），
 * 保留了当初的归类依据而不只是结论。本模块用它在**当前**规则下重算，
 * 口径与 buildGroupAgg 完全一致（已用 35 天真实底表逐日比对，差额 0）。
 *
 * 设计取舍：
 * - **不自动跑**。规则一改就重算 35 天数据，会让保存操作卡顿，
 *   而且用户可能只是临时试试规则。改为保存后提示、点一下才执行。
 * - **只算得出结果的日期**。历史数据没有 groupSigs，跳过并在结果里列出，
 *   界面明确说明「这些日期需要重新导入底表才能重算」，不假装成功。
 * - 重算后写回本机并回推云端，其他访问者拉到的是同一份结果。
 */
(function () {
  "use strict";

  /** 可重算的日期（带签名）与被排除的日期（缺签名） */
  function scan() {
    var dates = (window.Store && window.Store.getDates()) || [];
    var ready = [], missing = [];
    dates.forEach(function (d) {
      var rec = window.Store.getData(d);
      if (window.RuleEngine && window.RuleEngine.hasGroupSigs(rec)) ready.push(d);
      else missing.push(d);
    });
    return { ready: ready, missing: missing };
  }

  /** 是否有任何可重算的日期 */
  function canRecalc() {
    return scan().ready.length > 0;
  }

  /**
   * 某个代号在最近一天里覆盖了多少比例的消耗。
   *
   * 说明：这个比例单独看**不能**判断好坏。`xb`（代理星邦，客户要求的素材前缀）
   * 覆盖 99.8%，但它从没进过规则，也永远不该进——规则里没有它，
   * 「先检索规则内的人名、不含就归其他」这套逻辑会自动把这类素材正确放好。
   * 真正要防的是另一回事：**把这种结构性前缀误加进规则**。判断见 suspiciousCodes。
   */
  function shareOfCode(code) {
    var c = String(code || "").toLowerCase();
    if (!c) return 0;
    var dates = scan().ready;
    if (!dates.length) return 0;
    // 用最新一天有签名的数据当样本，量级最有代表性
    var rec = window.Store.getData(dates[0]);
    var sig = rec && rec.groupSigs;
    if (!sig || !sig.sigs) return 0;
    var hit = 0, all = 0;
    sig.sigs.forEach(function (row) {
      var tokens = String(row[0]).split("-");
      all += Number(row[1]) || 0;
      if (tokens.indexOf(c) !== -1) hit += Number(row[1]) || 0;
    });
    return all > 0 ? hit / all : 0;
  }

  /** 样本里该 token 的形态：出现在几条里、在哪些位置、是否恒在首位 */
  function shapeOfCode(code) {
    var c = String(code || "").toLowerCase();
    var dates = scan().ready;
    if (!c || !dates.length) return null;
    var rec = window.Store.getData(dates[0]);
    var sig = rec && rec.groupSigs;
    if (!sig || !sig.sigs) return null;

    var rowsHit = 0, rowsAll = 0, posCount = {}, firstPos = 0, amtHit = 0, amtAll = 0;
    sig.sigs.forEach(function (row) {
      var tokens = String(row[0]).split("-");
      var amt = Number(row[1]) || 0;
      rowsAll++; amtAll += amt;
      var at = tokens.indexOf(c);
      if (at === -1) return;
      rowsHit++; amtHit += amt;
      posCount[at] = (posCount[at] || 0) + 1;
      if (at === 0) firstPos++;
    });
    if (!rowsHit) return null;
    var positions = Object.keys(posCount).map(Number);
    return {
      code: c,
      rowsHit: rowsHit,
      rowsAll: rowsAll,
      rowShare: rowsHit / rowsAll,       // 出现在多少比例的素材里
      amountShare: amtAll ? amtHit / amtAll : 0,
      posCount: posCount,
      distinctPos: positions.length,
      alwaysFirst: firstPos === rowsHit, // 是否恒在素材名首位
      firstShare: firstPos / rowsHit
    };
  }

  /**
   * 判断一个「准备加进规则」的代号是不是真的像人名。
   *
   * 为什么这么判：`xb`（代理前缀）、`剪辑制作`（固定字段）这类词有个共同特征——
   * **恒定出现在同一位置、几乎每条素材都有**。它们对归属没有区分度，
   * 加进规则只会让某个人凭空拿走整个团队的量（xb 会吞掉 99.99%）。
   *
   * 反过来，真人代号（tqx、yao、win、cyan）的覆盖比例都很低（0.1%~1.3%），
   * 位置也浮动。所以只看「占比高」会误伤正常的词，必须结合「位置是否恒定」。
   *
   * 注意这不是安全机制，只是提醒：规则里没有的代号本来就不会被认领，
   * 用户手动加进去是主动行为，我们只负责在入口把明显的结构性前缀标出来。
   */
  function suspiciousCodes(codes) {
    var out = [];
    (codes || []).forEach(function (code) {
      var sh = shapeOfCode(code);
      if (!sh) return;
      // 覆盖超过七成素材、且恒在首位（或位置种类极少）→ 结构性前缀，不是人名
      var structural = sh.rowShare >= 0.7 && (sh.alwaysFirst || sh.distinctPos <= 2);
      if (structural) {
        out.push({
          code: code,
          share: sh.amountShare,
          rowShare: sh.rowShare,
          reason: sh.alwaysFirst
            ? "几乎每条素材都以它开头，像是代理/渠道前缀"
            : "几乎每条素材都有它，像是固定字段"
        });
      }
    });
    return out.sort(function (a, b) { return b.rowShare - a.rowShare; });
  }

  /**
   * 执行重算。
   * opts.dates  指定日期（默认全部可重算日期）
   * opts.onProgress(done, total, date) 进度回调
   * 返回 { ok, updated, skipped, failed, error? }
   */
  function run(opts) {
    opts = opts || {};
    var info = scan();
    var targets = opts.dates || info.ready;
    // 只处理确实带签名的
    targets = targets.filter(function (d) {
      return window.RuleEngine.hasGroupSigs(window.Store.getData(d));
    });

    var updated = [], failed = [];
    for (var i = 0; i < targets.length; i++) {
      var d = targets[i];
      try {
        var rec = window.Store.getData(d);
        var next = window.RuleEngine.rebuildGroupAggFromSigs(rec.groupSigs);
        if (!next) { failed.push({ date: d, error: "签名无法解析" }); continue; }
        // 保留原文案字段，只换分组结果
        var merged = {};
        for (var k in rec) {
          if (Object.prototype.hasOwnProperty.call(rec, k)) merged[k] = rec[k];
        }
        merged.groupAgg = next;
        // addData 会触发云端回推（store 的 changeHandler），所以用它会自动同步
        window.Store.addData(d, merged);
        updated.push(d);
      } catch (e) {
        failed.push({ date: d, error: (e && e.message) || String(e) });
      }
      if (typeof opts.onProgress === "function") {
        opts.onProgress(i + 1, targets.length, d);
      }
    }

    return {
      ok: failed.length === 0,
      updated: updated,
      skipped: info.missing,
      failed: failed,
      error: failed.length ? (failed.length + " 个日期重算失败") : ""
    };
  }

  /**
   * 补齐 groupSigs（2026-12-10 性能优化配套）。
   *
   * 主看板为提速改读精简包 snap-daily.js，那里**不含 groupSigs**
   * （37 天共 363 KB，占精简包 54%，而主看板渲染只用现成的 groupAgg）。
   * 但精简包会经 Store.replaceAll 落进 localStorage，等用户切到
   * 「取数逻辑修改器」时，本地记录就没有签名了 —— 重算会全部判成
   * 「缺签名」，看起来像功能坏了。
   *
   * 所以这里补一次：发现签名缺失就悄悄拉完整包 snap.js 换上。
   * 只在真要重算时才付这个代价（按需 1.3 MB），主看板不受影响。
   */
  var backfilled = null;

  function ensureSigs() {
    if (backfilled) return backfilled;

    function lacks() {
      var dates = (window.Store && window.Store.getDates()) || [];
      if (!dates.length) return true;          // 还没数据，交给上层判空
      return dates.some(function (d) {
        var rec = window.Store.getData(d);
        return rec && !(window.RuleEngine && window.RuleEngine.hasGroupSigs(rec));
      });
    }

    // 签名齐全（或拿的是完整包）就不用补
    if (!lacks()) {
      backfilled = Promise.resolve(false);
      return backfilled;
    }
    if (!window.Snapshot || !window.Snapshot.loadFullBundle) {
      backfilled = Promise.resolve(false);
      return backfilled;
    }

    backfilled = window.Snapshot.loadFullBundle().then(function (full) {
      var daily = full && full.daily;
      if (!daily) return false;
      // 用完整包的 daily 覆盖：签名优先，避免精简包里缺字段的版本占住
      if (window.Store) window.Store.replaceAll(daily);
      return true;
    }).catch(function () {
      backfilled = null;   // 失败不钉死，下次还能再试
      return false;
    });
    return backfilled;
  }

  window.GroupRecalc = {
    scan: scan,
    canRecalc: canRecalc,
    run: run,
    ensureSigs: ensureSigs,
    shareOfCode: shareOfCode,
    shapeOfCode: shapeOfCode,
    suspiciousCodes: suspiciousCodes
  };
})();
