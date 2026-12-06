/**
 * 每日 TOP20 看板模块（注册器见 js/registry.js）
 */
(function () {
  var PALETTE = ["#2563eb", "#0d9488", "#d97706", "#7c3aed", "#db2777", "#0891b2", "#65a30d", "#4f46e5"];

  /** 按素材方向聚合消耗；方向归一化优先走取数规则引擎，规则修改后实时重算 */
  function dirOf(row) {
    if (window.RuleEngine && typeof window.RuleEngine.directionOf === "function") {
      return window.RuleEngine.directionOf(row);
    }
    return Utils.cleanDirection(row["素材方向"] || "未分类");
  }

  /** 按素材方向聚合消耗；保留完整方向名（含 LUNA_ 前缀） */
  function directionStats(rows) {
    var map = {};
    rows.forEach(function (r) {
      var d = dirOf(r);
      if (!map[d]) map[d] = { amount: 0, count: 0 };
      map[d].amount += Number(r["消耗"]) || 0;
      map[d].count++;
    });
    return Object.keys(map).map(function (d) {
      return { name: d, amount: map[d].amount, count: map[d].count };
    }).sort(function (a, b) { return b.amount - a.amount; });
  }

  /** KPI 宽卡里的迷你分布条 */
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
    id: "kpi",
    title: "核心指标",
    slot: "kpiModule",
    render: function (el, current) {
      var rows = current.record.rows;
      var top20Total = current.record.top20Total || 0;
      var dayTotal = current.record.dayTotal;
      var dirStats = directionStats(rows);

      var cards = [
        {
          label: "当日总消耗", color: "#2563eb",
          value: dayTotal == null ? "—" : Utils.compact(dayTotal),
          sub: dayTotal == null
            ? "当前仅含 TOP20 数据，导入原始消耗表可显示"
            : "全日 " + (current.record.dayRecords || rows.length).toLocaleString("zh-CN") + " 条素材记录"
        },
        {
          label: "TOP20 消耗合计", color: "#0d9488",
          value: Utils.compact(top20Total),
          sub: "占全日消耗 " + (dayTotal ? Utils.pct(top20Total / dayTotal) : "—")
        },
        {
          label: "素材方向消耗分布", color: "#7c3aed", wide: true,
          value: dirStats.length + " 个方向",
          sub: distributionSub(dirStats, top20Total)
        }
      ];

      el.innerHTML =
        '<div class="kpi-grid">' + cards.map(function (c) {
          return '<div class="kpi-card' + (c.wide ? ' kpi-wide' : '') + '" style="--accent-color:' + c.color + '">' +
            '<div class="kpi-label">' + c.label + '</div>' +
            '<div class="kpi-value">' + c.value + '</div>' +
            '<div class="kpi-sub">' + c.sub + '</div>' +
            '</div>';
        }).join("") + '</div>';
    }
  });

  /* ---------- 模块 2：TOP20 素材表格 ---------- */
  var tableFilter = { search: "", direction: "" };
  var COPY_COLUMNS = [
    { key: "墨攻数据拉取时间", label: "墨攻数据拉取时间" },
    { key: "素材cid", label: "素材cid" },
    { key: "素材名称", label: "素材名称" },
    { key: "消耗", label: "消耗", numeric: true },
    { key: "素材方向", label: "素材方向", transform: function (v) {
        return window.RuleEngine && window.RuleEngine.normalizeDirection
          ? window.RuleEngine.normalizeDirection(v) : Utils.cleanDirection(v);
      } }
  ];

  ModuleRegistry.register({
    id: "top20-table",
    title: "TOP20 素材明细",
    slot: "tableModule",
    render: function (el, current) {
      var rows = current.record.rows;
      var dirs = [];
      rows.forEach(function (r) {
        var d = dirOf(r);
        if (dirs.indexOf(d) === -1) dirs.push(d);
      });
      if (tableFilter.direction && dirs.indexOf(tableFilter.direction) === -1) tableFilter.direction = "";

      el.innerHTML =
        '<div class="card">' +
          '<div class="card-head">' +
            '<div><h2>TOP20 素材明细</h2><p>按消耗降序排列 · 数据维度与墨攻原始表一一对应</p></div>' +
            '<div class="table-tools">' +
              '<input id="searchInput" class="input" type="search" placeholder="搜索素材名称 / CID" value="' + Utils.escapeHtml(tableFilter.search) + '">' +
              '<select id="directionFilter" class="input" aria-label="按素材方向筛选">' +
                '<option value="">全部素材方向</option>' +
                dirs.map(function (d) {
                  return '<option value="' + Utils.escapeHtml(d) + '"' + (tableFilter.direction === d ? ' selected' : '') + '>' + Utils.escapeHtml(d) + '</option>';
                }).join("") +
              '</select>' +
              '<button id="copyTop20Btn" class="btn btn-secondary btn-sm" type="button" title="复制当前视图的 5 个数据维度，带表头，可直接粘贴到 Excel / 表格">' +
                '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
                  '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>' +
                '</svg>复制表格' +
              '</button>' +
            '</div>' +
          '</div>' +
          '<div class="card-body" id="tableBody" style="padding:0"></div>' +
        '</div>';

      function filteredRows() {
        var q = tableFilter.search.trim().toLowerCase();
        return rows.filter(function (r) {
          var okDir = !tableFilter.direction || dirOf(r) === tableFilter.direction;
          var okQ = !q || (r["素材名称"] || "").toLowerCase().indexOf(q) !== -1 || (r["素材cid"] || "").toLowerCase().indexOf(q) !== -1;
          return okDir && okQ;
        });
      }

      function drawBody() {
        var body = document.getElementById("tableBody");
        if (!body) return;
        var filtered = filteredRows();
        var max = rows.length ? Math.max.apply(null, rows.map(function (r) { return Number(r["消耗"]) || 0; })) : 1;
        var total = current.record.top20Total || 0;

        if (!filtered.length) {
          body.innerHTML = '<div class="empty-state"><strong>没有匹配的素材</strong>试试更换筛选条件或清空搜索关键词</div>';
          return;
        }

        body.innerHTML =
          '<div class="table-wrap"><table class="data-table">' +
          '<thead><tr>' +
            '<th class="rank-cell">排名</th><th>墨攻数据拉取时间</th><th>素材cid</th><th>素材名称</th>' +
            '<th class="spend-cell">消耗</th><th>素材方向</th>' +
          '</tr></thead><tbody>' +
          filtered.map(function (r) {
            var rank = rows.indexOf(r) + 1;
            var rankClass = rank <= 3 ? " rank-" + rank : "";
            var spend = Number(r["消耗"]) || 0;
            var share = total ? spend / total : 0;
            var tagClass = rank <= 3 ? "" : (rank % 3 === 1 ? " tag-alt" : (rank % 3 === 2 ? " tag-alt2" : ""));
            return '<tr>' +
              '<td class="rank-cell"><span class="rank' + rankClass + '">' + rank + '</span></td>' +
              '<td>' + Utils.escapeHtml(r["墨攻数据拉取时间"]) + '</td>' +
              '<td class="cid-cell" title="' + Utils.escapeHtml(r["素材cid"]) + '">' + Utils.escapeHtml(r["素材cid"]) + '</td>' +
              '<td class="name-cell"><span class="name-text" title="' + Utils.escapeHtml(r["素材名称"]) + '">' + Utils.escapeHtml(r["素材名称"]) + '</span></td>' +
              '<td class="spend-cell"><span class="spend-value">' + Utils.money(spend) + '</span>' +
                '<div class="spend-bar-track"><div class="spend-bar-fill" style="width:' + (max ? (spend / max) * 100 : 0).toFixed(1) + '%"></div></div>' +
                '<span class="share-text">占 TOP20 ' + Utils.pct(share) + '</span>' +
              '</td>' +
              '<td><span class="tag' + tagClass + '">' + Utils.escapeHtml(dirOf(r)) + '</span></td>' +
            '</tr>';
          }).join("") +
          '</tbody></table></div>';
      }

      drawBody();
      var searchEl = document.getElementById("searchInput");
      var dirEl = document.getElementById("directionFilter");
      if (searchEl) {
        searchEl.addEventListener("input", function () { tableFilter.search = this.value; drawBody(); });
      }
      if (dirEl) {
        dirEl.addEventListener("change", function () { tableFilter.direction = this.value; drawBody(); });
      }
      window.TableCopy.bind("copyTop20Btn", COPY_COLUMNS, filteredRows);
    }
  });

})();
