/**
 * 大盘 top 份额占比 · top50 新素材占比
 * 导入 CSV 底表（消耗排名前 50 条素材），按 top50新素材模版.xlsx 的维度拆出
 * 代理区块（星邦/鲸鱼/品众/优矩/合计）与小组区块（一组/二组/三组/其他/合计）。
 * 指标：top50 数量 / 消耗 / 消耗占比、上上周数量 / 消耗 / 消耗占比、增减趋势。
 *
 * 小组归属优先使用「取数逻辑修改器」维护的 RuleEngine 口径，与 top500 面板一致；
 * 底表为单期快照，上上周与增减趋势列保留列位并标注待接入。
 */
(function () {
  "use strict";

  var ASSET_URL = "assets/top50-base-1107-1121.csv?v=1";
  var CACHE_KEY = "wb_top50_share_csv_v1";
  var DEFAULT_NAME = "11.7-11.21-top50新素材.csv";
  var TOP_N = 50;

  var AGENTS = [
    { key: "xingbang", label: "星邦" },
    { key: "jingyu", label: "鲸鱼" },
    { key: "pinzhong", label: "品众" },
    { key: "youju", label: "优矩" }
  ];

  var GROUPS = [
    { key: "g1", label: "一组" },
    { key: "g2", label: "二组" },
    { key: "g3", label: "三组" },
    { key: "other_group", label: "其他" }
  ];

  var rows = [];
  var sourceName = DEFAULT_NAME;
  var toastTimer = null;

  function $(id) { return document.getElementById(id); }

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function toast(message, isError) {
    var el = $("toast");
    if (!el) return;
    el.textContent = message;
    el.className = isError ? "toast error" : "toast";
    el.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 3600);
  }

  function num(value) {
    var n = Number(String(value == null ? "" : value).replace(/,/g, "").replace(/[¥%\s]/g, ""));
    return isFinite(n) ? n : 0;
  }

  function money(value) {
    return Number(value || 0).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function pct(fraction) {
    return (Number(fraction || 0) * 100).toFixed(2) + "%";
  }

  function dashCell() { return cell("—", "num-cell dash-cell"); }
  function cols(weights) {
    return '<colgroup>' + weights.map(function (w) { return '<col style="width:' + w + '%">'; }).join("") + '</colgroup>';
  }

  /** 解析带引号、逗号、BOM 与前置标题行的 CSV */
  function parseCSV(text) {
    var src = String(text || "").replace(/^\uFEFF/, "");
    var grid = [], row = [], field = "", inQuotes = false;
    for (var i = 0; i < src.length; i++) {
      var c = src.charAt(i);
      if (inQuotes) {
        if (c === '"') {
          if (src.charAt(i + 1) === '"') { field += '"'; i++; }
          else inQuotes = false;
        } else field += c;
      } else if (c === '"') {
        inQuotes = true;
      } else if (c === ",") {
        row.push(field); field = "";
      } else if (c === "\n") {
        row.push(field.replace(/\r$/, ""));
        if (row.some(function (x) { return String(x).trim(); })) grid.push(row);
        row = []; field = "";
      } else if (c !== "\r") {
        field += c;
      }
    }
    if (field || row.length) {
      row.push(field.replace(/\r$/, ""));
      if (row.some(function (x) { return String(x).trim(); })) grid.push(row);
    }
    return grid;
  }

  function normalizeRows(grid) {
    refreshGroupMap();
    var headerIndex = -1;
    for (var i = 0; i < Math.min(grid.length, 10); i++) {
      if (grid[i].some(function (v) { return String(v).trim() === "CID"; })) { headerIndex = i; break; }
    }
    if (headerIndex < 0) throw new Error("未找到包含 CID 的表头行，请确认导入的是底表 CSV");
    var headers = grid[headerIndex].map(function (v) { return String(v).trim(); });
    var need = ["CID", "所有者", "文件名", "消耗"];
    need.forEach(function (name) {
      if (headers.indexOf(name) === -1) throw new Error("底表缺少必需字段：" + name);
    });
    var result = [];
    for (var r = headerIndex + 1; r < grid.length; r++) {
      var cells = grid[r];
      var obj = {};
      headers.forEach(function (h, idx) { obj[h] = cells[idx] == null ? "" : String(cells[idx]).trim(); });
      if (!obj.CID) continue;
      result.push({
        cid: obj.CID,
        owner: obj["所有者"] || "",
        fileName: obj["文件名"] || "",
        spend: num(obj["消耗"]),
        agent: agentKey(obj["所有者"] || ""),
        group: groupKey(obj["文件名"] || "", obj["所有者"] || "")
      });
    }
    result.sort(function (a, b) { return b.spend - a.spend; });
    return result.slice(0, TOP_N);
  }

  function agentKey(owner) {
    var name = String(owner || "").split("-").pop().trim();
    for (var i = 0; i < AGENTS.length; i++) {
      if (name === AGENTS[i].label) return AGENTS[i].key;
    }
    return "unknown";
  }

  var codeGroupMap = {};
  function refreshGroupMap() {
    codeGroupMap = {};
    if (!window.RuleEngine || typeof window.RuleEngine.groupDef !== "function") return;
    (window.RuleEngine.groupDef() || []).forEach(function (g) {
      var label = g.name || "";
      var key = label === "一组" ? "g1" : label === "二组" ? "g2" : label === "三组" ? "g3" : "other_group";
      var people = [g.leader].concat(g.editors || [], g.directors || []);
      people.forEach(function (p) {
        if (p && p.code) codeGroupMap[String(p.code).toLowerCase()] = key;
      });
    });
  }

  /** 小组：按规则里的人员代号归属；未命中归其他（与 top500 面板一致） */
  function groupKey(fileName, owner) {
    var name = String(fileName || "");
    var code = null;
    if (window.RuleEngine && typeof window.RuleEngine.ownerOf === "function") code = window.RuleEngine.ownerOf(name);
    if (!code && window.RuleEngine && typeof window.RuleEngine.directorOf === "function") code = window.RuleEngine.directorOf(name);
    var lower = String(code || "").toLowerCase();
    if (lower && codeGroupMap[lower]) return codeGroupMap[lower];

    var tokens = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    for (var i = 0; i < tokens.length; i++) {
      if (codeGroupMap[tokens[i]]) return codeGroupMap[tokens[i]];
    }
    var dept = String(owner || "");
    if (dept.indexOf("一部") !== -1) return "g1";
    if (dept.indexOf("二部") !== -1) return "g2";
    if (dept.indexOf("三部") !== -1) return "g3";
    return "other_group";
  }

  function blankBucket() { return { count: 0, spend: 0 }; }

  function aggregate() {
    refreshGroupMap();
    var total = blankBucket();
    var agents = {}, groups = {};
    AGENTS.forEach(function (a) { agents[a.key] = blankBucket(); });
    GROUPS.forEach(function (g) { groups[g.key] = blankBucket(); });

    rows.forEach(function (r) {
      total.count++; total.spend += r.spend;
      if (!agents[r.agent]) agents[r.agent] = blankBucket();
      agents[r.agent].count++; agents[r.agent].spend += r.spend;
      if (!groups[r.group]) groups[r.group] = blankBucket();
      groups[r.group].count++; groups[r.group].spend += r.spend;
    });
    return { total: total, agents: agents, groups: groups };
  }

  function cell(value, cls) {
    return '<td' + (cls ? ' class="' + cls + '"' : "") + '>' + esc(value) + '</td>';
  }

  function th(value, attrs) {
    return '<th' + (attrs ? " " + attrs : "") + '>' + esc(value) + '</th>';
  }

  function metricCells(bucket, totalSpend) {
    return cell(bucket.count, "num-cell")
      + cell(money(bucket.spend), "num-cell")
      + cell(pct(totalSpend ? bucket.spend / totalSpend : 0), "num-cell")
      + dashCell()
      + dashCell()
      + dashCell()
      + dashCell();
  }

  function renderTable(data) {
    var head1 = th("大类", 'rowspan="2"') + th("代理 / 小组", 'rowspan="2"')
      + th("top50 指标", 'colspan="3"') + th("上上周", 'colspan="3"') + th("增减趋势", 'rowspan="2"');
    var head2 = ["数量", "消耗", "消耗占比", "数量", "消耗", "消耗占比"]
      .map(function (v) { return th(v); }).join("");

    var totalSpend = data.total.spend;
    var body = [];

    AGENTS.forEach(function (a) {
      var bucket = data.agents[a.key] || blankBucket();
      body.push("<tr>" + cell("代理", "share-category") + cell(a.label, "key-cell") + metricCells(bucket, totalSpend) + "</tr>");
    });
    body.push("<tr class=\"total-row\">" + cell("代理", "share-category") + cell("合计", "key-cell")
      + metricCells(data.total, totalSpend) + "</tr>");

    GROUPS.forEach(function (g) {
      var bucket = data.groups[g.key] || blankBucket();
      body.push("<tr>" + cell("小组", "share-category") + cell(g.label, "key-cell") + metricCells(bucket, totalSpend) + "</tr>");
    });
    body.push("<tr class=\"total-row\">" + cell("小组", "share-category") + cell("合计", "key-cell")
      + metricCells(data.total, totalSpend) + "</tr>");

    return '<div class="share-table-wrap"><table class="data-table share-table" id="top50ShareTable">'
      + cols([6, 12, 7, 14, 9, 7, 12, 9, 9])
      + '<thead><tr>' + head1 + '</tr><tr>' + head2 + '</tr></thead><tbody>' + body.join("") + '</tbody></table></div>';
  }

  function tableToTSV(table) {
    if (!table) return "";
    var lines = [];
    Array.prototype.forEach.call(table.querySelectorAll("thead tr, tbody tr"), function (tr) {
      var vals = [];
      Array.prototype.forEach.call(tr.querySelectorAll("th, td"), function (td) {
        vals.push(String(td.textContent || "").replace(/\s+/g, " ").trim());
      });
      lines.push(vals.join("\t"));
    });
    return lines.join("\r\n");
  }

  function bindCopy(buttonId, tableId) {
    var btn = $(buttonId);
    if (!btn) return;
    btn.addEventListener("click", async function () {
      var text = tableToTSV($(tableId));
      if (!text) { toast("当前没有可复制的数据", true); return; }
      var ok = window.TableCopy && typeof window.TableCopy.copyText === "function"
        ? await window.TableCopy.copyText(text)
        : false;
      if (ok) toast("表格已复制，可直接粘贴到 Excel / 表格");
      else if (window.TableCopy && typeof window.TableCopy.showFallback === "function") window.TableCopy.showFallback(text, tableToTSV($(tableId)).split("\r\n").length);
      else toast("浏览器限制了自动复制，请检查剪贴板权限", true);
    });
  }

  function renderAll() {
    if (!rows.length) return;
    var data = aggregate();
    var host = $("top50ShareHost");
    if (host) host.innerHTML = renderTable(data);

    var meta = $("top50SourceMeta");
    if (meta) {
      meta.textContent = "底表：" + sourceName + " · " + data.total.count + " 条素材（消耗 TOP " + TOP_N + "）· 总消耗 ¥" + money(data.total.spend);
    }
  }

  function applyText(text, name) {
    var parsed = normalizeRows(parseCSV(text));
    if (!parsed.length) throw new Error("底表没有可导入的数据行");
    rows = parsed;
    sourceName = name || DEFAULT_NAME;
    renderAll();
  }

  function decodeBuffer(buffer) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch (e) {
      try { return new TextDecoder("gbk").decode(buffer); }
      catch (e2) { return new TextDecoder("utf-8").decode(buffer); }
    }
  }

  function handleFile(file) {
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var text = decodeBuffer(reader.result);
        applyText(text, file.name);
        try { window.localStorage.setItem(CACHE_KEY, text); } catch (e) { /* 隐私模式忽略 */ }
        toast("底表已导入，top50 占比表已按最新数据刷新");
      } catch (e) {
        toast("导入失败：" + (e && e.message || e), true);
      }
    };
    reader.onerror = function () { toast("文件读取失败，请重试", true); };
    reader.readAsArrayBuffer(file);
  }

  function resetDefault() {
    try { window.localStorage.removeItem(CACHE_KEY); } catch (e) { /* 忽略 */ }
    fetch(ASSET_URL).then(function (r) {
      if (!r.ok) throw new Error("默认底表加载失败");
      return r.text();
    }).then(function (text) {
      applyText(text, DEFAULT_NAME);
      toast("已恢复默认底表");
    }).catch(function (e) {
      toast("恢复失败：" + (e && e.message || e), true);
    });
  }

  function init() {
    var input = $("top50FileInput");
    if (input) {
      input.addEventListener("change", function () { handleFile(input.files && input.files[0]); });
    }
    var resetBtn = $("top50ResetBtn");
    if (resetBtn) resetBtn.addEventListener("click", resetDefault);

    bindCopy("top50ShareCopyBtn", "top50ShareTable");

    if (window.RuleEngine && typeof window.RuleEngine.onChange === "function") {
      window.RuleEngine.onChange(function () { renderAll(); });
    }

    var cached = null;
    try { cached = window.localStorage.getItem(CACHE_KEY); } catch (e) { /* 忽略 */ }
    if (cached) {
      try {
        applyText(cached, "本地导入底表");
        return;
      } catch (e) { /* 缓存损坏则回退默认底表 */ }
    }
    fetch(ASSET_URL).then(function (r) {
      if (!r.ok) throw new Error("默认底表加载失败");
      return r.text();
    }).then(function (text) {
      applyText(text, DEFAULT_NAME);
    }).catch(function (e) {
      var host = $("top50ShareHost");
      if (host) host.innerHTML = '<div class="empty-state">底表加载失败：' + esc(e && e.message || e) + '，请手动导入 CSV</div>';
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
