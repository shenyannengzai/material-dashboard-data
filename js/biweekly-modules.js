/**
 * 双周新素材 2000+ 看板模块（注册器见 js/registry.js）
 *
 * 云端只存压缩统计（达标数 / 消耗合计 / 方向分布），避免 2000+ 条明细逐条占用云空间。
 * 本页支持两种数据形态：
 *   - 完整明细（本机导入后、或历史遗留全量数据）：展示逐条名单 + 消耗占比
 *   - 压缩统计（云端回传）：展示方向消耗统计表，同样支持一键复制
 */
(function () {
  var PALETTE = ["#2563eb", "#0d9488", "#d97706", "#7c3aed", "#db2777", "#0891b2", "#65a30d", "#4f46e5"];
  var filter = { search: "", direction: "" };

  /** 方向归一化：优先走取数规则引擎，并从素材名称取原始片段重算，规则修改后实时生效 */
  function dirOf(r) {
    if (window.RuleEngine && typeof window.RuleEngine.directionOf === "function") {
      return window.RuleEngine.directionOf({ "素材名称": r["素材名称"], "素材方向": r["素材方向"] });
    }
    return Utils.cleanDirection(r["素材方向"] || "未分类");
  }

  var COPY_COLUMNS = [
    { key: "消耗日期", label: "消耗日期" },
    { key: "素材cid", label: "素材cid" },
    { key: "素材名称", label: "素材名称" },
    { key: "消耗", label: "消耗", numeric: true },
    { key: "素材方向", label: "素材方向", transform: Utils.cleanDirection }
  ];
  var STAT_COLUMNS = [
    { key: "name", label: "素材方向" },
    { key: "count", label: "素材数量" },
    { key: "amount", label: "消耗", numeric: true },
    { key: "shareText", label: "消耗占比" }
  ];

  function statsOf(record) {
    return window.StatsCompact
      ? window.StatsCompact.statsOf(record, "biweekly")
      : {
          count: ((record || {}).rows || []).length,
          total: (record || {}).total || 0,
          dirs: []
        };
  }

  /** 把方向统计转成可复制的行 */
  function statRows(stats) {
    var total = stats.total || 1;
    return (stats.dirs || []).map(function (d) {
      return {
        name: d.name,
        count: d.count,
        amount: d.amount,
        shareText: ((d.amount / total) * 100).toFixed(2) + "%"
      };
    });
  }

  function distributionSub(items, total) {
    if (!items.length) return "暂无方向数据";
    var max = items[0].amount || 1;
    var html = '<div class="kpi-dist">' + items.slice(0, 4).map(function (it, i) {
      return '<div class="kpi-dist-row">' +
        '<span class="kpi-dist-label" title="' + Utils.escapeHtml(it.name) + '">' + Utils.escapeHtml(it.name) + '</span>' +
        '<span class="kpi-dist-track"><span class="kpi-dist-fill" style="width:' + (it.amount / max * 100).toFixed(1) + '%;background:' + PALETTE[i % PALETTE.length] + '"></span></span>' +
        '<span class="kpi-dist-value">' + Utils.compact(it.amount) + ' · ' + Utils.pct(total ? it.amount / total : 0) + '</span>' +
      '</div>';
    }).join('') + '</div>';
    if (items.length > 4) html += '<div class="kpi-dist-more">另有 ' + (items.length - 4) + ' 个方向</div>';
    return html;
  }

  /* ---------- 模块 1：核心指标 ---------- */
  ModuleRegistry.register({
    id: "bw-kpi",
    title: "双周核心指标",
    slot: "bwKpiModule",
    render: function (el, current) {
      var record = current.record;
      var stats = statsOf(record);
      var total = record.total || stats.total || 0;

      var cards = [
        {
          label: "达标素材数", color: "#2563eb",
          value: stats.count + " 条",
          sub: "按素材 CID 合并后消耗 ≥ " + Utils.money(record.threshold == null ? 2000 : record.threshold)
        },
        {
          label: "达标消耗合计", color: "#0d9488",
          value: Utils.compact(total),
          sub: "覆盖消耗日期 " + Utils.escapeHtml(record.dateRange || "—")
        },
        {
          label: "素材方向消耗分布", color: "#7c3aed", wide: true,
          value: stats.dirs.length + " 个方向",
          sub: distributionSub(stats.dirs, total)
        }
      ];

      el.innerHTML = '<div class="kpi-grid">' + cards.map(function (c) {
        return '<div class="kpi-card' + (c.wide ? ' kpi-wide' : '') + '" style="--accent-color:' + c.color + '">' +
          '<div class="kpi-label">' + c.label + '</div>' +
          '<div class="kpi-value">' + c.value + '</div>' +
          '<div class="kpi-sub">' + c.sub + '</div>' +
          '</div>';
      }).join("") + '</div>';
    }
  });

  /* ---------- 模块 2：素材明细 / 方向统计 ---------- */
  ModuleRegistry.register({
    id: "bw-table",
    title: "双周素材明细",
    slot: "bwTableModule",
    render: function (el, current) {
      var compact = window.StatsCompact && window.StatsCompact.isCompact(current.record);
      if (compact) { renderStats(el, current); return; }
      renderDetail(el, current);
    }
  });

  /** 压缩统计视图：按方向汇总数量、消耗与占比 */
  function renderStats(el, current) {
    var stats = statsOf(current.record);
    var record = current.record;
    var total = record.total || stats.total || 0;
    var rows = statRows(stats);

    el.innerHTML =
      '<div class="card">' +
        '<div class="card-head">' +
          '<div><h2>双周新素材方向消耗统计</h2>' +
            '<p>云端仅保存统计口径（达标数 / 消耗 / 方向分布），逐条明细不再占用云空间</p></div>' +
          '<div class="table-tools">' +
            '<span class="badge">' + stats.count + ' 条 · ' + rows.length + ' 个方向</span>' +
            '<button id="copyBwStatsBtn" class="btn btn-secondary btn-sm" type="button" title="复制方向消耗统计表，带表头，可直接粘贴到 Excel / 表格">' +
              '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
                '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>' +
              '</svg>复制统计' +
            '</button>' +
          '</div>' +
        '</div>' +
        '<div class="card-body" style="padding:0">' +
          '<div class="table-wrap"><table class="data-table">' +
            '<thead><tr>' +
              '<th>素材方向</th><th class="num-cell">素材数量</th><th class="num-cell">消耗</th><th class="num-cell">消耗占比</th>' +
            '</tr></thead>' +
            '<tbody>' + rows.map(function (r, i) {
              var tagClass = i % 3 === 1 ? " tag-alt" : (i % 3 === 2 ? " tag-alt2" : "");
              return '<tr>' +
                '<td><span class="tag' + tagClass + '">' + Utils.escapeHtml(Utils.cleanDirection(r.name)) + '</span></td>' +
                '<td class="num-cell">' + r.count + '</td>' +
                '<td class="num-cell">' + Utils.money(r.amount) + '</td>' +
                '<td class="num-cell">' + r.shareText + '</td>' +
              '</tr>';
            }).join("") + '</tbody>' +
            '<tfoot><tr>' +
              '<td><strong>合计</strong></td>' +
              '<td class="num-cell"><strong>' + stats.count + '</strong></td>' +
              '<td class="num-cell"><strong>' + Utils.money(total) + '</strong></td>' +
              '<td class="num-cell"><strong>100.00%</strong></td>' +
            '</tr></tfoot>' +
          '</table></div>' +
          '<div class="empty-state" style="padding:14px 16px;font-size:12.5px">' +
            '需要逐条素材名单时，重新导入对应周期的底表即可在本机查看完整明细（不会再次上传云端）。' +
          '</div>' +
        '</div>' +
      '</div>';

    window.TableCopy.bind("copyBwStatsBtn", STAT_COLUMNS, function () { return rows; });
  }

  /** 完整明细视图 */
  function renderDetail(el, current) {
    var rows = current.record.rows || [];
    var dirs = [];
    rows.forEach(function (r) {
      var d = dirOf(r);
      if (dirs.indexOf(d) === -1) dirs.push(d);
    });
    if (filter.direction && dirs.indexOf(filter.direction) === -1) filter.direction = "";

    el.innerHTML =
      '<div class="card">' +
        '<div class="card-head">' +
          '<div><h2>双周新素材消耗 2000+ 明细</h2>' +
            '<p>按素材 CID 合并跨日期消耗后筛选 · 消耗日期对应原表「数据统计时间」</p></div>' +
          '<div class="table-tools">' +
            '<span class="badge">≥ ' + Utils.money(current.record.threshold == null ? 2000 : current.record.threshold) + '</span>' +
            '<input id="bwSearchInput" class="input" type="search" placeholder="搜索素材名称 / CID" value="' + Utils.escapeHtml(filter.search) + '">' +
            '<select id="bwDirectionFilter" class="input" aria-label="按素材方向筛选">' +
              '<option value="">全部素材方向</option>' +
              dirs.map(function (d) {
                return '<option value="' + Utils.escapeHtml(d) + '"' + (filter.direction === d ? ' selected' : '') + '>' + Utils.escapeHtml(d) + '</option>';
              }).join("") +
            '</select>' +
            '<button id="copyBwBtn" class="btn btn-secondary btn-sm" type="button" title="复制当前视图的 5 个数据维度，带表头，可直接粘贴到 Excel / 表格">' +
              '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
                '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>' +
              '</svg>复制表格' +
            '</button>' +
          '</div>' +
        '</div>' +
        '<div class="card-body" id="bwTableBody" style="padding:0">' +
          '<div class="table-skeleton">' +
            '<div class="table-skeleton-head"></div>' +
            '<div class="table-skeleton-rows"></div>' +
          '</div>' +
        '</div>' +
      '</div>';

    function filteredRows() {
      var q = filter.search.trim().toLowerCase();
      return rows.filter(function (r) {
        var okDir = !filter.direction || dirOf(r) === filter.direction;
        var okQ = !q || (r["素材名称"] || "").toLowerCase().indexOf(q) !== -1 || (r["素材cid"] || "").toLowerCase().indexOf(q) !== -1;
        return okDir && okQ;
      });
    }

    /* 分批渲染：双周榜 271 行一次性铺开会让文档高度瞬间翻十倍，
     * 换页时表现为「页面跳一下」。先渲染第一页，其余按需追加。 */
    var PAGE_SIZE = 50;
    var shown = PAGE_SIZE;

    function rowHtml(r, i, max, total) {
      var spend = Number(r["消耗"]) || 0;
      var share = total ? spend / total : 0;
      var tagClass = i % 3 === 1 ? " tag-alt" : (i % 3 === 2 ? " tag-alt2" : "");
      return '<tr>' +
        '<td class="date-cell">' + Utils.escapeHtml(r["消耗日期"]) + '</td>' +
        '<td class="cid-cell" title="' + Utils.escapeHtml(r["素材cid"]) + '">' + Utils.escapeHtml(r["素材cid"]) + '</td>' +
        '<td class="name-cell"><span class="name-text" title="' + Utils.escapeHtml(r["素材名称"]) + '">' + Utils.escapeHtml(r["素材名称"]) + '</span></td>' +
        '<td class="spend-cell"><span class="spend-value">' + Utils.money(spend) + '</span>' +
          '<div class="spend-bar-track"><div class="spend-bar-fill" style="width:' + (max ? (spend / max) * 100 : 0).toFixed(1) + '%"></div></div>' +
          '<span class="share-text">占合计 ' + Utils.pct(share) + '</span>' +
        '</td>' +
        '<td><span class="tag' + tagClass + '">' + Utils.escapeHtml(dirOf(r)) + '</span></td>' +
      '</tr>';
    }

    function drawBody(keepShown) {
      var body = document.getElementById("bwTableBody");
      if (!body) return;
      var filtered = filteredRows();
      if (!keepShown) shown = PAGE_SIZE;
      var max = rows.length ? Math.max.apply(null, rows.map(function (r) { return Number(r["消耗"]) || 0; })) : 1;
      var total = current.record.total || 0;

      if (!filtered.length) {
        body.innerHTML = '<div class="empty-state"><strong>没有匹配的素材</strong>试试更换筛选条件或清空搜索关键词</div>';
        return;
      }

      var slice = filtered.slice(0, shown);
      var rest = filtered.length - slice.length;

      body.innerHTML =
        '<div class="table-wrap"><table class="data-table">' +
        '<thead><tr>' +
          '<th>消耗日期</th><th>素材cid</th><th>素材名称</th><th class="spend-cell">消耗</th><th>素材方向</th>' +
        '</tr></thead><tbody>' +
        slice.map(function (r, i) { return rowHtml(r, i, max, total); }).join("") +
        '</tbody></table></div>' +
        '<div class="table-more">' +
          '<span class="table-more-count">已显示 ' + slice.length + ' / ' + filtered.length + ' 条</span>' +
          (rest > 0
            ? '<button id="bwLoadMore" class="btn btn-ghost btn-sm" type="button">加载更多（还有 ' + rest + ' 条）</button>'
            : '') +
        '</div>';

      var more = document.getElementById("bwLoadMore");
      if (more) more.addEventListener("click", function () {
        shown += PAGE_SIZE * 2;
        drawBody(true);
      });
    }

    drawBody();
    var searchEl = document.getElementById("bwSearchInput");
    var dirEl = document.getElementById("bwDirectionFilter");
    if (searchEl) searchEl.addEventListener("input", function () { filter.search = this.value; drawBody(); });
    if (dirEl) dirEl.addEventListener("change", function () { filter.direction = this.value; drawBody(); });
    window.TableCopy.bind("copyBwBtn", COPY_COLUMNS, filteredRows);
  }

})();
