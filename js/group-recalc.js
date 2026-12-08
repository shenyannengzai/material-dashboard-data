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
   * 为什么需要这个：代号和人名在系统里长得一模一样。
   * 「xb」是渠道前缀、「剪辑制作」是固定标签，可在匹配逻辑里它们和真人代号「tqx」没有区别——
   * 一旦误把前缀当人名加进规则，它会一次性抢走当天绝大部分消耗（实测 xb 会吞掉 98%）。
   * 重算本身是精确的，但错的是输入，所以加之前先照一下这个比例。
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

  /**
   * 重算前照一下：覆盖比例过高的代号大概率不是「人」，而是渠道前缀/固定标签。
   * 返回可疑清单，交由界面提醒用户确认。
   */
  function suspiciousCodes(codes, threshold) {
    var lim = threshold == null ? 0.3 : threshold;
    var out = [];
    (codes || []).forEach(function (code) {
      var share = shareOfCode(code);
      if (share >= lim) out.push({ code: code, share: share });
    });
    return out.sort(function (a, b) { return b.share - a.share; });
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

  window.GroupRecalc = {
    scan: scan,
    canRecalc: canRecalc,
    run: run,
    shareOfCode: shareOfCode,
    suspiciousCodes: suspiciousCodes
  };
})();
