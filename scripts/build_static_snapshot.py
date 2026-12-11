#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
生成看板静态数据快照（方案 1：读写分离的"读"通道）。

产出 dashboard/data/ 下的 JSON 文件，随站点一起发布：
    meta.json       快照索引：版本号 / 生成时间 / 来源 / 各模块条数
    daily.json      每日 TOP20 追踪（含分组聚合）
    review.json     每日新过审素材
    biweekly.json   双周新素材 2000+
    rules.json      取数逻辑规则（仅云端来源可生成）

前端 js/snapshot.js 优先读这些文件，读不到再回落云端数据库。
好处：云端欠费 / 隔离 / 超时时，看板仍能完整展示最后一次快照，不再白屏。

数据来源（2026-12-09 起云端已彻底停用，用户要求「以后都不用走云端」）：
    --source current 以 dashboard/data 下现有 JSON 为准重建（**现在的默认**）
    --source local   从 backups/ 下的历史备份与飞书导出重建（灾备用）
    --source cloud   从云端数据库 REST 读取（已 402 停用，仅保留代码）

默认改成 current 的原因：云端 REST 返回 402 Payment Required，
继续默认走 cloud 会让每次重建都先失败一次再手动换参数，
而且失败时会连带打出一堆误导性的「读取失败」日志。

两种快照粒度：
    --detail full    保留逐条明细（默认；静态文件不占云配额，明细可直接查看/复制）
    --detail compact 只存统计口径（文件更小，前端展示方向统计表）

用法：
    python3 scripts/build_static_snapshot.py                      # 本地 current → 全量明细
    python3 scripts/build_static_snapshot.py --source local       # 本地备份重建
    python3 scripts/build_static_snapshot.py --dry                # 只打印不写文件
