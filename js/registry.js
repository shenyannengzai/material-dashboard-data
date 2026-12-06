/**
 * 通用模块注册器（每日看板与双周看板共用）
 * 新增模块步骤：
 *   1) 在页面 HTML 增加一个 <section id="xxxModule" class="module-slot"></section>
 *   2) 调用 ModuleRegistry.register({ id, title, slot, render })
 * render(el, current) 中的 current 为 { date, record }
 */
window.ModuleRegistry = (function () {
  var modules = [];
  return {
    register: function (m) {
      if (!m || !m.slot || typeof m.render !== "function") return;
      modules.push(m);
    },
    renderAll: function (current) {
      modules.forEach(function (m) {
        var el = document.getElementById(m.slot);
        if (el && current && current.record) m.render(el, current);
      });
    },
    titles: function () { return modules.map(function (m) { return m.title; }); }
  };
})();
