#!/usr/bin/env python3
"""
从每日消耗底表 CSV 生成「按原始素材方向的全量消耗聚合」direction-agg.json。

背景：daily.json 出于体积考虑只保留当日 TOP20 明细（rows）+ 全量总消耗（dayTotal），
导致「分方向数据」只能统计 TOP20，合计远小于当日总消耗。本脚本从底表 CSV 重新
聚合出每个日期、每个原始方向的消耗与条数，供看板分方向表格使用。

关键约定：
- 存的是「原始方向」（素材名称按 '-' 切分的第 2 段，与前端 RuleEngine.rawDirectionOf 一致），
  不做规则归一化。这样用户在「取数逻辑修改器」里改规则后，前端能按新规则实时重算。
- 无方向的素材归入「未分类」，保证各方向合计 == dayTotal。
- 找不到底表 CSV 的日期不写入，前端会回退到 TOP20 口径并明确标注。

用法：
    python3 scripts/build_direction_agg.py                 # 扫描 Downloads + 项目内所有底表
    python3 scripts/build_direction_agg.py --csv a.csv b.csv
    python3 scripts/build_direction_agg.py --dry           # 只预演不写文件
"""
import argparse
import csv
import glob
import io
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "dashboard", "data", "direction-agg.json")
DAILY = os.path.join(ROOT, "dashboard", "data", "daily.json")
ARCHIVE = os.path.join(ROOT, "downloads")

DATE_KEYS = ["数据统计时间", "墨攻数据拉取时间", "统计日期", "日期", "date"]
CID_KEYS = ["素材cid", "素材CID", "素材Cid", "cid"]
NAME_KEYS = ["素材名称", "素材名", "name"]
SPEND_KEYS = ["消耗", "消耗金额", "消费", "spend"]
DIR_KEYS = ["素材方向", "方向", "direction"]

UNCLASSIFIED = "未分类"


def log(msg):
    # 被 `... | tail -3` 调用时，tail 读够行数就关管道，
    # Python 继续 print 会抛 BrokenPipeError（曾导致整轮同步误判失败）。
    # 标准做法：捕获后把 stdout 指向 devnull，退出时 flush 也不再报错。
    try:
        print(msg, flush=True)
    except BrokenPipeError:
        devnull = os.open(os.devnull, os.O_WRONLY)
        os.dup2(devnull, sys.stdout.fileno())


def to_number(v):
    if v is None:
        return 0.0
    s = str(v).strip().replace(",", "").replace("¥", "")
    if not s:
        return 0.0
    try:
        return float(s)
    except ValueError:
        m = re.match(r"^-?\d+(?:\.\d+)?", s)
        return float(m.group(0)) if m else 0.0


def pick_col(headers, keys):
    low = [str(h).strip().lower() for h in headers]
    for k in keys:
        if k.lower() in low:
            return low.index(k.lower())
    return -1


def read_csv(path):
    with open(path, "rb") as f:
        raw = f.read()
    for enc in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            text = raw.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    else:
        text = raw.decode("utf-8", errors="replace")
    return list(csv.reader(io.StringIO(text)))


def raw_direction_of(name):
    """与前端 RuleEngine.rawDirectionOf 一致：名称按 '-' 切分取第 2 段。"""
    parts = str(name or "").split("-")
    if len(parts) > 1 and parts[1].strip():
        return parts[1].strip()
    return ""


def collect_csv(path):
    """返回 {date: {rawDir: {'amount':x,'count':n}}}"""
    table = read_csv(path)
    if not table:
        return {}
    headers = table[0]
    i_date = pick_col(headers, DATE_KEYS)
    i_name = pick_col(headers, NAME_KEYS)
    i_cid = pick_col(headers, CID_KEYS)
    i_spend = pick_col(headers, SPEND_KEYS)
    i_dir = pick_col(headers, DIR_KEYS)
    if i_name == -1 or (i_spend == -1 and i_cid == -1):
        return {}

    buckets = {}
    for cells in table[1:]:
        if not cells:
            continue

        def cell(i):
            return cells[i].strip() if 0 <= i < len(cells) else ""

        date = cell(i_date) if i_date != -1 else ""
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", date):
            continue
        name = cell(i_name)
        cid = cell(i_cid)
        if not name and not cid:
            continue
        spend = to_number(cell(i_spend)) if i_spend != -1 else 0.0

        raw = cell(i_dir) if i_dir != -1 else ""
        if not raw:
            raw = raw_direction_of(name)
        if not raw:
            raw = UNCLASSIFIED

        day = buckets.setdefault(date, {})
        slot = day.setdefault(raw, {"amount": 0.0, "count": 0})
        slot["amount"] += spend
        slot["count"] += 1
    return buckets


def date_from_filename(path):
    """从 '11.29日耗.csv' / '11.13消耗csv.csv' 之类文件名猜日期。"""
    b = os.path.basename(path)
    m = re.match(r"^(\d{1,2})\.(\d{1,2})(?:[^\d]|$)", b)
    if not m:
        return None
    mo, day = int(m.group(1)), int(m.group(2))
    if not (1 <= mo <= 12 and 1 <= day <= 31):
        return None
    return "2026-%02d-%02d" % (mo, day)