"""

import json
import os
import re
import sys
import urllib.parse
import urllib.request
from collections import Counter
from datetime import datetime, timezone

ENDPOINT = os.environ.get(
    "WB_ENDPOINT", "https://material-dashboard-97048.app.workbuddy.host"
)
PUBLISHABLE_KEY = os.environ.get(
    "WB_PK", "wbpk_kuUFBppL85PvwGtqsmT62W_yEJrcIC0ApJuaH0enOjXs8u4JZe8p4wn"
)
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, "dashboard", "data")
CID_LEN = 32


def log(msg):
    # 被 `... | tail` 调用时下游提前关管道会抛 BrokenPipeError，
    # 捕获后把 stdout 指向 devnull，避免整轮同步被误判为失败。
    try:
        print(msg, flush=True)
    except BrokenPipeError:
        devnull = os.open(os.devnull, os.O_WRONLY)
        os.dup2(devnull, sys.stdout.fileno())


# ---------------------------------------------------------------- 云端读取


def rest(table, params=None):
    qs = urllib.parse.urlencode(params or {})
    url = "%s/.cloud/database/rest/%s%s" % (ENDPOINT, table, ("?" + qs) if qs else "")
    req = urllib.request.Request(url, method="GET")
    req.add_header("x-wb-webapp-access-key", PUBLISHABLE_KEY)
    with urllib.request.urlopen(req, timeout=60) as resp:
        body = resp.read().decode("utf-8")
        return json.loads(body) if body.strip() else []


def from_cloud():
    """从云端读取四张表，返回与静态文件结构一致的字典。"""
    log("  读取 material_daily …")
    daily_rows = rest("material_daily", {"select": "*", "order": "stat_date.asc"})
    daily = {}
    for r in daily_rows or []:
        date = r.get("stat_date")
        if not date:
            continue
        daily[date] = {
            "rows": r.get("rows") or [],
            "dayTotal": r.get("day_total"),
            "dayRecords": r.get("day_records"),
            "top20Total": r.get("top20_total"),
            "groupAgg": r.get("group_agg"),
            "source": r.get("source") or "云端",
            "updatedAt": r.get("updated_at") or "",
        }

    log("  读取 material_review …")
    review_rows = rest("material_review", {"select": "*", "order": "review_date.asc"})
    review = {}
    for r in review_rows or []:
        key = r.get("review_date")
        if not key:
            continue
        review[key] = {
            "rows": r.get("rows") or [],
            "source": r.get("source") or "云端",
            "updatedAt": r.get("updated_at") or "",
            "keptCount": r.get("kept_count"),
            "removedCount": r.get("removed_count") or 0,
        }

    log("  读取 material_biweekly …")
    bw_rows = rest("material_biweekly", {"select": "*", "order": "period.asc"})
    biweekly = {}
    for r in bw_rows or []:
        key = r.get("period")
        if not key:
            continue
        biweekly[key] = {
            "rows": r.get("rows") or [],
            "total": r.get("total"),
            "materialCount": r.get("material_count"),
            "threshold": r.get("threshold"),
            "dateRange": r.get("date_range") or "",
            "creationRange": r.get("creation_range") or "",
            "source": r.get("source") or "云端",
            "updatedAt": r.get("updated_at") or "",
        }

    log("  读取 music_chart …")
    try:
        charts = rest("music_chart", {"select": "*", "order": "stat_date.desc", "limit": "200"}) or []
    except Exception as e:
        log("    榜单表读取失败（非致命）：%s" % str(e)[:120])
        charts = []

    log("  读取 data_rules …")
    rules = rest("data_rules", {
        "select": "section,key_text,value_text,note,sort_order",
        "order": "sort_order.asc",
    }) or []

    return {"daily": daily, "review": review, "biweekly": biweekly, "rules": rules, "charts": charts}


# ---------------------------------------------------------------- 本地重建


def latest(pattern):
    """取 backups 下匹配的最新文件。"""
    hits = []
    for dirpath, _dirnames, filenames in os.walk(os.path.join(ROOT, "backups")):
        for name in filenames:
            path = os.path.join(dirpath, name)
            if re.search(pattern, path):
                hits.append((os.path.getmtime(path), path))
    if not hits:
        return None
    hits.sort(reverse=True)
    return hits[0][1]


def parse_annotated_csv(blob):
    """解析飞书导出的 annotated_csv（形如 `[row=2] a,b,c`）为二维数组。"""
    rows = {}
    for line in str(blob or "").split("\n"):
        m = re.match(r"\[row=(\d+)\]\s*(.*)$", line)
        if not m:
            continue
        cells = [c.strip() for c in m.group(2).split(",")]
        rows[int(m.group(1))] = cells
    if not rows:
        return []
    order = sorted(rows)
    return [rows[i] for i in order]


def guess_direction(name):
    """从素材名称的第二段取方向，保留 LUNA_ 前缀。"""
    parts = str(name or "").split("-")
    if len(parts) > 1 and parts[1].strip():
        return parts[1].strip()
    return "未分类"


def from_local():
    """用 backups/ 下的历史备份重建。适用于云端不可用（欠费/隔离）时。"""
    daily, review, biweekly, rules = {}, {}, {}, []

    # 1) 每日数据：云端表快照
    p_daily = latest(r"baas-[\d-]+/material_daily\.json$")
    if p_daily:
        log("  每日数据 ← %s" % os.path.relpath(p_daily, ROOT))
        for r in json.load(open(p_daily, encoding="utf-8")):
            date = r.get("stat_date")
            if not date:
                continue
            daily[date] = {
                "rows": r.get("rows") or [],
                "dayTotal": r.get("day_total"),
                "dayRecords": r.get("day_records"),
                "top20Total": r.get("top20_total"),
                "groupAgg": r.get("group_agg"),
                "source": r.get("source") or "历史备份",
                "updatedAt": r.get("updated_at") or "",
            }
    else:
        log("  ! 未找到每日数据备份")

    # 2) 分组聚合单独备份：按日期合并进每日数据
    p_agg = latest(r"group_agg-[\d-]+/group_agg-before-rules\.json$")
    if p_agg:
        log("  分组聚合 ← %s" % os.path.relpath(p_agg, ROOT))
        for r in json.load(open(p_agg, encoding="utf-8")):
            date = r.get("stat_date")
            if date and date in daily and r.get("group_agg"):
                daily[date]["groupAgg"] = r.get("group_agg")

    # 3) 新过审：飞书「每日新过审素材汇总」导出
    p_review = latest(r"feishu-[\d-]+/review\.json$")
    if p_review:
        log("  新过审 ← %s" % os.path.relpath(p_review, ROOT))
        payload = json.load(open(p_review, encoding="utf-8"))
        table = parse_annotated_csv((payload.get("data") or {}).get("annotated_csv"))
        buckets = {}
        for cells in table[1:]:
            if len(cells) < 3:
                continue
            date = cells[0].replace("/", "-")
            if not re.match(r"\d{4}-\d{2}-\d{2}$", date):
                continue
            buckets.setdefault(date, []).append({
                "reviewDate": date,
                "cid": cells[1],
                "name": cells[2],
                "direction": guess_direction(cells[2]),
            })
        for date, rows in buckets.items():
            review[date] = {
                "rows": rows,
                "source": "飞书历史快照",
                "updatedAt": "",
                "keptCount": len(rows),
                "removedCount": 0,
            }
    else:
        log("  ! 未找到新过审备份")

    # 4) 双周：飞书导出，按 CID 合并日耗
    p_bw = latest(r"feishu-[\d-]+/biweekly\.json$")
    if p_bw:
        log("  双周数据 ← %s" % os.path.relpath(p_bw, ROOT))
        payload = json.load(open(p_bw, encoding="utf-8"))
        table = parse_annotated_csv((payload.get("data") or {}).get("annotated_csv"))
        merged = {}
        for cells in table[1:]:
            if len(cells) < 5:
                continue
            raw_date = cells[0]
            m = re.match(r"(\d{1,2})月(\d{1,2})日", raw_date)
            if not m:
                continue
            date = "2026-%02d-%02d" % (int(m.group(1)), int(m.group(2)))
            cid = cells[1]
            if not cid:
                continue
            try:
                spend = float(cells[3] or 0)
            except ValueError:
                spend = 0.0
            slot = merged.setdefault(cid, {
                "素材cid": cid,
                "素材名称": cells[2],
                "素材方向": cells[4] or guess_direction(cells[2]),
                "消耗": 0.0,
                "dates": set(),
            })
            slot["消耗"] += spend
            slot["dates"].add(date)

        if merged:
            all_dates = sorted({d for s in merged.values() for d in s["dates"]})
            date_range = all_dates[0] if len(all_dates) == 1 else "%s~%s" % (all_dates[0], all_dates[-1])
            rows = []
            for slot in merged.values():
                rows.append({
                    "消耗日期": date_range,
                    "素材cid": slot["素材cid"],
                    "素材名称": slot["素材名称"],
                    "消耗": round(slot["消耗"], 2),
                    "素材方向": slot["素材方向"],
                })
            rows.sort(key=lambda r: -r["消耗"])
            biweekly[date_range] = {
                "rows": rows,
                "total": round(sum(r["消耗"] for r in rows), 2),
                "materialCount": len(rows),
                "threshold": 2000,
                "dateRange": date_range,
                "creationRange": "",
                "source": "飞书历史快照（按 CID 合并日耗）",
                "updatedAt": "",
            }
    else:
        log("  ! 未找到双周数据备份")

    log("  ! 规则与音乐榜单无法从本地备份还原，前端将使用内置规则快照")
    return {"daily": daily, "review": review, "biweekly": biweekly, "rules": rules, "charts": []}


# ---------------------------------------------------------------- 压缩


def compact_rows(rows, mode):
    """与前端 StatsCompact 一致：压缩为单元素统计对象。"""
    dir_map = {}
    total = 0.0
    cids = []
    for r in rows or []:
        if not isinstance(r, dict):
            continue
        if mode == "biweekly":
            name = str(r.get("素材方向") or "未分类")
            amount = float(r.get("消耗") or 0)
        else:
            name = str(r.get("direction") or "未分类")
            amount = 0.0
        slot = dir_map.setdefault(name, [0, 0.0])
        slot[0] += 1
        slot[1] += amount
        total += amount
        if mode == "review":
            cid = "".join(ch for ch in str(r.get("cid") or "").lower() if ch in "0123456789abcdef")[:CID_LEN]
            if cid:
                cids.append(cid)
    dirs = sorted(([k, v[0], round(v[1], 2)] for k, v in dir_map.items()), key=lambda x: (-x[2], -x[1]))
    return [{"__compact": 1, "count": len(rows or []), "total": round(total, 2), "dirs": dirs, "cids": "".join(cids)}]


def apply_detail(data, detail):
    if detail == "full":
        return data
    for key, record in data["review"].items():
        if not _is_compact(record.get("rows")):
            compact = compact_rows(record.get("rows"), "review")
            compact[0]["dropped"] = int(record.get("removedCount") or 0)
            record["rows"] = compact
    for key, record in data["biweekly"].items():
        if not _is_compact(record.get("rows")):
            record["rows"] = compact_rows(record.get("rows"), "biweekly")
    return data


def _is_compact(rows):
    return isinstance(rows, list) and len(rows) == 1 and isinstance(rows[0], dict) and rows[0].get("__compact")


# ---------------------------------------------------------------- 写盘


def dump(path, obj):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
    return os.path.getsize(path)


def load_remote_config():
    """读取远端托管配置（由 push_remote.py 首次配置时写入）。"""
    path = os.path.join(ROOT, "scripts", "remote_config.json")
    if not os.path.exists(path):
        return {}
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f) or {}
    except Exception:
        return {}


def build_snap_js(data, meta, slim=None):
    """生成单文件 JSONP 数据包。

    为什么用 JSONP 而不是 fetch：跨域 fetch 需要目标站返回 CORS 头，
    而 <script> 标签不受同源策略限制，任何静态托管都能用，且无需服务端配合。
    整个数据集打成一个文件，避免多文件先后到达导致的状态不一致。

    slim 参数（2026-12-10 性能优化）：
      主看板 project-summary.html 只需要 daily / rules / charts / directionAgg，
      却一直在下载 review（710 KB，占整包 66%）——新过审素材是另一个页面才看的。
      实测整包 1074 KB，砍掉 review 后约 640 KB，首屏少下传 40%。
      传入 slim="daily" 时生成不含 review 的版本（snap-daily.js）。
    """
    payload = {
        "version": meta["version"],
        "generated_at": meta["generated_at"],
        "source": meta["source"],
        "daily": data["daily"],
        "review": data["review"],
        "biweekly": data["biweekly"],
        "rules": data["rules"],
        "charts": data.get("charts") or [],
        # 全量底表按原始方向聚合：分方向表格用它能拆当日总消耗（而非仅 TOP20）。
        # 独立文件，不随 daily.json 重建丢失；本地构建后随站点发布。
        "directionAgg": read_existing("direction-agg.json", "dates") or {},
    }
    if slim:
        # 精简包：主看板用不到 review / biweekly，去掉能省 720 KB
        payload.pop("review", None)
        payload.pop("biweekly", None)
        # 再砍 groupSigs（2026-12-10 第二刀）：
        # groupSigs 是「归类签名」，只在「取数逻辑修改器」里重算分组时用
        # （GroupRecalc.scan/run），主看板渲染只看 groupAgg（现成的聚合结论）。
        # 实测 37 天共占 363 KB —— 精简包里 54% 的体积在这儿。
        # 需要它的页面只有 data-rule-editor.html，那个页面取完整 snap.js。
        #
        # 安全性：GroupRecalc 的注释明确写了「不自动跑」，且 project-summary
        # 根本没加载 data-rule-store.js（重算按钮在规则修改器里），
        # 所以主看板拿不到签名也不会有任何功能缺失。
        trimmed = {}
        for day, rec in (payload.get("daily") or {}).items():
            if isinstance(rec, dict) and "groupSigs" in rec:
                rec = {k: v for k, v in rec.items() if k != "groupSigs"}
            trimmed[day] = rec
        payload["daily"] = trimmed
        payload["slim"] = slim
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    return "window.__SNAPSHOT__=%s;\n" % body


def read_existing(name, key=None):
    """读取已有快照文件，用于「本轮没有新数据时保留旧内容」。

    规则和音乐榜单无法从本地备份重建，若不保留，每次 --source local
    都会把已导出的规则/榜单清空。这里做兜底读取。
    """
    path = os.path.join(OUT_DIR, name)
    if not os.path.exists(path):
        return None
    try:
        with open(path, encoding="utf-8") as f:
            obj = json.load(f)
        return obj.get(key) if key else obj
    except Exception:
        return None


def read_previous_snapshot_daily():
    """从现有 snap.js 里读出 daily，用作 --source current 的回填源。

    为什么不从 daily.json 回填：current 模式的 data["daily"] 就是 daily.json，
    拿它自己补自己没有意义。缺的那天只可能还留在上一份 snap.js 里。
    2026-12-06 就是这么丢的（daily.json 从来没有它，快照有），
    也是这么找回的（从含它的那份 snap.js 取回，写回 daily.json）。
    """
    path = os.path.join(OUT_DIR, "snap.js")
    if not os.path.exists(path):
        return {}
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
        m = re.search(r"window\.__SNAPSHOT__=(\{.*\});?\s*$", text, re.S)
        if not m:
            return {}
        return (json.loads(m.group(1)).get("daily") or {})
    except Exception as e:
        log("  读取上一份 snap.js 失败（跳过回填）：%s" % str(e)[:120])
        return {}


def from_current():
    """直接以 dashboard/data 下现有 JSON 为准重建快照。

    适用于「已经在本地导入/重算过数据（如 import_daily_csv.py、build_direction_agg.py），
    只差把它固化成快照」的场景。与 from_local 的区别：不清洗、不回退历史备份，
    当前文件是什么就用什么，避免旧备份覆盖刚导入的新数据。
    """
    def load(name, key=None):
        p = os.path.join(OUT_DIR, name)
        if not os.path.exists(p):
            return None
        raw = json.load(open(p, encoding="utf-8"))
        return raw.get(key) if key else raw

    data = {
        "daily": load("daily.json", "dates") or {},
        "review": load("review.json", "dates") or {},
        "biweekly": load("biweekly.json", "periods") or {},
        "rules": load("rules.json") or [],
        "charts": load("charts.json", "rows") or [],
    }
    log("  每日 %d 天 / 新过审 %d 天 / 双周 %d 期 / 规则 %d 条 / 榜单 %d 行"
        % (len(data["daily"]), len(data["review"]), len(data["biweekly"]),
           len(data["rules"]), len(data["charts"])))
    return data


def main():
    # 2026-12-09：云端已彻底停用（欠费 402），用户明确要求「这个看板以后都不用走云端」。
    # 默认改为 current——以 dashboard/data 下现有 JSON 为准重建，纯本地、不联网。
    # cloud 分支保留但必须显式指定，且会先打一条警告。
    source = "current"
    detail = "full"
    dry = "--dry" in sys.argv
    for i, arg in enumerate(sys.argv):
        if arg == "--source" and i + 1 < len(sys.argv):
            source = sys.argv[i + 1]
        if arg.startswith("--source="):
            source = arg.split("=", 1)[1]
        if arg == "--detail" and i + 1 < len(sys.argv):
            detail = sys.argv[i + 1]
        if arg.startswith("--detail="):
            detail = arg.split("=", 1)[1]

    log("数据来源：%s    快照粒度：%s" % (source, detail))
    if source not in ("current", "local", "cloud"):
        log("未知的 --source：%s（只接受 current / local / cloud）" % source)
        return 2
    if source == "cloud":
        log("⚠ 云端已于 2026-12-09 停用（欠费 402），此路径仅供将来恢复云端时手动使用；"
            "日常请用默认的 current。")
    try:
        if source == "cloud":
            data = from_cloud()
        elif source == "current":
            data = from_current()
        else:
            data = from_local()
    except Exception as e:
        log("读取失败：%s" % str(e)[:200])
        log("云端已停用，请改用：--source current（用当前 dashboard/data，默认）"
            "或 --source local（历史备份）")
        return 1

    if not data["daily"] and not data["review"] and not data["biweekly"]:
        log("三类数据全为空，放弃写入（避免用空快照覆盖线上）")
        return 1

    # 每日数据：备份只到某一天，之后用 import_daily_csv.py 导入的新日期会丢。
    # 这里把已有 daily.json 里备份中没有的日期合并回来（新导入优先）。
    #
    # 2026-12-09 补的一个坑：原来这里是 `if source != "current"`，理由是
    # 「current 本来就取自 daily.json，无需回填」。但 onboard 有个更隐蔽的漏洞——
    # daily.json 自己会缺天（12-06 就是只在快照里存在、从没写进 daily.json），
    # 一旦用 --source current 重建，缺的那天就永久消失了。
    # 实证：提交 5c835b1 的 snap.js 有 36 天，紧接着的 d28d03f 用 current 重建
    # 只剩 35 天，12-06 被冲掉，线上「12-06 的消耗数据不见了」。
    # 所以 current 也要回填，回填源改成「上一份 snap.js」而不是 daily.json，
    # 因为 current 模式下 daily.json 就是 data 本身，从它回填没有意义。
    if source == "current":
        prev = read_previous_snapshot_daily()
        rescued = {}
        for date, rec in (prev or {}).items():
            if date not in data["daily"] and (rec or {}).get("rows"):
                rescued[date] = rec
        if rescued:
            data["daily"].update(rescued)
            log("  ⚠ 从上一份快照补回 %d 个 daily.json 里缺失的日期：%s"
                % (len(rescued), "、".join(sorted(rescued))))
    else:
        existed_daily = read_existing("daily.json", "dates") or {}
        rescued = {}
        for date, rec in existed_daily.items():
            if date not in data["daily"] and (rec or {}).get("rows"):
                rescued[date] = rec
        if rescued:
            data["daily"].update(rescued)
            log("  沿用已有快照中的 %d 个新日期：%s"
                % (len(rescued), "、".join(sorted(rescued))))

    # 新过审 / 双周数据：与 daily 同一类陷阱。
    # 本地飞书备份只到备份那天，之后在页面上导入或在飞书补录的日期会整段丢失。
    # 曾经因此把 11-30、12-01、12-02 共 1208 行过审数据冲掉，面板看起来「数据丢了」。
    # 规则：备份里没有的日期/期次，一律沿用已有快照；已有数据行数更多的，也用已有的。
    if source != "current":
        existed_review = read_existing("review.json", "dates") or {}
        review_added = []
        for date, rec in existed_review.items():
            cur = data["review"].get(date)
            cur_rows = len((cur or {}).get("rows") or [])
            old_rows = len((rec or {}).get("rows") or [])
            if not cur and old_rows:
                data["review"][date] = rec
                review_added.append(date)
            elif cur and old_rows > cur_rows:
                data["review"][date] = rec
                review_added.append(date + "(取更全版本)")
        if review_added:
            log("  新过审沿用已有快照中的 %d 个日期：%s"
                % (len(review_added), "、".join(sorted(review_added))))

        existed_bw = read_existing("biweekly.json", "periods") or {}
        bw_added = []
        for period, rec in existed_bw.items():
            cur = data["biweekly"].get(period)
            cur_rows = len((cur or {}).get("rows") or [])
            old_rows = len((rec or {}).get("rows") or [])
            if not cur and old_rows:
                data["biweekly"][period] = rec
                bw_added.append(period)
            elif cur and old_rows > cur_rows:
                data["biweekly"][period] = rec
                bw_added.append(period + "(取更全版本)")
        if bw_added:
            log("  双周沿用已有快照中的 %d 个期次：%s"
                % (len(bw_added), "、".join(sorted(bw_added))))

    # 规则与音乐榜单无法从本地备份重建：本轮为空时沿用已有文件，避免被清空
    if not data.get("rules"):
        kept = read_existing("rules.json")
        if kept:
            data["rules"] = kept
            log("  规则沿用已有快照：%d 条" % len(kept))
    if not (data.get("charts") or []):
        kept = read_existing("charts.json", "rows")
        if kept:
            data["charts"] = kept
            log("  榜单沿用已有快照：%d 行" % len(kept))

    data = apply_detail(data, detail)

    version = datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
    meta = {
        "version": version,
        "generated_at": datetime.now(timezone.utc).astimezone().strftime("%Y-%m-%d %H:%M:%S"),
        "source": source,
        "detail": detail,
        # 数据源已改为站点自有域名（data/ 同源读取），不再配置外部远端地址
        "remote": "",
        "counts": {
            "daily_dates": len(data["daily"]),
            "review_dates": len(data["review"]),
            "biweekly_periods": len(data["biweekly"]),
            "rules": len(data["rules"]),
            "charts": len(data.get("charts") or []),
        },
    }

    files = [
        ("meta.json", meta),
        ("daily.json", {"dates": data["daily"]}),
        ("review.json", {"dates": data["review"]}),
        ("biweekly.json", {"periods": data["biweekly"]}),
        (        "rules.json", data["rules"]),
        ("charts.json", {"rows": data.get("charts") or []}),
    ]
    # 方向聚合独立文件：由 build_direction_agg.py 从底表 CSV 生成，
    # 每日重建时原样保留（CSV 通常不会每天变），避免被冲掉。
    dir_agg = read_existing("direction-agg.json")
    if dir_agg:
        files.append(("direction-agg.json", dir_agg))
    # 全量日耗单曲/会员明细：由 build_full_daily.py 从底表 CSV 生成，
    # 非金币洞察 TOP10 用它取数（替代 daily.json 的 TOP20，命中天数回归 7 天窗口）。
    full_daily = read_existing("full-daily.json")
    if full_daily:
        files.append(("full-daily.json", full_daily))

    log("")
    for name, obj in files:
        payload = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
        size = len(payload.encode("utf-8"))
        if name == "meta.json":
            size = len(json.dumps({**meta, "version": version}, ensure_ascii=False))
        log("  %-14s %8.1f KB" % (name, size / 1024.0))
        if not dry:
            os.makedirs(OUT_DIR, exist_ok=True)
            dump(os.path.join(OUT_DIR, name), obj)

    # 单文件 JSONP 数据包：推送到免费静态托管，供线上页面直接加载
    snap_text = build_snap_js(data, meta)
    snap_size = len(snap_text.encode("utf-8"))
    log("  %-14s %8.1f KB  %s" % ("snap.js", snap_size / 1024.0,
                                  "（推送用数据包）" if meta["remote"] else "（未配置远端，仅本地留存）"))
    if not dry:
        os.makedirs(OUT_DIR, exist_ok=True)
        with open(os.path.join(OUT_DIR, "snap.js"), "w", encoding="utf-8") as f:
            f.write(snap_text)

    # 精简包：主看板专用，不含 review / biweekly。
    # 2026-12-10 加。主看板（project-summary）只消费 daily/rules/charts/directionAgg，
    # 却一直跟着下载 710 KB 的 review（占整包 66%）+ 9.5 KB biweekly，
    # 首屏白白多等。砍掉后整包约 640 KB，少下传约 40%。
    slim_text = build_snap_js(data, meta, slim="daily")
    slim_size = len(slim_text.encode("utf-8"))
    log("  %-14s %8.1f KB  （主看板精简包，省 %.0f%%）"
        % ("snap-daily.js", slim_size / 1024.0,
           (1 - float(slim_size) / snap_size) * 100 if snap_size else 0))
    if not dry:
        with open(os.path.join(OUT_DIR, "snap-daily.js"), "w", encoding="utf-8") as f:
            f.write(slim_text)

    log("")
    log("  每日 %d 天 / 新过审 %d 天 / 双周 %d 期 / 规则 %d 条 / 榜单 %d 行"
        % (len(data["daily"]), len(data["review"]), len(data["biweekly"]),
           len(data["rules"]), len(data.get("charts") or [])))
    if dry:
        log("  [dry-run] 未写入文件")
    else:
        log("  已写入 %s" % os.path.relpath(OUT_DIR, ROOT))
    return 0


if __name__ == "__main__":
    sys.exit(main())
