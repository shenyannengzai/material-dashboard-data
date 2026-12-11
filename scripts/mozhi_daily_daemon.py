#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
墨攻日耗 · 每日增量同步守护（替代 launchd 的 09:00~23:30 每 30 分钟轮巡）。

为什么改成常驻守护：
    本机 launchd 对所有 plist 都返回 EIO（连 /bin/echo 的最小测试 plist 也一样），
    `launchctl bootstrap` 根本装不上服务。项目里 insight_daily_daemon.py 早就踩过
    同一个坑并改用 pid 文件托管，这里沿用同一套办法。

    2026-12-10 的事故就发生在这上面：为了验证 launchd 是否可用，
    执行了一次 bootout 把原有的定时任务卸掉了，之后再也装不回去。

行为与原 launchd 配置等价：
    · 每天 09:00 起，每 30 分钟触发一次，直到 23:30
    · 每次跑的是幂等脚本 daily_sync_incremental.sh：
        拉到了 -> 入库、更新看板、推送；下一轮再跑会立刻判定「无事可做」
        没拉到 -> 什么都不动，继续等下一轮
    · 同一天内一旦成功拉到并入库，当天后续触发只做轻量判断，不再重复干活

    「成功」的判定不靠退出码，靠看板数据本身：daily.json 最后一个有数据日
    已经追上 min(今天-2, 平台可查上界) 就算完成。这样即使脚本中途失败、
    或平台回传延迟，下一轮仍会继续补，不会误判成「今天跑过了」。

用法：
    python3 scripts/mozhi_daily_daemon.py             # 前台常驻（调试）
    python3 scripts/mozhi_daily_daemon.py --once      # 立刻跑一次然后退出
    python3 scripts/mozhi_daily_daemon.py --at 09:05  # 自定义首次触发时间
