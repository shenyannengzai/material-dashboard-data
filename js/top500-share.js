/**
 * 大盘 top 份额占比：导入 CSV 底表，按三个模板维度拆出
 * top500 代理占比 / top500 小组占比 / top250 代理占比，并提供复制表格。
 *
 * 方向与小组优先使用「取数逻辑修改器」维护的 RuleEngine 口径；
 * 底表为单期快照，模板中的上上周 / 环比列保留列位并标注待接入。
 */
(function () {
  "use strict";

  var ASSET_URL = "assets/top500-base-1116-1121.csv?v=1";
  var CACHE_KEY = "wb_top500_share_csv_v1";
  var DEFAULT_NAME = "11.16-11.21汽水top500.csv";

  var DIRECTIONS = [
    { key: "gold_old", label: "LUNA_金币音乐旧", category: "金币" },
    { key: "gold_down", label: "LUNA_金币下沉", category: "金币" },
    { key: "gold_new", label: "LUNA_金币音乐新", category: "金币" },
    { key: "gold_mid", label: "LUNA_金币音乐新mid", category: "金币" },
    { key: "gold_high", label: "LUNA_金币音乐新high", category: "金币" },
    { key: "single", label: "LUNA_单曲", category: "非金币" },
    { key: "free", label: "LUNA_免费听", category: "非金币" },
    { key: "listen", label: "听抖音", category: "非金币" },
    { key: "collection", label: "LUNA_歌曲合集", category: "非金币" },
    { key: "other", label: "其他", category: "其他" },
    { key: "total", label: "合计", category: "" }
  ];

  var AGENTS = [
    { key: "xingbang", label: "星邦" },
    { key: "pinzhong", label: "品众" },
    { key: "jingyu", label: "鲸鱼" },
    { key: "youju", label: "优矩" },
    { key: "mucheng", label: "沐丞" }
  ];

  var GROUPS = [
    { key: "g1", label: "1组占比", short: "1组" },
    { key: "g2", label: "2组占比", short: "2组" },
    { key: "g3", label: "3组占比", short: "3组" },
    { key: "other_group", label: "其他占比", short: "其他" }
  ];

  var BUCKETS = [
    { key: "b1", label: "1-10", from: 1, to: 10 },
    { key: "b2", label: "11-100", from: 11, to: 100 },
    { key: "b3", label: "101-250", from: 101, to: 250 }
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

  function dash() { return "—"; }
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
        direction: directionKey(obj["文件名"] || ""),
        agent: agentKey(obj["所有者"] || ""),
        group: groupKey(obj["文件名"] || "", obj["所有者"] || "")
      });
    }
    return result;
  }

  /** 方向：优先用取数规则归一化，再映射到模板行 */
  function directionKey(name) {
    var raw = String(name || "");
    var normalized = window.RuleEngine && typeof window.RuleEngine.normalizeDirection === "function"
      ? window.RuleEngine.normalizeDirection(raw)
      : raw;
    var s = normalized + " " + raw;
    if (/金币音乐新high|金币音乐新h(?!igh)/.test(s)) return "gold_high";
    if (s.indexOf("金币音乐新mid") !== -1) return "gold_mid";
    if (s.indexOf("金币音乐新") !== -1) return "gold_new";
    if (s.indexOf("金币下沉") !== -1 || s.indexOf("金币非下沉") !== -1) return "gold_down";
    if (s.indexOf("金币音乐旧") !== -1) return "gold_old";
    if (s.indexOf("歌曲合集") !== -1 || s.indexOf("歌单") !== -1) return "collection";
    if (s.indexOf("免费听") !== -1) return "free";
    if (s.indexOf("听抖音") !== -1) return "listen";
    if (s.indexOf("单曲") !== -1 || s.indexOf("音综") !== -1) return "single";
    return "other";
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

  /** 小组：按规则里的人员代号归属；未命中归其他 */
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

  function blankDirection() {
    var obj = { total: blankBucket(), agents: {}, groups: {} };
    AGENTS.forEach(function (a) { obj.agents[a.key] = blankBucket(); });
    GROUPS.forEach(function (g) { obj.groups[g.key] = blankBucket(); });
    return obj;
  }

  function aggregate() {
    refreshGroupMap();
    var byDirection = {}, total = blankBucket(), totalAgents = {}, totalGroups = {};
    DIRECTIONS.forEach(function (d) { if (d.key !== "total") byDirection[d.key] = blankDirection(); });
    AGENTS.forEach(function (a) { totalAgents[a.key] = blankBucket(); });
    GROUPS.forEach(function (g) { totalGroups[g.key] = blankBucket(); });

    rows.forEach(function (r) {
      var d = byDirection[r.direction] || byDirection.other;
      d.total.count++; d.total.spend += r.spend;
      if (d.agents[r.agent]) { d.agents[r.agent].count++; d.agents[r.agent].spend += r.spend; }
      if (d.groups[r.group]) { d.groups[r.group].count++; d.groups[r.group].spend += r.spend; }
      total.count++; total.spend += r.spend;
      if (totalAgents[r.agent]) { totalAgents[r.agent].count++; totalAgents[r.agent].spend += r.spend; }
      if (totalGroups[r.group]) { totalGroups[r.group].count++; totalGroups[r.group].spend += r.spend; }
    });

    var top250 = [];
    rows.slice().sort(function (a, b) { return b.spend - a.spend; }).slice(0, 250).forEach(function (r, idx) {
      var bucket = BUCKETS[idx < 10 ? 0 : idx < 100 ? 1 : 2].key;
      var item = top250.filter(function (x) { return x.agent === r.agent; })[0];
      if (!item) {
        item = { agent: r.agent, buckets: {} };
        BUCKETS.forEach(function (b) { item.buckets[b.key] = blankBucket(); });
        top250.push(item);
      }
      item.buckets[bucket].count++;
      item.buckets[bucket].spend += r.spend;
    });

    return {
      byDirection: byDirection,
      total: total,
      totalAgents: totalAgents,
      totalGroups: totalGroups,
      top250: top250,
      top250Total: (function () {
        var obj = { buckets: {} };
        BUCKETS.forEach(function (b) { obj.buckets[b.key] = blankBucket(); });
        top250.forEach(function (item) {
          BUCKETS.forEach(function (b) {
            obj.buckets[b.key].count += item.buckets[b.key].count;
            obj.buckets[b.key].spend += item.buckets[b.key].spend;
          });
        });
        return obj;
      })()
    };
  }

  function cell(value, cls) {
    return '<td' + (cls ? ' class="' + cls + '"' : "") + '>' + esc(value) + '</td>';
  }

  function th(value, attrs) {
    return '<th' + (attrs ? " " + attrs : "") + '>' + esc(value) + '</th>';
  }

  function renderAgentTable(data) {
    var head1 = th("大类", 'rowspan="2"') + th("细分方向", 'rowspan="2"')
      + th("总大盘", 'colspan="4"') + th("星邦占比", 'colspan="4"') + th("上期对比", 'colspan="3"');
    var head2 = ["总条数", "日耗", "数量占比", "消耗占比", "星邦数量", "星邦日耗", "星邦数量占比", "星邦消耗占比", "上上周数量", "上上周日耗", "消耗环比"]
      .map(function (v) { return th(v); }).join("");

    var body = DIRECTIONS.map(function (d) {
      var isTotal = d.key === "total";
      var bucket = isTotal ? data.total : data.byDirection[d.key].total;
      var xb = isTotal ? data.totalAgents.xingbang : data.byDirection[d.key].agents.xingbang;
      var totalCount = data.total.count || 1, totalSpend = data.total.spend || 1;
      var dirCount = bucket.count || 1, dirSpend = bucket.spend || 1;
      var cells = [
        cell(bucket.count, "num-cell"),
        cell(money(bucket.spend / 7), "num-cell"),
        cell(pct(bucket.count / totalCount), "num-cell"),
        cell(pct(bucket.spend / totalSpend), "num-cell"),
        cell(xb.count, "num-cell"),
        cell(money(xb.spend / 7), "num-cell"),
        cell(pct(xb.count / dirCount), "num-cell"),
        cell(pct(xb.spend / dirSpend), "num-cell"),
        dashCell(),
        dashCell(),
        dashCell()
      ];
      return "<tr>" + cell(d.category, "share-category") + cell(d.label, "key-cell") + cells.join("") + "</tr>";
    }).join("");

    return '<div class="share-table-wrap"><table class="data-table share-table" id="top500AgentTable">'
      + cols([4, 13, 6, 10, 7, 7, 6, 10, 7, 7, 5, 9, 9])
      + '<thead><tr>' + head1 + '</tr><tr>' + head2 + '</tr></thead><tbody>' + body + '</tbody></table></div>';
  }

  function renderGroupTable(data) {
    var head1 = th("大类", 'rowspan="2"') + th("细分方向", 'rowspan="2"')
      + GROUPS.map(function (g) { return th(g.label, 'colspan="5"'); }).join("");
    var head2 = GROUPS.map(function () {
      return ["数量", "日耗", "上上周数量", "上上周日耗", "消耗环比"].map(function (v) { return th(v); }).join("");
    }).join("");

    var body = DIRECTIONS.map(function (d) {
      var isTotal = d.key === "total";
      var cells = GROUPS.map(function (g) {
        var bucket = isTotal ? data.totalGroups[g.key] : data.byDirection[d.key].groups[g.key];
        return cell(bucket.count, "num-cell")
          + cell(money(bucket.spend / 7), "num-cell")
          + dashCell()
          + dashCell()
          + dashCell();
      }).join("");
      return "<tr>" + cell(d.category, "share-category") + cell(d.label, "key-cell") + cells + "</tr>";
    }).join("");

    return '<div class="share-table-wrap"><table class="data-table share-table" id="top500GroupTable">'
      + cols([4, 12, 4, 8, 3, 3, 3, 4, 8, 3, 3, 3, 4, 8, 3, 3, 3, 4, 8, 3, 3, 3])
      + '<thead><tr>' + head1 + '</tr><tr>' + head2 + '</tr></thead><tbody>' + body + '</tbody></table></div>';
  }

  function renderTop250Table(data) {
    var head1 = th("代理", 'rowspan="2"')
      + BUCKETS.map(function (b) { return th(b.label, 'colspan="4"'); }).join("");
    var head2 = BUCKETS.map(function () {
      return ["数量", "日耗", "上上周数量", "上上周日耗"].map(function (v) { return th(v); }).join("");
    }).join("");

    var agents = AGENTS.slice();
    var known = {};
    agents.forEach(function (a) { known[a.key] = true; });
    data.top250.forEach(function (item) {
      if (!known[item.agent]) {
        agents.push({ key: item.agent, label: item.agent });
        known[item.agent] = true;
      }
    });

    var body = agents.map(function (a) {
      var item = data.top250.filter(function (x) { return x.agent === a.key; })[0];
      var buckets = item ? item.buckets : data.top250Total.buckets;
      var cells = BUCKETS.map(function (b) {
        var bucket = buckets[b.key] || blankBucket();
        return cell(bucket.count, "num-cell")
          + cell(money(bucket.spend / 7), "num-cell")
          + dashCell()
          + dashCell();
      }).join("");
      return "<tr>" + cell(a.key === "unknown" ? "其他代理" : a.label, "key-cell") + cells + "</tr>";
    }).join("");
    body += "<tr>" + cell("合计", "key-cell total-row") + BUCKETS.map(function (b) {
      var bucket = data.top250Total.buckets[b.key];
      return cell(bucket.count, "num-cell") + cell(money(bucket.spend / 7), "num-cell") + dashCell() + dashCell();
    }).join("") + "</tr>";

    return '<div class="share-table-wrap"><table class="data-table share-table" id="top250AgentTable">'
      + cols([7, 5, 16, 5, 5, 5, 16, 5, 5, 5, 16, 5, 5])
      + '<thead><tr>' + head1 + '</tr><tr>' + head2 + '</tr></thead><tbody>' + body + '</tbody></table></div>';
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
    refreshGroupMap();
    var data = aggregate();
    var agentHost = $("top500AgentHost");
    var groupHost = $("top500GroupHost");
    var top250Host = $("top250AgentHost");
    if (agentHost) agentHost.innerHTML = renderAgentTable(data);
    if (groupHost) groupHost.innerHTML = renderGroupTable(data);
    if (top250Host) top250Host.innerHTML = renderTop250Table(data);

    var meta = $("top500SourceMeta");
    if (meta) {
      var top250Spend = (function () {
        var s = 0;
        BUCKETS.forEach(function (b) { s += data.top250Total.buckets[b.key].spend; });
        return s;
      })();
      meta.textContent = "底表：" + sourceName + " · " + data.total.count + " 条素材 · 总消耗 ¥" + money(data.total.spend)
        + " · top250 取消耗前 250 条 · ¥" + money(top250Spend);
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
        toast("底表已导入，三个占比模块已按最新数据刷新");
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
    var input = $("top500FileInput");
    if (input) {
      input.addEventListener("change", function () { handleFile(input.files && input.files[0]); });
    }
    var resetBtn = $("top500ResetBtn");
    if (resetBtn) resetBtn.addEventListener("click", resetDefault);

    bindCopy("top500AgentCopyBtn", "top500AgentTable");
    bindCopy("top500GroupCopyBtn", "top500GroupTable");
    bindCopy("top250AgentCopyBtn", "top250AgentTable");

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
      var host = $("top500AgentHost");
      if (host) host.innerHTML = '<div class="empty-state">底表加载失败：' + esc(e && e.message || e) + '，请手动导入 CSV</div>';
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
