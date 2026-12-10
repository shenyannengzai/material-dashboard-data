/**
 * 每日新过审素材看板模块（注册器见 js/registry.js）
 * 数据维度：审核状态更新日期 / 素材CID / 素材名称 / 素材方向
 *
 * 「审核状态更新日期」= 这批素材归到的目标日（今天拉出来的新过审素材就归今天）。
 * 素材自身的创建日不参与展示，也不影响归桶。
 *
 * 云端为节省空间只存压缩统计（数量 + 方向分布 + 精简CID索引），
 * 因此本页支持两种数据形态：
 *   - 完整明细（本机导入后、或历史遗留全量数据）：展示逐条名单
 *   - 压缩统计（云端回传）：展示方向分布统计表，同样支持一键复制
 */
(function () {
  var filter = { search: "", direction: "" };

  /**
   * 测试用「错误素材」剔除 —— 展示层兜底。
   *
   * 导入链路（页面手工导入 / scripts/import_review_net.py 自动导入）都已剔除，
   * 这里再挡一次是防止三个口子漏进来：
   *   1) 历史遗留的旧日期桶（导入器改造之前录的）
   *   2) 云端/快照里别人机器上传的记录
   *   3) 素材改名后才带上「错误素材」的存量行
   * 用户口径是「看板筛选出的名单默认剔除错误素材」，所以这一层不能只依赖导入。
   */
  function isErrorMaterial(r) {
    var name = String((r && r.name) || "");
    var dir = String((r && r.direction) || "");
    return name.indexOf("错误素材") !== -1 || dir.indexOf("错误素材") !== -1;
  }

  /** 取当前记录里可用于展示的行：已剔除错误素材 */
  function visibleRows(record) {
    var rows = (record || {}).rows || [];
    return rows.filter(function (r) { return !isErrorMaterial(r); });
  }

  /** 方向归一化：优先走取数规则引擎，并从素材名称取原始片段重算，规则修改后实时生效 */
  function dirOf(r) {
    if (window.RuleEngine && typeof window.RuleEngine.directionOf === "function") {
      return window.RuleEngine.directionOf({ "素材名称": r.name, "素材方向": r.direction });
    }
    return Utils.cleanDirection(r.direction || "未分类");
  }

  var COPY_COLUMNS = [
    { key: "reviewDate", label: "审核状态更新日期" },
    { key: "cid", label: "素材CID" },
    { key: "name", label: "素材名称" },
    { key: "direction", label: "素材方向", transform: Utils.cleanDirection }
  ];
  var STAT_COLUMNS = [
    { key: "name", label: "素材方向" },
    { key: "count", label: "素材数量" },
    { key: "shareText", label: "数量占比" }
  ];

  /**
   * 统计口径。明细记录先剔掉错误素材再统计，保证「卡片数字 = 名单行数」。
   * 压缩统计（云端回传，只有 count/dirs 没有逐条 rows）无从过滤，只能照原样用；
   * 那种形态下污染在源头，这里挡不住，只能靠导入链路保证干净。
   */
  function statsOf(record) {
    if (window.StatsCompact && window.StatsCompact.isCompact(record)) {
      return window.StatsCompact.statsOf(record, "review");
    }
    var clean = { rows: visibleRows(record), removedCount: (record || {}).removedCount || 0 };
    return window.StatsCompact
      ? window.StatsCompact.statsOf(clean, "review")
      : { count: clean.rows.length, total: 0, dropped: clean.removedCount, dirs: [] };
  }

  /** 把方向统计转成可复制的行 */
  function statRows(stats) {
    var total = stats.count || 1;
    return (stats.dirs || []).map(function (d) {
      return {
        name: d.name,
        count: d.count,
        shareText: ((d.count / total) * 100).toFixed(2) + "%"
      };
    });
  }

  /* ---------- 模块 1：核心指标 ---------- */
  ModuleRegistry.register({
    id: "mr-kpi",
    title: "新过审核心指标",
    slot: "mrKpiModule",
    render: function (el, current) {
      var record = current.record;
      var stats = statsOf(record);
      var removed = stats.dropped || 0;

      var cards = [
        {
          label: "新过审素材数", color: "#2563eb",
          value: stats.count + " 条",
          sub: "审核日期 " + Utils.escapeHtml(current.date)
        },
        {
          label: "历史去重剔除", color: "#0d9488",
          value: removed + " 条",
          sub: "与去重汇总名单重复（滚动累积）"
        }
      ];

      el.innerHTML = '<div class="kpi-grid kpi-two">' + cards.map(function (c) {
        return '<div class="kpi-card" style="--accent-color:' + c.color + '">' +
          '<div class="kpi-label">' + c.label + '</div>' +
          '<div class="kpi-value">' + c.value + '</div>' +
          '<div class="kpi-sub">' + c.sub + '</div>' +
          '</div>';
      }).join("") + '</div>';
    }
  });

  /* ---------- 模块 2：素材明细 / 方向统计 ---------- */
  ModuleRegistry.register({
    id: "mr-table",
    title: "新过审素材明细",
    slot: "mrTableModule",
    render: function (el, current) {
      var record = current.record;
      var compact = window.StatsCompact && window.StatsCompact.isCompact(record);

      if (compact) { renderStats(el, current); return; }
      renderDetail(el, current);
    }
  });

  /** 压缩统计视图：按方向汇总数量与占比 */
  function renderStats(el, current) {
    var stats = statsOf(current.record);
    var total = stats.count || 1;
    var rows = statRows(stats);

    el.innerHTML =
      '<div class="card">' +
        '<div class="card-head">' +
          '<div><h2>新过审素材方向统计</h2>' +
            '<p>云端仅保存统计口径（数量 / 方向分布），逐条明细不再占用云空间</p></div>' +
          '<div class="table-tools">' +
            '<span class="badge">' + stats.count + ' 条 · ' + rows.length + ' 个方向</span>' +
            '<button id="copyMrStatsBtn" class="btn btn-secondary btn-sm" type="button" title="复制方向统计表，带表头，可直接粘贴到 Excel / 表格">' +
              '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
                '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>' +
              '</svg>复制统计' +
            '</button>' +
          '</div>' +
        '</div>' +
        '<div class="card-body" style="padding:0">' +
          '<div class="table-wrap"><table class="data-table">' +
            '<thead><tr><th>素材方向</th><th class="num-cell">素材数量</th><th class="num-cell">数量占比</th></tr></thead>' +
            '<tbody>' + rows.map(function (r, i) {
              var tagClass = i % 3 === 1 ? " tag-alt" : (i % 3 === 2 ? " tag-alt2" : "");
              return '<tr>' +
                '<td><span class="tag' + tagClass + '">' + Utils.escapeHtml(Utils.cleanDirection(r.name)) + '</span></td>' +
                '<td class="num-cell">' + r.count + '</td>' +
                '<td class="num-cell">' + r.shareText + '</td>' +
              '</tr>';
            }).join("") + '</tbody>' +
            '<tfoot><tr>' +
              '<td><strong>合计</strong></td>' +
              '<td class="num-cell"><strong>' + stats.count + '</strong></td>' +
              '<td class="num-cell"><strong>100.00%</strong></td>' +
            '</tr></tfoot>' +
          '</table></div>' +
          '<div class="empty-state" style="padding:14px 16px;font-size:12.5px">' +
            '需要逐条素材名单时，重新导入对应日期的底表即可在本机查看完整明细（不会再次上传云端）。' +
          '</div>' +
        '</div>' +
      '</div>';

    window.TableCopy.bind("copyMrStatsBtn", STAT_COLUMNS, function () { return rows; });
  }

  /** 完整明细视图 */
  function renderDetail(el, current) {
    // 展示层兜底剔除「错误素材」：导入链路已过滤，这里再挡一次，
    // 保证任何来源的数据（历史桶 / 他人快照 / 改名存货）都不会出现在名单里。
    var rows = visibleRows(current.record);
    var dirs = [];
    rows.forEach(function (r) {
      var d = dirOf(r);
      if (dirs.indexOf(d) === -1) dirs.push(d);
    });
    if (filter.direction && dirs.indexOf(filter.direction) === -1) filter.direction = "";

    el.innerHTML =
      '<div class="card">' +
        '<div class="card-head">' +
          '<div><h2>每日新过审素材名单</h2>' +
            '<p>已对历史过审素材去重 · 审核状态更新日期对应原表「审核状态」中的 approved 日期</p></div>' +
          '<div class="table-tools">' +
            '<span class="badge">' + rows.length + ' 条</span>' +
            '<input id="mrSearchInput" class="input" type="search" placeholder="搜索素材名称 / CID" value="' + Utils.escapeHtml(filter.search) + '">' +
            '<select id="mrDirectionFilter" class="input" aria-label="按素材方向筛选">' +
              '<option value="">全部素材方向</option>' +
              dirs.map(function (d) {
                return '<option value="' + Utils.escapeHtml(d) + '"' + (filter.direction === d ? ' selected' : '') + '>' + Utils.escapeHtml(d) + '</option>';
              }).join("") +
            '</select>' +
            '<button id="copyMrBtn" class="btn btn-secondary btn-sm" type="button" title="复制当前视图的 4 个数据维度，带表头，可直接粘贴到 Excel / 表格">' +
              '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
                '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>' +
              '</svg>复制表格' +
            '</button>' +
          '</div>' +
        '</div>' +
        '<div class="card-body" id="mrTableBody" style="padding:0">' +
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
        var okQ = !q || (r.name || "").toLowerCase().indexOf(q) !== -1 || (r.cid || "").toLowerCase().indexOf(q) !== -1;
        return okDir && okQ;
      });
    }

    /* 分批渲染：单日素材可达 400+ 行，一次性铺开会让文档高度从 900px
     * 瞬间涨到 2 万 px，表现为换页时「页面跳一下」，也拖慢首屏。
     * 先渲染第一页，其余点「加载更多」追加。 */
    var PAGE_SIZE = 50;
    var shown = PAGE_SIZE;

    function rowHtml(r, i) {
      var tagClass = i % 3 === 1 ? " tag-alt" : (i % 3 === 2 ? " tag-alt2" : "");
      return '<tr>' +
        '<td class="date-cell">' + Utils.escapeHtml(r.reviewDate) + '</td>' +
        '<td class="cid-cell" title="' + Utils.escapeHtml(r.cid) + '">' + Utils.escapeHtml(r.cid) + '</td>' +
        '<td class="name-cell"><span class="name-text" title="' + Utils.escapeHtml(r.name) + '">' + Utils.escapeHtml(r.name) + '</span></td>' +
        '<td><span class="tag' + tagClass + '">' + Utils.escapeHtml(dirOf(r)) + '</span></td>' +
      '</tr>';
    }

    function drawBody(keepShown) {
      var body = document.getElementById("mrTableBody");
      if (!body) return;
      var filtered = filteredRows();
      if (!keepShown) shown = PAGE_SIZE;
      if (!filtered.length) {
        body.innerHTML = '<div class="empty-state"><strong>没有匹配的素材</strong>试试更换筛选条件或清空搜索关键词</div>';
        return;
      }

      var slice = filtered.slice(0, shown);
      var rest = filtered.length - slice.length;

      body.innerHTML =
        '<div class="table-wrap"><table class="data-table">' +
        '<thead><tr>' +
          '<th>审核状态更新日期</th><th>素材CID</th><th>素材名称</th><th>素材方向</th>' +
        '</tr></thead><tbody>' +
        slice.map(rowHtml).join("") +
        '</tbody></table></div>' +
        '<div class="table-more">' +
          '<span class="table-more-count">已显示 ' + slice.length + ' / ' + filtered.length + ' 条</span>' +
          (rest > 0
            ? '<button id="mrLoadMore" class="btn btn-ghost btn-sm" type="button">加载更多（还有 ' + rest + ' 条）</button>'
            : '') +
        '</div>';

      var more = document.getElementById("mrLoadMore");
      if (more) more.addEventListener("click", function () {
        shown += PAGE_SIZE * 2;
        drawBody(true);
      });
    }

    drawBody();
    var searchEl = document.getElementById("mrSearchInput");
    var dirEl = document.getElementById("mrDirectionFilter");
    if (searchEl) searchEl.addEventListener("input", function () { filter.search = this.value; drawBody(); });
    if (dirEl) dirEl.addEventListener("change", function () { filter.direction = this.value; drawBody(); });
    window.TableCopy.bind("copyMrBtn", COPY_COLUMNS, filteredRows);
  }

})();