"""

import argparse
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PY = sys.executable or "python3"
JOB = os.path.join(HERE, "daily_sync_incremental.sh")
# 双周「新素材 2000+」自动拉取（2026-12-10 接入）。
# 与日耗增量共用同一个守护循环、同一个 30 分钟槽位节奏，
# 但各自独立的幂等判断：日耗看 daily.json 最后一天，双周看 biweekly.json 的期。
BW_JOB = os.path.join(HERE, "daily_sync_biweekly.sh")
# 新过审素材（2026-12-10 接入）。与上面两个任务的节奏**不同**：
#   过审素材不依赖消耗回传，不存在「平台还没刷新」这件事，
#   所以不做 30 分钟轮巡 —— 工作日早上 9 点拉一次就够。
RV_JOB = os.path.join(HERE, "daily_sync_review.sh")
LOG_DIR = os.path.join(HERE, "logs")
STATE = os.path.join(LOG_DIR, "mozhi-daily-state.json")
DAILY_JSON = os.path.join(ROOT, "dashboard", "data", "daily.json")
BW_JSON = os.path.join(ROOT, "dashboard", "data", "biweekly.json")

CHECK_EVERY = 60          # 每 60 秒看一次表（精度足够，轮巡间隔是 30 分钟）
SLOT_MINUTES = 30         # 轮巡间隔
FIRST_AT = "09:00"
LAST_AT = "23:30"
# 新过审素材：工作日 09:00 起，09:00~11:00 之间只要还没成功就继续重试。
# 给两小时余量是因为机器可能休眠、cookie 可能临时失效要重登，
# 一次没拉成不能就这么空一天。中午之后就不再补了（数据已无意义）。
RV_FIRST_AT = "09:00"
RV_LAST_AT = "11:00"
# 日耗增量 / 双周新素材：高频重试窗口 09:00~11:00。
# 2026-12-11 用户要求：早上平台常因访问人多而卡顿，拿不到可查上界，
# 30 分钟槽位要干等到下一轮太慢。这个窗口内改为「拉到数据才停」，
# 失败/等待每分钟重试（CHECK_EVERY），不占用 30 分钟槽位。
# 与新过审的区别：日耗/双周不排除周末（消耗每天都有）。
FAST_FIRST_AT = "09:00"
FAST_LAST_AT = "11:00"


def log(msg):
    print("[%s] %s" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg), flush=True)


def load_state():
    try:
        with open(STATE, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def save_state(st):
    os.makedirs(LOG_DIR, exist_ok=True)
    tmp = STATE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(st, f, ensure_ascii=False, indent=1)
    os.replace(tmp, STATE)


def clean_env():
    """给子进程一份直连环境。

    会话里的 HTTP_PROXY 指向随会话消失的一次性本地代理，
    守护进程活得比会话久，不清掉的话脚本里的网络请求会全部
    `Connection refused`（与 insight_daily_daemon.py 同一处理）。
    """
    env = dict(os.environ)
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
              "http_proxy", "https_proxy", "all_proxy"):
        env.pop(k, None)
    env.pop("NO_PROXY", None)
    env.pop("no_proxy", None)
    # 注意：不要去掉 NODE_OPTIONS，也不要保留 CODEBUDDY_SANDBOX_BROKER_*。
    #
    # 2026-12-10 实测（探针跑了 165 秒 9 次调用，t=0/95/160s 全部 rc=0）：
    #   正确组合是「用 detach_launch.py 的默认行为清掉 broker 变量」
    #   + 「原样保留 NODE_OPTIONS」。
    #   之前踩过的两个坑：
    #     · 保留 broker 变量（--keep-broker）→ 带着已作废的 attempt 标识，
    #       几十秒后必然 -13「Brokered program policy check unavailable」
    #     · 手工再摘掉 attempt/tool_call 标识 → 连首次运行都 -13
    #   什么都不用额外做，这里的 env 已经是干净的。
    # 注意：不要去掉 CODEBUDDY_SANDBOX_BROKER_EXECUTION_ATTEMPT_ID / _TOOL_CALL_ID。
    # 实测（2026-12-10）去掉之后连首次运行都直接 -13，broker 必需这份授权。
    # 让 node / lark-cli 能找到
    node_bin = os.path.expanduser("~/.workbuddy/binaries/node/versions/22.23.4-6/bin")
    lark_bin = os.path.expanduser("~/.workbuddy/binaries/node/cli-connector-packages/bin")
    env["PATH"] = ":".join([node_bin, lark_bin, env.get("PATH", "/usr/bin:/bin")])
    return env


def last_daily_date():
    """看板 daily.json 里最后一个有数据的日期。"""
    try:
        with open(DAILY_JSON, encoding="utf-8") as f:
            d = json.load(f).get("dates") or {}
        ks = [k for k, v in d.items() if (v or {}).get("rows")]
        return max(ks) if ks else ""
    except Exception:
        return ""


def run_job():
    """跑一次增量同步。返回 (ok, tail_text)。"""
    t0 = time.time()
    try:
        env = clean_env()
        # 让脚本不要往 stdout 回显（父进程已把 stdout 收进变量再转日志，
        # 双份输出会让日志重复）。脚本靠这个变量判断是否回显。
        env["MOZHI_QUIET"] = "1"
        p = subprocess.run(["bash", JOB], cwd=ROOT, capture_output=True,
                           text=True, timeout=1800, env=env)
    except subprocess.TimeoutExpired:
        log("✗ 增量同步超时（30 分钟）")
        return False, "timeout"

    out = ((p.stdout or "") + (p.stderr or "")).strip()
    # 过滤沙箱运行时自身刷的噪声。
    # 「Brokered program policy check unavailable」在我们的配置下会作为
    # 无害提示混进 stderr（脚本实际 rc=0、数据正常推进），
    # 但它在日志里看起来像致命错误，容易误导排查。真正的失败由退出码判定。
    noise = ("Brokered program policy check unavailable",
             "execution attempt 不存在或已关闭")
    tail = [l for l in out.splitlines()
            if l.strip() and not any(n in l for n in noise)][-6:]
    for line in tail:
        log("    " + line)

    # 退出码 3 = 平台还没回传，属于正常的「等下一轮」，不是失败
    if p.returncode == 3:
        log("○ 本轮无可拉（平台尚未回传），等下一轮")
        return True, "wait"
    if p.returncode != 0:
        log("✗ 增量同步失败（退出码 %d，%.1fs）" % (p.returncode, time.time() - t0))
        return False, (tail[-1][:300] if tail else "")
    log("✓ 增量同步完成（%.1fs）" % (time.time() - t0))
    return True, ""


def last_biweekly_period():
    """看板 biweekly.json 里最后一个有数据的期（数据统计时间）。"""
    try:
        with open(BW_JSON, encoding="utf-8") as f:
            d = json.load(f).get("periods") or {}
        ks = [k for k, v in d.items() if (v or {}).get("rows")]
        return max(ks) if ks else ""
    except Exception:
        return ""


def run_biweekly_job():
    """跑一次双周新素材拉取。返回 (ok, tail_text)。

    与 run_job 的区别：这里拉的是「近双周新素材在目标日的消耗」，
    目标是 biweekly.json 里还没有的那一期。脚本自身幂等，
    已经入过库的期会立刻返回 0，所以每 30 分钟触发很安全。
    """
    t0 = time.time()
    try:
        env = clean_env()
        env["BIWEEKLY_QUIET"] = "1"
        p = subprocess.run(["bash", BW_JOB], cwd=ROOT, capture_output=True,
                           text=True, timeout=1800, env=env)
    except subprocess.TimeoutExpired:
        log("✗ 双周拉取超时（30 分钟）")
        return False, "timeout"

    out = ((p.stdout or "") + (p.stderr or "")).strip()
    noise = ("Brokered program policy check unavailable",
             "execution attempt 不存在或已关闭")
    tail = [l for l in out.splitlines()
            if l.strip() and not any(n in l for n in noise)][-6:]
    for line in tail:
        log("    " + line)

    # 退出码 3 = 平台未回传 / 该日无达标素材，属于正常等待
    if p.returncode == 3:
        log("○ 双周本轮无可拉（平台未回传或无达标素材），等下一轮")
        return True, "wait"
    if p.returncode != 0:
        log("✗ 双周拉取失败（退出码 %d，%.1fs）" % (p.returncode, time.time() - t0))
        return False, (tail[-1][:300] if tail else "")
    log("✓ 双周拉取完成（%.1fs）" % (time.time() - t0))
    return True, ""


def in_window(now, first_at=None):
    """当前是否在 first_at~23:30 的轮巡窗口内。"""
    first_at = first_at or FIRST_AT
    hh, mm = now.tm_hour, now.tm_min
    cur = hh * 60 + mm
    fh, fm = [int(x) for x in first_at.split(":")]
    lh, lm = [int(x) for x in LAST_AT.split(":")]
    return fh * 60 + fm <= cur <= lh * 60 + lm


def in_review_window(now):
    """新过审素材的触发窗口：工作日 09:00~11:00。

    与日耗/双周的关键区别 —— 这里周末直接排除。
    用户明确要求「周末不拉取，每周一到周五拉取」。
    """
    if now.tm_wday >= 5:            # 5=周六 6=周日
        return False
    cur = now.tm_hour * 60 + now.tm_min
    fh, fm = [int(x) for x in RV_FIRST_AT.split(":")]
    lh, lm = [int(x) for x in RV_LAST_AT.split(":")]
    return fh * 60 + fm <= cur <= lh * 60 + lm


def in_fast_window(now):
    """日耗/双周的高频重试窗口：每天 09:00~11:00（含周末）。

    窗口内只要当天还没成功拉到数据，就每个 CHECK_EVERY 轮次重试；
    窗口外（或已成功）退回原来的 30 分钟槽位节奏。
    """
    cur = now.tm_hour * 60 + now.tm_min
    fh, fm = [int(x) for x in FAST_FIRST_AT.split(":")]
    lh, lm = [int(x) for x in FAST_LAST_AT.split(":")]
    return fh * 60 + fm <= cur <= lh * 60 + lm


def run_review_job():
    """跑一次新过审素材拉取。返回 (ok, note)。

    脚本自身幂等：同一创建窗口的底表已存在就复用并返回 0，
    所以在 09:00~11:00 之间反复触发不会重复拉、不会重复写文件。
    """
    t0 = time.time()
    try:
        env = clean_env()
        env["REVIEW_QUIET"] = "1"
        p = subprocess.run(["bash", RV_JOB], cwd=ROOT, capture_output=True,
                           text=True, timeout=1800, env=env)
    except subprocess.TimeoutExpired:
        log("✗ 新过审拉取超时（30 分钟）")
        return False, "timeout"

    out = ((p.stdout or "") + (p.stderr or "")).strip()
    noise = ("Brokered program policy check unavailable",
             "execution attempt 不存在或已关闭")
    tail = [l for l in out.splitlines()
            if l.strip() and not any(n in l for n in noise)][-6:]
    for line in tail:
        log("    " + line)

    # 退出码 3 = 该窗口没有过审素材（真的没上传），不是失败
    if p.returncode == 3:
        log("○ 新过审本轮无素材（该窗口没有过审记录）")
        return True, "empty"
    if p.returncode != 0:
        log("✗ 新过审拉取失败（退出码 %d，%.1fs）" % (p.returncode, time.time() - t0))
        return False, (tail[-1][:300] if tail else "")
    log("✓ 新过审拉取完成（%.1fs）" % (time.time() - t0))
    return True, ""


def review_csv_count():
    """看今天窗口的底表落了几条，用作「今天是否已完成」的判据。

    不依赖退出码：脚本返回 0 也可能是「复用已有底表」，
    真正的完成状态要看文件在不在、有没有数据。
    """
    try:
        from datetime import date, timedelta
        today = date.today()
        frm = today - timedelta(days=3)
        name = "%d.%d-%d.%d新过审素材.csv" % (frm.month, frm.day, today.month, today.day)
        path = os.path.join(os.path.expanduser("~/汽水音乐数据/新过审素材表"), name)
        if not os.path.exists(path):
            return -1
        with open(path, encoding="utf-8") as f:
            n = sum(1 for line in f if line.strip()) - 1
        return max(0, n)
    except Exception:
        return -1


def slot_key(now):
    """当前所处的 30 分钟槽位标识，如 2026-12-10#10:00。同一槽位只跑一次。"""
    day = time.strftime("%Y-%m-%d", now)
    total = now.tm_hour * 60 + now.tm_min
    slot_start = (total // SLOT_MINUTES) * SLOT_MINUTES
    return "%s#%02d:%02d" % (day, slot_start // 60, slot_start % 60)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--at", default="09:00", help="每天首次触发时间 HH:MM")
    ap.add_argument("--once", action="store_true", help="立刻跑一次然后退出")
    args = ap.parse_args()

    global FIRST_AT
    FIRST_AT = args.at
    first_at = args.at

    if args.once:
        ok, _ = run_job()
        ok2, _ = run_biweekly_job()
        ok3, _ = run_review_job()
        return 0 if (ok and ok2 and ok3) else 1

    os.makedirs(LOG_DIR, exist_ok=True)
    log("墨攻日耗增量守护启动：每天 %s 起，每 %d 分钟一次，至 %s"
        % (first_at, SLOT_MINUTES, LAST_AT))
    log("高频重试窗口：%s~%s（日耗/双周拉不到就每分钟重试，拉到才停）"
        % (FAST_FIRST_AT, FAST_LAST_AT))
    log("目标脚本：%s" % os.path.relpath(JOB, ROOT))
    log("双周脚本：%s" % os.path.relpath(BW_JOB, ROOT))
    log("新过审脚本：%s（工作日 %s~%s 只跑一次，周末不跑）"
        % (os.path.relpath(RV_JOB, ROOT), RV_FIRST_AT, RV_LAST_AT))
    log("看板已同步至：%s" % (last_daily_date() or "（空）"))
    log("双周最新一期：%s" % (last_biweekly_period() or "（空）"))
    log("新过审今日底表：%s" % (("已拉 %d 条" % review_csv_count())
                              if review_csv_count() >= 0 else "（未拉）"))

    while True:
        try:
            now = time.localtime()
            if in_window(now, first_at):
                st = load_state()
                fast = in_fast_window(now)
                day = time.strftime("%Y-%m-%d", now)
                ts = time.strftime("%Y-%m-%d %H:%M:%S", now)

                # ── 日耗增量（TOP20 追踪）──
                # 9~11 点高频窗口：当天没真正拉到新数据就每分钟重试，
                # 不用 30 分钟槽位——平台卡顿拿不到上界时干等半小时太慢。
                # 判据用「数据是否推进」而非 ok：脚本 exit 0 也可能是
                # 「平台尚未追上」的 WAIT，那不算成功，要继续试。
                # 11 点后退回原 30 分钟槽位节奏。
                if fast:
                    need = (st.get("daily_fast_done") != day)
                else:
                    need = (st.get("last_slot") != slot_key(now))
                if need:
                    log("──────── %s %s ────────" %
                        ("日耗高频重试" if fast else "槽位", day if fast else slot_key(now)))
                    before = last_daily_date()
                    ok, note = run_job()
                    after = last_daily_date()
                    st = load_state()
                    advanced = bool(after and after != before)
                    if fast:
                        st["daily_fast_done"] = day if advanced else ""
                        st["daily_fast_try"] = ts
                        st["daily_fast_result"] = ("success" if advanced
                                                   else ("wait" if note == "wait" else "retry"))
                    else:
                        st["last_slot"] = slot_key(now)
                    st["last_try"] = ts
                    st["last_result"] = ("wait" if note == "wait" else ("success" if ok else "failed"))
                    st["last_error"] = ("" if ok else note)
                    st["daily_last_date"] = after
                    if advanced:
                        st["advanced"] = "%s -> %s" % (before or "空", after)
                        log("★ 看板推进：%s -> %s" % (before or "空", after))
                    elif fast:
                        log("○ 本轮未拉到新数据，下一分钟继续重试（窗口至 %s）" % FAST_LAST_AT)
                    save_state(st)

                # ── 双周新素材 2000+（与日耗共用节奏，独立幂等/独立状态键）──
                st = load_state()
                if fast:
                    bw_need = (st.get("bw_fast_done") != day)
                else:
                    bw_need = (st.get("bw_last_slot") != slot_key(now))
                if bw_need:
                    bw_before = last_biweekly_period()
                    ok2, note2 = run_biweekly_job()
                    bw_after = last_biweekly_period()
                    st = load_state()
                    bw_advanced = bool(bw_after and bw_after != bw_before)
                    if fast:
                        st["bw_fast_done"] = day if bw_advanced else ""
                        st["bw_fast_try"] = ts
                        st["bw_fast_result"] = ("success" if bw_advanced
                                                else ("wait" if note2 == "wait" else "retry"))
                    else:
                        st["bw_last_slot"] = slot_key(now)
                    st["bw_last_try"] = ts
                    st["bw_last_result"] = ("wait" if note2 == "wait" else ("success" if ok2 else "failed"))
                    st["bw_last_error"] = ("" if ok2 else note2)
                    st["bw_last_period"] = bw_after
                    if bw_advanced:
                        st["bw_advanced"] = "%s -> %s" % (bw_before or "空", bw_after)
                        log("★ 双周推进：%s -> %s" % (bw_before or "空", bw_after))
                    elif fast:
                        log("○ 双周本轮未拉到新数据，下一分钟继续重试（窗口至 %s）" % FAST_LAST_AT)
                    save_state(st)

                # ── 新过审素材（工作日 09:00 单次，不做 30 分钟轮巡）──
                # 独立状态键 rv_last_slot，键里带日期：
                # 一天只在「首次成功」那天记一次，第二天自然放行。
                # 09:00~11:00 之间失败会继续重试；一旦底表落盘就立刻置位。
                if in_review_window(now):
                    rv_st = load_state()
                    rv_key = time.strftime("%Y-%m-%d", now)
                    done_today = (rv_st.get("rv_last_slot") == rv_key
                                  and review_csv_count() >= 0)
                    if not done_today:
                        log("──────── 新过审 %s ────────" % rv_key)
                        ok3, note3 = run_review_job()
                        n = review_csv_count()
                        rv_st = load_state()
                        rv_st["rv_last_try"] = time.strftime("%Y-%m-%d %H:%M:%S", now)
                        rv_st["rv_last_result"] = ("empty" if note3 == "empty"
                                                   else ("success" if ok3 else "failed"))
                        rv_st["rv_last_error"] = ("" if ok3 else note3)
                        rv_st["rv_count"] = n
                        # 只有「拉成功且底表真的落地」才标记完成；
                        # 失败留着重试，避免一次失手就空一天。
                        if ok3 and n >= 0:
                            rv_st["rv_last_slot"] = rv_key
                            log("★ 新过审完成：%s 条" % n)
                        elif note3 == "empty":
                            # 空窗口（真的没素材过审）也算完成，否则会白重试两小时
                            rv_st["rv_last_slot"] = rv_key
                            log("○ 新过审空窗口，今日不再重试")
                        save_state(rv_st)
        except Exception as e:
            log("守护循环异常：%s" % str(e)[:200])

        time.sleep(CHECK_EVERY)


if __name__ == "__main__":
    sys.exit(main())
