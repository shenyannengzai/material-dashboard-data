/**
 * 纯 SVG 环形饼图组件（零依赖，不联网）。
 *
 * 为什么不引图表库：看板的数据源改造已确认「不依赖任何外部网络」，
 * 引 echarts / chart.js 要么加大体积、要么需要 CDN（内网/断网就白屏）。
 * 这里手写 path 计算，只产出静态 SVG 字符串，渲染成本极低。
 *
 * 用法：
 *   Pie.render({
 *     items: [{ name, value, color, extra }],   // extra 可放条数等附加信息
 *     total: 数字,                               // 不传则自动求和
 *     centerTitle: "合计",                       // 圆心主标题
 *     centerValue: "¥171.33万",                  // 圆心主数值
 *     mode: "donut" | "pie",                     // 默认 donut
 *     legend: true,                              // 是否输出右侧图例
 *     legendCols: 1,
 *     size: 220,                                 // 直径
 *     thickness: 30                              // 环宽（donut 生效）
 *   })
 *
 * 设计要点：
 *   - 只有 1 个分项时画整圆（path 的 A 指令在起止点重合时会退化成不画）。
 *   - 小切片（<3%）在环形图上会细到看不见，故图例里仍完整列出，并在
 *     提示里给出精确百分比，不靠肉眼读弧度。
 */
window.Pie = (function () {
  "use strict";

  var DEFAULT_COLORS = [
    "#2563eb", "#0d9488", "#d97706", "#7c3aed", "#db2777",
    "#0891b2", "#65a30d", "#4f46e5", "#ea580c", "#0f766e",
    "#9333ea", "#0284c7", "#ca8a04", "#be123c", "#15803d"
  ];

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function pctText(v, total) {
    if (!total) return "0.0%";
    return (v / total * 100).toFixed(1) + "%";
  }

  /** 极坐标转直角坐标；0 度在 12 点方向，顺时针为正 */
  function polar(cx, cy, r, deg) {
    var rad = (deg - 90) * Math.PI / 180;
    return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
  }

  /** 生成一个扇环（donut）或扇形（pie）的 path */
  function slicePath(cx, cy, rOuter, rInner, startDeg, endDeg) {
    var large = (endDeg - startDeg) > 180 ? 1 : 0;
    var p1 = polar(cx, cy, rOuter, startDeg);
    var p2 = polar(cx, cy, rOuter, endDeg);

    if (rInner <= 0) {
      // 实心扇形
      return "M " + cx + " " + cy +
        " L " + p1.x.toFixed(2) + " " + p1.y.toFixed(2) +
        " A " + rOuter + " " + rOuter + " 0 " + large + " 1 " +
        p2.x.toFixed(2) + " " + p2.y.toFixed(2) + " Z";
    }
    var p3 = polar(cx, cy, rInner, endDeg);
    var p4 = polar(cx, cy, rInner, startDeg);
    return "M " + p1.x.toFixed(2) + " " + p1.y.toFixed(2) +
      " A " + rOuter + " " + rOuter + " 0 " + large + " 1 " +
      p2.x.toFixed(2) + " " + p2.y.toFixed(2) +
      " L " + p3.x.toFixed(2) + " " + p3.y.toFixed(2) +
      " A " + rInner + " " + rInner + " 0 " + large + " 0 " +
      p4.x.toFixed(2) + " " + p4.y.toFixed(2) + " Z";
  }

  function render(opts) {
    opts = opts || {};
    var items = (opts.items || []).filter(function (it) {
      return it && Number(it.value) > 0;
    });
    var total = opts.total != null
      ? Number(opts.total)
      : items.reduce(function (a, it) { return a + Number(it.value); }, 0);

    if (!items.length) {
      return '<div class="pie-empty">暂无数据</div>';
    }

    var size = opts.size || 220;
    var thickness = opts.thickness || 30;
    var donut = (opts.mode || "donut") !== "pie";
    var cx = size / 2, cy = size / 2;
    var rOuter = size / 2 - 2;
    var rInner = donut ? Math.max(0, rOuter - thickness) : 0;

    var paths = [];
    var acc = 0;
    items.forEach(function (it, i) {
      var color = it.color || DEFAULT_COLORS[i % DEFAULT_COLORS.length];
      var val = Number(it.value);
      var sweep = total ? val / total * 360 : 0;

      // 浮点误差可能让最后一片差一点点收不拢，最后一片直接对齐到 360
      var start = acc;
      var end = (i === items.length - 1) ? 360 : acc + sweep;
      acc = end;

      var tip = it.name + "\n" + (it.display != null ? it.display : val) +
        "  ·  " + pctText(val, total) +
        (it.extra ? "\n" + it.extra : "");

      if (sweep <= 0) return;

      if (items.length === 1 || end - start >= 359.99) {
        // 单片占满：直接画两个同心圆，避免 A 指令起止重合画不出来
        paths.push('<circle cx="' + cx + '" cy="' + cy + '" r="' + rOuter +
          '" fill="' + color + '"><title>' + esc(tip) + '</title></circle>');
        if (donut) {
          paths.push('<circle cx="' + cx + '" cy="' + cy + '" r="' + rInner +
            '" fill="var(--surface)"></circle>');
        }
        return;
      }

      paths.push('<path d="' + slicePath(cx, cy, rOuter, rInner, start, end) +
        '" fill="' + color + '" stroke="var(--surface)" stroke-width="1.2">' +
        '<title>' + esc(tip) + '</title></path>');
    });

    var center = "";
    if (donut) {
      var cTitle = opts.centerTitle || "合计";
      var cValue = opts.centerValue || "";
      center =
        '<text x="' + cx + '" y="' + (cy - 6) + '" text-anchor="middle" ' +
          'class="pie-center-title">' + esc(cTitle) + '</text>' +
        '<text x="' + cx + '" y="' + (cy + 15) + '" text-anchor="middle" ' +
          'class="pie-center-value">' + esc(cValue) + '</text>';
    }

    var svg = '<svg class="pie-svg" viewBox="0 0 ' + size + ' ' + size + '" ' +
      'width="' + size + '" height="' + size + '" role="img" aria-label="' +
      esc(opts.ariaLabel || "占比饼图") + '">' + paths.join("") + center + '</svg>';

    var legend = "";
    if (opts.legend !== false) {
      // 图例按值降序，和饼图大小顺序一致，便于对照
      legend = '<ul class="pie-legend">' + items.map(function (it, i) {
        var color = it.color || DEFAULT_COLORS[i % DEFAULT_COLORS.length];
        return '<li class="pie-legend-item">' +
          '<span class="pie-dot" style="background:' + color + '"></span>' +
          '<span class="pie-legend-name" title="' + esc(it.name) + '">' + esc(it.name) + '</span>' +
          '<span class="pie-legend-value">' + esc(it.display != null ? it.display : it.value) + '</span>' +
          '<span class="pie-legend-pct">' + pctText(Number(it.value), total) + '</span>' +
          '</li>';
      }).join("") + '</ul>';
    }

    return '<div class="pie-block">' +
      '<div class="pie-canvas">' + svg + '</div>' +
      legend +
      '</div>';
  }

  return { render: render, colors: DEFAULT_COLORS, pct: pctText };
})();
