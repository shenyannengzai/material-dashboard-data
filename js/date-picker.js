/**
 * date-picker.js — 丝滑日历下拉面板
 *
 * 用自定义日历面板替换原生 <input type="date"> 的弹窗（原生弹窗动画由浏览器控制，
 * 无法用 CSS 调整）。面板展开动画完全复用左侧导航栏的曲线：
 *   max-height / opacity / transform / margin-top + cubic-bezier(.22,.8,.3,1)
 *
 * 原生 input 被保留为值的载体（隐藏），选中日期后写入 value 并派发 change，
 * 因此三个看板原有的 change 校验、min/max、render 逻辑全部复用，无需改动业务 JS。
 */
(function (global) {
  "use strict";

  var TARGETS = [
    "dateSelect", "bwPeriodSelect", "overviewDateSelect", "periodDateSelect", "chartDateSelect",
    // 三个看板「导入表格」弹窗内的兜底数据统计日期
    "importDate", "bwImportDate",
    /* 「每日新过审素材」页（2026-12-11 纳入统一交互）：
     * 该页日期不连续——只有已经导入过数据的日期才可选。原生日历无法表达这一点，
     * 切换到这个自定义面板后，用 data-dp-dates 白名单把无数据的日期置灰，
     * 交互与金币洞察 / 非金币洞察完全一致。 */
    "mrDateSelect", "mrImportDate"
  ];
  var OPEN_CLASS = "dp-open";
  var CLOSE_MS = 340; // 与 CSS .3s 过渡对齐，留出余量
  var WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];

  /**
   * 支持「日 / 周 / 月」三粒度且可切区间的日历。
   *
   * 只有声明了 data-dp-grains 的 input 才会启用这套多粒度 + 区间能力
   * （目前是 project-summary.html 的 overviewDateSelect），其他页面的
   * 日历保持原有单粒度行为，避免误伤。
   *
   * 取值约定（写回 input.value，兼容原有 change 校验）：
   *   day 单日   → "2026-12-03"
   *   day 区间   → "2026-12-01~2026-12-02"
   *   week      → 该自然周周一 "2026-11-30"
   *   month     → 该自然月 1 号 "2026-12-01"
   * 粒度本身通过 input.dataset.dpGran 暴露给业务 JS。
   */

  function pad(n) { return n < 10 ? "0" + n : "" + n; }
  function ymd(y, m, d) { return y + "-" + pad(m) + "-" + pad(d); }
  function parseDate(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ""));
    return m ? { y: +m[1], m: +m[2], d: +m[3] } : null;
  }

  /**
   * 读取 data-dp-dates 白名单（逗号分隔的 yyyy-mm-dd）。
   * 「每日新过审素材」页只有导入过数据的日期可选，没数据的那天点了也没东西看，
   * 直接把它们置灰，比让用户选完再弹「该日期暂无数据」更顺。
   * 返回 null 表示没有白名单限制。
   */
  function readAllowDates(input) {
    var raw = input.getAttribute("data-dp-dates");
    if (raw === null) return null;
    var list = String(raw).split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    return list.length ? list : null;
  }

  function addDays(s, n) {
    var p = parseDate(s); if (!p) return "";
    var d = new Date(p.y, p.m - 1, p.d);
    d.setDate(d.getDate() + n);
    return ymd(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  /** 归一到所在自然周的周一（周一为一周起点） */
  function mondayOf(s) {
    var p = parseDate(s); if (!p) return "";
    var d = new Date(p.y, p.m - 1, p.d);
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return ymd(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  /** 周范围显示：两端均带月份，11/2 - 11/8（跨年带年份前缀） */
  function weekLabel(s) {
    var mon = mondayOf(s); if (!mon) return "";
    var sun = addDays(mon, 6);
    var a = parseDate(mon), b = parseDate(sun);
    if (a.y !== b.y) return a.y + "/" + a.m + "/" + a.d + " - " + b.y + "/" + b.m + "/" + b.d;
    return a.m + "/" + a.d + " - " + b.m + "/" + b.d;
  }
  /** 归一到所在自然月的 1 号 */
  function monthStart(s) {
    var p = parseDate(s); if (!p) return "";
    return ymd(p.y, p.m, 1);
  }
  /** 月显示：2026年11月 */
  function monthLabel(s) {
    var p = parseDate(s); if (!p) return "";
    return p.y + "年" + p.m + "月";
  }

  /* ---------------- 区间（day 模式下的多日汇总） ---------------- */
  var RANGE_SEP = "~";

  /** 把 "a~b" 或 "a" 统一解析成 {start,end,isRange} */
  function parseRange(v) {
    var s = String(v || "").trim();
    if (!s) return null;
    var parts = s.split(RANGE_SEP);
    var a = parseDate(parts[0]);
    if (!a) return null;
    var b = parts.length > 1 ? parseDate(parts[1]) : null;
    var start = parts[0];
    var end = b ? parts[1] : parts[0];
    if (start > end) { var t = start; start = end; end = t; }
    return { start: start, end: end, isRange: !!b && start !== end };
  }

  /** 区间显示：同月省略重复月份，跨年带年份 */
  function rangeLabel(r) {
    if (!r) return "";
    if (!r.isRange) return r.start;
    var a = parseDate(r.start), b = parseDate(r.end);
    if (!a || !b) return r.start + " ~ " + r.end;
    if (a.y !== b.y) return r.start + " ~ " + r.end;
    if (a.m !== b.m) return a.m + "/" + a.d + " - " + b.m + "/" + b.d;
    return a.m + "/" + a.d + " - " + b.d;
  }


  function enhance(input) {
    if (!input || input.__dpState) return input.__dpState;

    var wrap = document.createElement("span");
    wrap.className = "dp-wrap";
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    input.classList.add("dp-native");

    // 多粒度模式：由 data-dp-grains 声明，缺省沿用原有单粒度行为
    var grainsAttr = input.getAttribute("data-dp-grains");
    var multiGrain = !!grainsAttr;
    var grain = multiGrain
      ? (String(input.getAttribute("data-dp-grain") || "day").toLowerCase())
      : (input.getAttribute("data-dp-mode") === "week" ? "week"
        : (input.getAttribute("data-dp-mode") === "month" ? "month" : "day"));

    var display = document.createElement("button");
    display.type = "button";
    display.className = "input dp-display";
    display.setAttribute("aria-label", input.getAttribute("aria-label") || "选择日期");
    display.innerHTML = '<span class="dp-text"></span>';
    if (grain === "week" || grain === "month") display.classList.add("dp-display-week");
    wrap.appendChild(display);

    var panel = document.createElement("div");
    panel.className = "dp-panel";
    panel.hidden = true;
    wrap.appendChild(panel);

    var weekMode = grain === "week";
    var monthMode = grain === "month";
    var state = {
      input: input, wrap: wrap, display: display, panel: panel,
      weekMode: weekMode, monthMode: monthMode,
      multiGrain: multiGrain, grain: grain,
      open: false, view: null, closeTimer: null,
      // 区间选择：第一次点击记下起点，第二次点击成区间
      pendingStart: null
    };
    if (weekMode) display.setAttribute("aria-label", "选择周");
    if (monthMode) display.setAttribute("aria-label", "选择月");
    input.__dpState = state;

    // 拦截 label 默认激活与原生 showPicker，避免点到隐藏 input 弹出原生日历
    input.addEventListener("click", function (e) { e.stopImmediatePropagation(); }, true);
    display.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (state.open) close(state); else openPanel(state);
    });
    input.addEventListener("change", function () { syncText(state); });
    input.addEventListener("input", function () { syncText(state); });

    syncText(state);
    // 业务 render() 直接给 input.value 赋值不触发事件，用轻量轮询保持显示同步
    state.syncTimer = window.setInterval(function () { syncText(state); }, 500);

    return state;
  }

  function syncText(state) {
    // 多粒度控件允许业务侧直接改 data-dp-grain（例如分组数据独立切到按月），
    // 这里以属性为准反查粒度，否则显示文字会与真实粒度不一致（月锚点被按日渲染）。
    if (state.multiGrain) {
      var ga = String(state.input.getAttribute("data-dp-grain") || "").toLowerCase();
      if ((ga === "day" || ga === "week" || ga === "month") && ga !== state.grain) {
        state.grain = ga;
        state.weekMode = ga === "week";
        state.monthMode = ga === "month";
        state.display.classList.toggle("dp-display-week", ga !== "day");
        state.pendingStart = null;
      }
    }
    var v = readValue(state.input);
    var txt = state.display.querySelector(".dp-text");
    var text;
    if (state.grain === "week") text = v ? weekLabel(v) : "选择所在周";
    else if (state.grain === "month") text = v ? monthLabel(v) : "选择所在月";
    else {
      var r = parseRange(v);
      text = r ? (r.isRange ? rangeLabel(r) : r.start) : "选择日期";
    }
    if (txt && txt.textContent !== text) txt.textContent = text;
  }

  /** 切换粒度：同步 state 与 input 上的属性，并让业务 JS 重新取数 */
  function setGrain(state, g, silent) {
    if (!state.multiGrain) return;
    g = (g === "week" || g === "month") ? g : "day";
    // 只允许切到控件声明的粒度。分组数据声明的是 day,month，
    // 若被外部误设成 week 会渲染出一个它不该有的周面板。
    var allow = String(state.input.getAttribute("data-dp-grains") || "day,week,month")
      .split(",").map(function (s) { return s.trim().toLowerCase(); });
    if (allow.indexOf(g) === -1) g = "day";
    state.grain = g;
    state.weekMode = g === "week";
    state.monthMode = g === "month";
    state.pendingStart = null;
    state.display.classList.toggle("dp-display-week", g !== "day");
    state.input.setAttribute("data-dp-grain", g);
    if (!silent) {
      state.input.dispatchEvent(new Event("dp-grain-change", { bubbles: true }));
    }
    syncText(state);
  }
  window.DatePickerSetGrain = function (id, g) {
    var el = document.getElementById(id);
    if (el && el.__dpState) setGrain(el.__dpState, g);
  };

  function openPanel(state) {
    if (state.closeTimer) { window.clearTimeout(state.closeTimer); state.closeTimer = null; }
    // 业务侧可能改了 input.value / 粒度，打开前同步一次
    if (state.multiGrain) {
      var gAttr = String(state.input.getAttribute("data-dp-grain") || state.grain).toLowerCase();
      if (gAttr !== state.grain) {
        state.grain = (gAttr === "week" || gAttr === "month") ? gAttr : "day";
        state.weekMode = state.grain === "week";
        state.monthMode = state.grain === "month";
        state.display.classList.toggle("dp-display-week", state.grain !== "day");
      }
    }
    state.pendingStart = null;
    syncText(state);

    var r = parseRange(readValue(state.input));
    var cur = r ? parseDate(r.start) : null;
    var max = parseDate(state.input.max);
    var base = cur || max || { y: new Date().getFullYear(), m: new Date().getMonth() + 1 };
    if (state.grain === "week" && r) {
      var mon = parseDate(mondayOf(r.start));
      if (mon) { base = mon; }
    }
    if (state.grain === "month" && r) {
      var ms = parseDate(monthStart(r.start));
      if (ms) { base = ms; }
    }
    state.view = { y: base.y, m: base.m };
    renderPanel(state);
    state.panel.hidden = false;   // 先显示（此时为折叠态样式）
    placePanel(state);            // 弹窗内要脱离 overflow 裁剪，先算好位置
    void state.panel.offsetHeight; // 强制回流，确保过渡动画生效
    state.wrap.classList.add(OPEN_CLASS);
    state.open = true;
  }

  /**
   * 面板定位。
   *
   * 默认走 CSS 的 absolute 贴在按钮下方（页面级控件都这样）。
   * 但「导入新过审素材」弹窗里 .modal-panel 是 overflow:hidden、.modal-body 是
   * overflow-y:auto，absolute 面板会被直接裁掉——日历却已经出现在弹窗顶部，
   * 看起来像「点了没反应」。所以放在裁剪容器里时改成 fixed，按按钮位置计算坐标，
   * 并在可视区域内做一次夹取，保证面板总能完整显示。
   */
  function placePanel(state) {
    var panel = state.panel, display = state.display;
    var rect = display.getBoundingClientRect();
    var vw = window.innerWidth || document.documentElement.clientWidth;
    var vh = window.innerHeight || document.documentElement.clientHeight;
    var PANEL_W = 288, GAP = 6;

    if (!inClippingAncestor(display)) {
      // 页面级：交回 CSS 绝对定位，清掉上一次可能残留的 fixed 内联样式
      panel.classList.remove("dp-panel-fixed");
      panel.style.position = "";
      panel.style.left = "";
      panel.style.top = "";
      panel.style.right = "";
      panel.style.width = "";
      return;
    }

    panel.classList.add("dp-panel-fixed");
    // 估个高度给夹取用：日面板约 350，周/月面板更高一些，统一按 440 兜底
    var PANEL_H = state.grain === "month" ? 300 : (state.grain === "week" ? 330 : 350);
    var spaceBelow = vh - rect.bottom - GAP;
    var top = spaceBelow >= PANEL_H ? rect.bottom + GAP : Math.max(GAP, rect.top - GAP - PANEL_H);
    var rightAligned = rect.right - PANEL_W;      // 优先与按钮右边缘对齐
    var left = Math.min(Math.max(GAP, rightAligned), Math.max(GAP, vw - PANEL_W - GAP));

    panel.style.position = "fixed";
    panel.style.right = "auto";
    panel.style.width = PANEL_W + "px";
    panel.style.left = Math.round(left) + "px";
    panel.style.top = Math.round(top) + "px";
  }

  /** 祖先里是否存在会裁剪子元素的容器（overflow 非 visible 且非 body/html） */
  function inClippingAncestor(el) {
    var node = el.parentNode;
    while (node && node !== document.body && node !== document.documentElement) {
      var cs = window.getComputedStyle(node);
      var ox = cs.overflowX, oy = cs.overflowY;
      if ((ox && ox !== "visible") || (oy && oy !== "visible")) return true;
      node = node.parentNode;
    }
    return false;
  }

  function close(state) {
    state.wrap.classList.remove(OPEN_CLASS);
    state.open = false;
    state.closeTimer = window.setTimeout(function () {
      if (!state.open) state.panel.hidden = true;
      state.closeTimer = null;
    }, CLOSE_MS);
  }

  /** 面板顶部的「按日 / 按周 / 按月」切换条 */
  function grainBar(state) {
    if (!state.multiGrain) return "";
    // 粒度按钮按 data-dp-grains 声明来生成，不能写死三档：
    // 分组数据的控件只声明 day,month（不要周，用户用日期区间替代周维度）。
    var ALL = [["day", "按日"], ["week", "按周"], ["month", "按月"]];
    var allow = String(state.input.getAttribute("data-dp-grains") || "day,week,month")
      .split(",").map(function (s) { return s.trim().toLowerCase(); })
      .filter(Boolean);
    var items = ALL.filter(function (it) { return allow.indexOf(it[0]) !== -1; });
    if (items.length < 2) return "";   // 只有一档就没必要显示切换栏
    return '<div class="dp-grain-bar" role="group" aria-label="日期维度">' +
      items.map(function (it) {
        return '<button type="button" class="dp-grain-btn' +
          (state.grain === it[0] ? " dp-grain-active" : "") +
          '" data-grain="' + it[0] + '">' + it[1] + "</button>";
      }).join("") + "</div>";
  }

  function bindGrainBar(state) {
    Array.prototype.forEach.call(state.panel.querySelectorAll(".dp-grain-btn"), function (btn) {
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        var g = btn.getAttribute("data-grain");
        if (g === state.grain) return;
        setGrain(state, g);
        // 切粒度后保留当前锚点日期，直接重绘面板（不关闭，方便连续操作）
        var r = parseRange(state.input.value);
        var anchor = r ? r.start : state.input.max;
        if (anchor) state.view = { y: +anchor.slice(0, 4), m: +anchor.slice(5, 7) };
        renderPanel(state);
      });
    });
  }

  function renderPanel(state) {
    // 重绘前清掉上一次的面板形态 class，避免切粒度后样式串味
    state.panel.classList.remove("dp-week-panel", "dp-month-panel");
    if (state.grain === "week") { renderWeekPanel(state); return; }
    if (state.grain === "month") { renderMonthPanel(state); return; }
    renderDayPanel(state);
  }

  /** 日模式面板：点一次选单日，再点另一天成区间（同一天=单日） */
  function renderDayPanel(state) {
    var y = state.view.y, m = state.view.m;
    var min = state.input.min, max = state.input.max;
    var r = parseRange(readValue(state.input));
    var selStart = r ? r.start : "";
    var selEnd = r ? r.end : "";
    // 区间预览：第一次点击后高亮待确认的起点
    var pend = state.pendingStart;

    var head = '<div class="dp-head">' +
      '<button type="button" class="dp-nav" data-step="-1" aria-label="上个月">‹</button>' +
      '<span class="dp-ym">' + y + "年" + m + "月</span>" +
      '<button type="button" class="dp-nav" data-step="1" aria-label="下个月">›</button>' +
      "</div>";
    var wd = '<div class="dp-weekdays">' + WEEKDAYS.map(function (w) {
      return "<span>" + w + "</span>";
    }).join("") + "</div>";

    var firstDay = new Date(y, m - 1, 1);
    var start = (firstDay.getDay() + 6) % 7; // 周一为一周起点
    var total = new Date(y, m, 0).getDate();
    var allow = readAllowDates(state.input);
    var allowMap = null;
    if (allow) {
      allowMap = {};
      allow.forEach(function (v) { allowMap[v] = true; });
    }
    var cells = "";
    for (var i = 0; i < start; i++) cells += '<span class="dp-cell dp-empty"></span>';
    for (var d = 1; d <= total; d++) {
      var val = ymd(y, m, d);
      var outOfRange = (min && val < min) || (max && val > max);
      // 白名单模式下：范围内但不在名单里的日期当天没数据，置灰不可选。
      // 范围外的日期本来就 disabled，不再叠一层划掉样式，免得整月一片灰。
      var noData = !!allowMap && !outOfRange && !allowMap[val];
      var disabled = outOfRange || noData;
      var cls = "dp-cell";
      if (disabled) cls += " dp-disabled";
      if (noData) cls += " dp-no-data";
      // 已选区间：端点实心，中间浅底
      if (r && r.isRange && val >= selStart && val <= selEnd) {
        cls += " dp-in-range";
        if (val === selStart || val === selEnd) cls += " dp-selected dp-range-edge";
      } else if (!r || !r.isRange) {
        if (val === selStart) cls += " dp-selected";
      }
      // 待选起点（第一次点击后）
      if (pend && val === pend) cls += " dp-pending";
      cells += '<button type="button" class="' + cls + '" data-val="' + val + '"' +
        (disabled ? " disabled" : "") + ">" + d + "</button>";
    }

    // 提示文案要与实际交互一致：普通日历点一次就选中，不存在「连点两天」
    var tip;
    if (!state.multiGrain) {
      tip = allowMap ? "点一天即选中 · 浅色日期当日无数据" : "点一天即选中";
    } else if (pend) {
      tip = "已选 " + pend + "，再点一天作为结束日（同一天 = 单日）";
    } else if (r && r.isRange) {
      tip = "当前区间 " + rangeLabel(r) + " · 再点一天重新开始选择";
    } else {
      tip = "点一天选单日；连点两天汇总区间";
    }
    state.panel.innerHTML = grainBar(state) + head + wd +
      '<div class="dp-days">' + cells + "</div>" +
      '<div class="dp-tip">' + tip + "</div>";
    bindGrainBar(state);

    Array.prototype.forEach.call(state.panel.querySelectorAll(".dp-nav"), function (btn) {
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        var step = +btn.getAttribute("data-step");
        var nm = state.view.m + step, ny = state.view.y;
        if (nm < 1) { nm = 12; ny--; }
        if (nm > 12) { nm = 1; ny++; }
        state.view = { y: ny, m: nm };
        renderPanel(state);
      });
    });
    Array.prototype.forEach.call(state.panel.querySelectorAll(".dp-cell[data-val]"), function (btn) {
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        if (btn.disabled) return;
        var val = btn.getAttribute("data-val");
        handleDayClick(state, val);
      });
    });
  }

  /**
   * 点击行为分两种，**按控件是否声明 data-dp-grains 来分流**：
   *
   * ① 普通单日控件（数据概览以外的所有页面）—— 点一次即选中并关闭。
   *    这是最符合直觉的行为：用户点某一天就是想看那天，不该被要求再点一次。
   *    2026-12-08 修正：区间逻辑一度对所有控件生效，导致这些页面也要点两次，
   *    属于误伤，已按下面的分流收回。
   *
   * ② 多粒度控件（目前只有 project-summary.html 的 overviewDateSelect，
   *    它声明了 data-dp-grains="day,week,month"）—— 保留两次点击的区间能力：
   *      第 1 次 → 记为待定起点，面板不关闭，提示再点一天；
   *      第 2 次 → 与起点相同则单日，不同则按升序成区间。
   *    这里的两次点击是区间选择必需的，不能简化。
   *
   * 注意：<input type="date"> 拒绝非日期字符串，写 "a~b" 会变成空值，
   * 因此区间放在 data-dp-range 属性里，input.value 只保存起始日，
   * 业务侧通过 getValue() 读取完整取值。
   */
  function handleDayClick(state, val) {
    // ① 普通日历：一次点击直接落定，立即关闭面板
    if (!state.multiGrain) {
      state.pendingStart = null;
      writeValue(state, val);
      syncText(state);
      close(state);
      return;
    }

    // ② 数据概览的多粒度日历：保留区间选择的两步交互
    if (!state.pendingStart) {
      state.pendingStart = val;
      renderPanel(state);
      return;
    }
    var a = state.pendingStart, b = val;
    if (a > b) { var t = a; a = b; b = t; }
    state.pendingStart = null;
    writeValue(state, a === b ? a : (a + RANGE_SEP + b));
    syncText(state);
    close(state);
  }

  /** 把取值写入 input：区间存 data 属性，单日直接写 value */
  function writeValue(state, v) {
    var el = state.input;
    var s = String(v || "");
    if (s.indexOf(RANGE_SEP) !== -1) {
      var parts = s.split(RANGE_SEP);
      el.setAttribute("data-dp-range", s);
      el.value = parts[0];              // 起始日作为原生值，保证 min/max 校验可用
    } else {
      el.removeAttribute("data-dp-range");
      el.value = s;
    }
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  /** 读取完整取值：有区间则返回 "a~b"，否则返回 value */
  function readValue(el) {
    return el.getAttribute("data-dp-range") || el.value || "";
  }
  window.DatePickerGetValue = function (id) {
    var el = document.getElementById(id);
    return el ? readValue(el) : "";
  };

  /** 周模式面板：按「整周」选择，写入该周周一作为锚点 */
  function renderWeekPanel(state) {
    var y = state.view.y, m = state.view.m;
    var min = state.input.min, max = state.input.max;
    var rr = parseRange(readValue(state.input));
    var selMon = rr ? mondayOf(rr.start) : "";

    var head = '<div class="dp-head">' +
      '<button type="button" class="dp-nav" data-step="-1" aria-label="上个月">‹</button>' +
      '<span class="dp-ym">' + y + "年" + m + "月</span>" +
      '<button type="button" class="dp-nav" data-step="1" aria-label="下个月">›</button>' +
      "</div>";

    // 列出与当月有交集的自然周（周一为起点）
    var first = new Date(y, m - 1, 1);
    var lastDay = new Date(y, m, 0);
    var cursor = new Date(first);
    cursor.setDate(cursor.getDate() - ((cursor.getDay() + 6) % 7)); // 当月1日所在周的周一
    var weeks = [];
    var guard = 0;
    while (cursor <= lastDay && guard++ < 10) {
      var mon = ymd(cursor.getFullYear(), cursor.getMonth() + 1, cursor.getDate());
      var sun = addDays(mon, 6);
      var p = parseDate(mon);
      // 该周若整周在数据范围之外则禁用；当周（部分在范围内）仍可选，按已有数据计算
      var disabled = (min && sun < min) || (max && mon > max);
      var cls = "dp-week-row" + (disabled ? " dp-disabled" : "") + (mon === selMon ? " dp-selected" : "");
      var label = weekLabel(mon);
      var tag = (max && sun >= max && mon <= max) ? "最新" : "";
      weeks.push('<button type="button" class="' + cls + '" data-val="' + mon + '"' +
        (disabled ? " disabled" : "") + '>' +
        '<span class="dp-week-range">' + label + '</span>' +
        (tag ? '<span class="dp-week-tag">' + tag + '</span>' : "") +
        '</button>');
      cursor.setDate(cursor.getDate() + 7);
      p = null;
    }
    state.panel.innerHTML = grainBar(state) + head +
      '<div class="dp-weekdays"><span>整周（周一 - 周日）</span></div>' +
      '<div class="dp-week-list">' + weeks.join("") + "</div>" +
      '<div class="dp-tip">自然周口径：周一至周日，只汇总该周已有数据的日期</div>';
    state.panel.classList.add("dp-week-panel");
    bindGrainBar(state);

    Array.prototype.forEach.call(state.panel.querySelectorAll(".dp-nav"), function (btn) {
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        var step = +btn.getAttribute("data-step");
        var nm = state.view.m + step, ny = state.view.y;
        if (nm < 1) { nm = 12; ny--; }
        if (nm > 12) { nm = 1; ny++; }
        state.view = { y: ny, m: nm };
        renderPanel(state);
      });
    });
    Array.prototype.forEach.call(state.panel.querySelectorAll(".dp-week-row[data-val]"), function (btn) {
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        if (btn.disabled) return;
        writeValue(state, btn.getAttribute("data-val"));
        syncText(state);
        close(state);
      });
    });
  }

  /** 月模式面板：按「整月」选择，写入该月 1 号作为锚点 */
  function renderMonthPanel(state) {
    var y = state.view.y;
    var min = state.input.min, max = state.input.max;
    var rr = parseRange(readValue(state.input));
    var selMonth = rr ? rr.start.slice(0, 7) : "";

    var head = '<div class="dp-head">' +
      '<button type="button" class="dp-nav" data-step="-1" aria-label="上一年">‹</button>' +
      '<span class="dp-ym">' + y + "年</span>" +
      '<button type="button" class="dp-nav" data-step="1" aria-label="下一年">›</button>' +
      "</div>";

    var months = [];
    for (var m = 1; m <= 12; m++) {
      var first = ymd(y, m, 1);
      var last = ymd(y, m, new Date(y, m, 0).getDate());
      var key = first.slice(0, 7);
      // 整月都在数据范围之外才禁用；当月（部分在范围内）仍可选
      var disabled = (min && last < min) || (max && first > max);
      var cls = "dp-month-cell" + (disabled ? " dp-disabled" : "") + (key === selMonth ? " dp-selected" : "");
      var tag = (max && last >= max && first <= max) ? "最新" : "";
      months.push('<button type="button" class="' + cls + '" data-val="' + first + '"' +
        (disabled ? " disabled" : "") + '>' +
        '<span>' + m + '月</span>' +
        (tag ? '<span class="dp-week-tag">' + tag + '</span>' : "") +
        '</button>');
    }
    state.panel.innerHTML = grainBar(state) + head +
      '<div class="dp-weekdays"><span>整月（1 日至月末）</span></div>' +
      '<div class="dp-month-list">' + months.join("") + "</div>" +
      '<div class="dp-tip">自然月口径：当月未满则按已有数据汇总</div>';
    state.panel.classList.add("dp-month-panel");
    bindGrainBar(state);

    Array.prototype.forEach.call(state.panel.querySelectorAll(".dp-nav"), function (btn) {
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        var step = +btn.getAttribute("data-step");
        state.view = { y: state.view.y + step, m: state.view.m };
        renderPanel(state);
      });
    });
    Array.prototype.forEach.call(state.panel.querySelectorAll(".dp-month-cell[data-val]"), function (btn) {
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        if (btn.disabled) return;
        writeValue(state, btn.getAttribute("data-val"));
        syncText(state);
        close(state);
      });
    });
  }

  function allStates() {
    return TARGETS.map(function (id) {
      var el = document.getElementById(id);
      return el && el.__dpState;
    }).filter(Boolean);
  }

  function init() {
    TARGETS.forEach(function (id) {
      var el = document.getElementById(id);
      if (el) enhance(el);
    });
    document.addEventListener("click", function (e) {
      allStates().forEach(function (st) {
        if (st.open && !st.wrap.contains(e.target)) close(st);
      });
    });
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape") return;
      allStates().forEach(function (st) { if (st.open) close(st); });
    });
    // 弹窗内是 fixed 定位，滚动或改窗口大小后需要重新跟一下按钮位置，
    // 否则面板会飘在原地。滚动用捕获阶段，内层 modal-body 的滚动也能拿到。
    window.addEventListener("scroll", repositionOpen, true);
    window.addEventListener("resize", repositionOpen);
  }

  /** 已打开的 fixed 面板跟随按钮重新定位 */
  function repositionOpen() {
    allStates().forEach(function (st) {
      if (st.open && st.panel.classList.contains("dp-panel-fixed")) placePanel(st);
    });
  }

  /** 弹窗打开/关闭时由业务 JS 调用，立即同步显示文本并收起面板 */
  function syncAll() {
    allStates().forEach(function (st) { syncText(st); });
  }
  function closeAll() {
    allStates().forEach(function (st) { if (st.open) close(st); });
  }

  global.DatePicker = { init: init, enhance: enhance, syncAll: syncAll, closeAll: closeAll };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})(window);