def find_csvs(explicit):
    if explicit:
        return [os.path.abspath(p) for p in explicit if os.path.exists(p)]
    roots = [
        os.path.expanduser("~/汽水音乐数据"),   # 用户统一存放底表的目录（优先）
        os.path.expanduser("~/Downloads"),
        ARCHIVE,
    ]
    found = []
    for d in roots:
        if not os.path.isdir(d):
            continue
        for p in glob.glob(os.path.join(d, "*.csv")):
            b = os.path.basename(p)
            # 只认「日耗 / 消耗」这类全量底表，排除 top50/top500/过审/多周期筛选表
            if re.search(r"top\d|过审|筛选|大于|新素材", b, re.I):
                continue
            if not re.search(r"日耗|消耗|csv", b, re.I):
                continue
            if date_from_filename(p):
                found.append(p)
    return sorted(set(found))


def archive_csv(path):
    """把底表 CSV 归档到项目 downloads/，避免 Downloads 被清理后无法重算。
    同名文件已存在则跳过（不覆盖，保留最早那份）。"""
    try:
        os.makedirs(ARCHIVE, exist_ok=True)
        dst = os.path.join(ARCHIVE, os.path.basename(path))
        if os.path.exists(dst):
            return False
        import shutil
        shutil.copy2(path, dst)
        return True
    except Exception as e:
        log("  ! 归档失败 %s: %s" % (os.path.basename(path), e))
        return False


def main():
    ap = argparse.ArgumentParser(description="生成全量底表方向聚合 direction-agg.json")
    ap.add_argument("csv", nargs="*", help="显式指定底表 CSV（默认扫描 Downloads）")
    ap.add_argument("--dry", action="store_true", help="只预演，不写文件")
    ap.add_argument("--no-archive", action="store_true", help="不把源 CSV 归档到项目 downloads/")
    args = ap.parse_args()

    paths = find_csvs(args.csv)
    log("扫描到底表 CSV：%d 份" % len(paths))

    archived = 0
    if not args.no_archive and not args.dry:
        for p in paths:
            if not os.path.abspath(p).startswith(ARCHIVE) and archive_csv(p):
                archived += 1
        if archived:
            log("已归档 %d 份源底表到 %s" % (archived, os.path.relpath(ARCHIVE, ROOT)))

    merged = {}
    for p in paths:
        b = os.path.basename(p)
        buckets = collect_csv(p)
        if not buckets:
            log("  · 跳过（无有效日期/表头）：%s" % b)
            continue
        # 多日期 CSV（如整月导出）也支持
        added = 0
        for date, dirs in buckets.items():
            if date in merged:
                # 同日多份：以行数更全的为准（避免重复累加）。这里取条数更大的。
                old_n = sum(x["count"] for x in merged[date].values())
                new_n = sum(x["count"] for x in dirs.values())
                if new_n <= old_n:
                    continue
            merged[date] = dirs
            added += 1
        log("  · %s → %d 个日期" % (b, added))

    # 与 daily.json 对齐：只保留看板里存在的日期
    daily = {}
    if os.path.exists(DAILY):
        daily = json.load(open(DAILY, encoding="utf-8")).get("dates") or {}

    out = {}
    skipped = []
    for date in sorted(daily):
        if date not in merged:
            skipped.append(date)
            continue
        dirs = {}
        for raw, slot in merged[date].items():
            dirs[raw] = {
                "amount": round(slot["amount"], 2),
                "count": slot["count"],
            }
        total = round(sum(x["amount"] for x in dirs.values()), 2)
        out[date] = {
            "dirs": dirs,
            "total": total,
            "count": sum(x["count"] for x in dirs.values()),
            "source": "全量底表CSV",
        }

    log("生成方向聚合：%d 天；缺少底表被跳过：%d 天 %s" % (
        len(out), len(skipped), ("(" + ",".join(skipped) + ")") if skipped else ""))
    if out:
        sample = sorted(out)[-1]
        s = out[sample]
        log("  样例 %s：%d 方向 / %d 条 / ¥%s（daily dayTotal=¥%s）" % (
            sample, len(s["dirs"]), s["count"],
            format(s["total"], ",.2f"),
            format((daily.get(sample) or {}).get("dayTotal") or 0, ",.2f")))

    if args.dry:
        log("dry-run：未写入文件")
        return 0

    payload = {
        "version": 1,
        "generated_at": __import__("datetime").datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "note": "按原始素材方向聚合的全量底表消耗；前端按取数规则实时归一化方向名",
        "dates": out,
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    log("已写入 %s（%.1f KB）" % (os.path.relpath(OUT, ROOT), os.path.getsize(OUT) / 1024))
    return 0


if __name__ == "__main__":
    sys.exit(main())
