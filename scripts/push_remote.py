#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
把数据快照推送到免费静态托管，让分享链接实时显示最新数据。

支持两个平台（在 remote_config.json 里用 provider 切换）：
    edgeone  腾讯云 EdgeOne Pages —— 推荐，国内节点、默认域名免备案、免费不限流量
    github   GitHub Pages —— 免配置但国内访问速度波动较大

───────────────────────── EdgeOne（推荐）─────────────────────────
一次性准备：
    1. 注册/登录腾讯云（微信扫码即可）：https://cloud.tencent.com
    2. 完成实名认证（EdgeOne Pages 要求）
    3. 打开控制台开通 EdgeOne Pages（免费）：
       https://console.cloud.tencent.com/edgeone/pages
    4. 在 Pages 控制台的「API Token」页面生成一个 Token

配置：
    python3 scripts/push_remote.py --setup --provider edgeone \
        --project 项目名 --token <EdgeOne API Token>

首次部署成功后，脚本会打印默认域名（形如 https://<项目名>-xxx.edgeone.app），
并自动写入配置，页面即可从该地址读取最新数据。

───────────────────────── GitHub ─────────────────────────
需要：GitHub 账号 + public 仓库 + 开启 Pages + Personal access token（repo 权限）
    python3 scripts/push_remote.py --setup --provider github \
        --repo 用户名/仓库名 --token ghp_xxx

───────────────────────── 通用 ─────────────────────────
之后每次推送（数据更新后执行；同步脚本也会自动调用）：
    python3 scripts/push_remote.py

安全说明：令牌保存在 scripts/remote_config.json，权限 600，仅本机使用。
"""

import base64
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONFIG_PATH = os.path.join(ROOT, "scripts", "remote_config.json")
SNAP_PATH = os.path.join(ROOT, "dashboard", "data", "snap.js")

# 快照在仓库里的落点，必须和页面实际读取的路径一致。
#
# 2026-12-09 修的一个隐蔽错位：原先这里推的是仓库**根目录** snap.js，
# 而 snapshot.js 里 BASE = "data/"，页面读的是 data/snap.js。
# 两边长期各自存在同内容副本，所以一直没暴露；直到补签后只推了根目录那份，
# 线上 data/snap.js 仍是旧的无签名版本，重算按钮点下去报「没有可重算的日期」。
REMOTE_SNAP_PATH = "data/snap.js"
# 根目录 snap.js 已于 2026-12-10 删除，不再有对应常量。
# 删它的理由：它与 data/snap.js 是同一份内容的两个副本，必然有一处会陈旧；
# 而陈旧那份曾被浏览器端 auto-publish.js 当作合并基础，把正确的方向聚合冲成空，
# 连带项目概览涨跌归因整块消失。留一份就没有「哪份才对」这个问题。
# 顺带把方向聚合也单独推一份：即使 snap.js 出问题，页面兜底仍读得到。
REMOTE_DIR_AGG = "data/direction-agg.json"
API = "https://api.github.com"


def log(msg):
    # 被 `... | tail -6` 调用时下游提前关管道会抛 BrokenPipeError，
    # 捕获后把 stdout 指向 devnull，避免整轮同步被误判为失败。
    try:
        print(msg, flush=True)
    except BrokenPipeError:
        devnull = os.open(os.devnull, os.O_WRONLY)
        os.dup2(devnull, sys.stdout.fileno())


def load_config():
    if not os.path.exists(CONFIG_PATH):
        return {}
    try:
        with open(CONFIG_PATH, encoding="utf-8") as f:
            return json.load(f) or {}
    except Exception:
        return {}


def save_config(cfg):
    with open(CONFIG_PATH, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
    try:
        os.chmod(CONFIG_PATH, 0o600)
    except Exception:
        pass


def parse_args(argv):
    """极简参数解析：支持 --key value 与 --key=value。"""
    out = {}
    i = 0
    while i < len(argv):
        a = argv[i]
        if a.startswith("--"):
            key = a[2:]
            if "=" in key:
                key, val = key.split("=", 1)
                out[key] = val
            elif i + 1 < len(argv) and not argv[i + 1].startswith("--"):
                out[key] = argv[i + 1]
                i += 1
            else:
                out[key] = True
        i += 1
    return out


# ---------------------------------------------------------------- GitHub


def api(method, path, token, payload=None):
    """调 GitHub API，带 3 次重试。

    2026-12-10：国内到 api.github.com 读大文件（review.json 727 KB）时
    经常 IncompleteRead（读到 962 KB 断开，还差 41 KB）。
    这不是逻辑错误，就是线路抖动，重试一次基本就好。
    只对「网络类异常」重试；HTTPError（4xx/5xx）直接抛出，不掩盖真实问题。
    """
    url = API + path
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    last_err = None
    for attempt in range(3):
        req = urllib.request.Request(url, data=data, method=method)
        req.add_header("Authorization", "Bearer %s" % token)
        req.add_header("Accept", "application/vnd.github+json")
        req.add_header("X-GitHub-Api-Version", "2022-11-28")
        if data:
            req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                body = resp.read().decode("utf-8")
                return json.loads(body) if body.strip() else {}
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:300]
            raise RuntimeError("HTTP %s: %s" % (e.code, detail))
        except Exception as e:  # IncompleteRead / 超时 / 连接重置
            last_err = e
            if attempt < 2:
                time.sleep(1.5 * (attempt + 1))
                continue
    raise RuntimeError("网络异常（已重试 3 次）：%s" % str(last_err)[:200])


def github_base(repo, token):
    try:
        info = api("GET", "/repos/" + repo, token)
        owner = (info.get("owner") or {}).get("login") or repo.split("/")[0]
        branch = info.get("default_branch") or "main"
        return "https://%s.github.io/%s" % (owner, repo.split("/")[1]), branch
    except Exception:
        parts = repo.split("/")
        return "https://%s.github.io/%s" % (parts[0], parts[1]), "main"


def github_setup(token, repo_name=None):
    """自动完成 GitHub 侧初始化：取用户名 → 建仓库 → 开 Pages。

    这样用户只需要生成一个 Token，其余全部自动完成。
    """
    who = api("GET", "/user", token)
    owner = who.get("login")
    if not owner:
        raise RuntimeError("无法读取 GitHub 账号信息，请确认 Token 有效")
    log("账号：%s" % owner)

    repo_name = repo_name or "material-dashboard-data"
    repo = "%s/%s" % (owner, repo_name)

    # 1) 建仓库（已存在则复用）
    try:
        info = api("GET", "/repos/" + repo, token)
        log("仓库已存在：%s" % repo)
    except RuntimeError:
        info = api("POST", "/user/repos", token, {
            "name": repo_name,
            "description": "汽水创意数据看板 · 数据包",
            "private": False,
            "auto_init": True,
        })
        log("已创建公开仓库：%s" % repo)

    branch = info.get("default_branch") or "main"

    # 2) 开启 Pages（已开启会报 409，忽略即可）
    try:
        api("POST", "/repos/%s/pages" % repo, token, {"source": {"branch": branch, "path": "/"}})
        log("已开启 GitHub Pages（分支 %s / 根目录）" % branch)
    except RuntimeError as e:
        if "409" in str(e) or "already" in str(e).lower():
            log("GitHub Pages 已开启")
        else:
            log("开启 Pages 返回：%s（若站点打不开，请到仓库 Settings → Pages 手动启用）" % str(e)[:160])

    return repo, "https://%s.github.io/%s" % (owner, repo_name), branch


def push_github(cfg, content):
    repo, token = cfg["repo"], cfg["token"]
    base, branch = cfg.get("base"), cfg.get("branch")
    if not base:
        base, branch = github_base(repo, token)
        cfg["base"], cfg["branch"] = base, branch
        save_config(cfg)
        log("远端地址：%s" % base)

    encoded = base64.b64encode(content).decode("ascii")
    unchanged_all = True

    # 只写 data/snap.js —— 页面读的那份，也是唯一的一份。
    #
    # 2026-12-10 起废止根目录 snap.js 的双写。
    # 双写只解决了一时「页面看不到更新」，却埋了更大的坑：
    # 浏览器端 auto-publish.js 曾把根目录当合并基础，而它是脏的（directionAgg 为空），
    # 于是把 data/snap.js 里正确的 37 天方向聚合覆盖成 0 天，项目概览涨跌归因整块消失。
    # 同一份数据存两处，一定有一处会陈旧；留一处就没有「哪份才对」这个问题。
    # 远端根目录那份已删除（见 --remove-root-snap）。
    path = REMOTE_SNAP_PATH

    existing = None
    try:
        existing = api("GET", "/repos/%s/contents/%s?ref=%s" % (repo, path, branch), token)
    except RuntimeError:
        existing = None

    payload = {"message": "update snapshot %s" % time.strftime("%Y-%m-%d %H:%M:%S"),
               "content": encoded, "branch": branch}
    same = False
    if isinstance(existing, dict) and existing.get("sha"):
        if existing.get("content"):
            try:
                if base64.b64decode(existing["content"]).decode("utf-8") == content.decode("utf-8"):
                    same = True
            except Exception:
                pass
        payload["sha"] = existing["sha"]
    if same:
        log("  %-14s 内容未变化，跳过" % path)
    else:
        unchanged_all = False
        api("PUT", "/repos/%s/contents/%s" % (repo, path), token, payload)
        log("  %-14s 已更新" % path)

    push_support_files(token, repo, branch)
    return ("unchanged" if unchanged_all else "pushed"), base


def push_slim_snap(token, repo, branch):
    """把 data/snap-daily.js 同步到远端（主看板精简包）。

    2026-12-10 加。主看板不需要 review / biweekly（合计占整包 66%），
    构建时额外产出这个精简包，前端按页面自动选择。
    首屏下传从 1363 KB 降到 643 KB（省 53%），国内网络下差别很明显。

    失败不致命：前端 loadBundleAt 的 onerror 会自动回落到完整 snap.js。
    """
    slim_path = os.path.join(ROOT, "dashboard", "data", "snap-daily.js")
    if not os.path.exists(slim_path):
        return
    remote = "data/snap-daily.js"
    try:
        raw = open(slim_path, "rb").read()
        action, sha = remote_sha_for_push(repo, token, branch, remote, raw)
        if action == "skip":
            log("  %-14s 内容未变化，跳过" % "snap-daily.js")
            return
        if action == "unknown":
            log("  %-14s 本轮跳过（远端状态查询失败，下轮重试）" % "snap-daily.js")
            return
        payload = {"message": "update snap-daily %s" % time.strftime("%Y-%m-%d %H:%M:%S"),
                   "content": base64.b64encode(raw).decode(), "branch": branch}
        if sha:
            payload["sha"] = sha
        api("PUT", "/repos/%s/contents/%s" % (repo, remote), token, payload)
        log("  %-14s 已更新（%.1f KB）" % ("snap-daily.js", len(raw) / 1024.0))
    except Exception as e:
        log("  snap-daily.js 同步失败（前端会自动回落完整包）：%s" % str(e)[:120])


def put_files_via_git_data(repo, token, branch, files, message):
    """用 Git Data API 一次性写入多个文件，无需先 GET 现有内容。

    为什么需要（2026-12-11）：Contents API 更新已存在文件必须先 GET 拿 sha，
    而国内读 GitHub 上的大文件（review.json 710 KB）经常 IncompleteRead，
    拿不到 sha 就 PUT 会被 422 拒绝 —— review.json 兜底名单因此一直没更新。
    Git Data API 走「建 blob → 建 tree → 提交」三步，不读旧内容，绕开这个坑。

    files: [(远端路径, 本地字节)]。返回 commit sha。
    """
    ref = api("GET", "/repos/%s/git/ref/heads/%s" % (repo, branch), token)
    head_sha = ref["object"]["sha"]
    head = api("GET", "/repos/%s/git/commits/%s" % (repo, head_sha), token)
    base_tree = head["tree"]["sha"]

    tree_items = []
    for path, raw in files:
        blob = api("POST", "/repos/%s/git/blobs" % repo, token, {
            "content": base64.b64encode(raw).decode("ascii"),
            "encoding": "base64",
        })
        tree_items.append({"path": path, "mode": "100644", "type": "blob", "sha": blob["sha"]})

    tree = api("POST", "/repos/%s/git/trees" % repo, token, {
        "base_tree": base_tree, "tree": tree_items,
    })
    commit = api("POST", "/repos/%s/git/commits" % repo, token, {
        "message": message, "tree": tree["sha"], "parents": [head_sha],
    })
    api("PATCH", "/repos/%s/git/refs/heads/%s" % (repo, branch), token,
        {"sha": commit["sha"], "force": False})
    return commit["sha"]


def push_support_files(token, repo, branch):
    """把 snap.js 之外的兜底/辅助文件一次性推到远端。

    包含：meta.json（缓存键）、direction-agg.json（方向聚合兜底）、
    review.json（新过审名单兜底）、full-daily.json（非金币TOP10数据源）、
    snap-daily.js（主看板精简包）。

    2026-12-11 重构：原先逐个走 Contents API，每个都要先 GET 拿 sha；
    国内读大文件常断，拿不到 sha 就 PUT 被 422 拒绝，review.json 长期没更新。
    改成 Git Data API 一次提交，既不读旧内容，也避免多次 commit 触发 Pages 限流。
    """
    local_map = [
        ("data/meta.json", "meta.json"),
        ("data/direction-agg.json", "direction-agg.json"),
        ("data/review.json", "review.json"),
        ("data/full-daily.json", "full-daily.json"),
        ("data/snap-daily.js", "snap-daily.js"),
    ]
    files = []
    for remote, name in local_map:
        path = os.path.join(ROOT, "dashboard", remote)
        if os.path.exists(path):
            files.append((remote, open(path, "rb").read()))
    if not files:
        return
    try:
        put_files_via_git_data(repo, token, branch, files,
                               "同步辅助数据（meta/方向/过审/日耗/精简包）%s"
                               % time.strftime("%Y-%m-%d %H:%M:%S"))
        for remote, raw in files:
            log("  %-16s 已同步（%.1f KB）" % (os.path.basename(remote), len(raw) / 1024.0))
    except Exception as e:
        log("  辅助文件同步失败（不影响 snap.js 主通道）：%s" % str(e)[:160])


def remote_sha_for_push(repo, token, branch, remote, raw):
    """决定远端文件该怎么推，返回 (action, sha)。

    action:
      "skip"    内容已一致，不用推
      "create"  文件不存在（404），新建时不能带 sha
      "update"  文件存在且内容不同，必须带 sha 才能 PUT
      "unknown" 查询失败、状态不明 —— 绝对不能 PUT！
                文件很可能已存在，不带 sha 会被 GitHub 422 拒绝。

    2026-12-11 修：旧代码 GET 失败就把 sha 置空后照样 PUT，
    review.json 因此长期报 422 "sha wasn't supplied"，兜底名单一直是旧的。
    """
    try:
        ex = api("GET", "/repos/%s/contents/%s?ref=%s" % (repo, remote, branch), token)
    except RuntimeError as e:
        if "HTTP 404" in str(e):
            return "create", None
        return "unknown", None
    if not isinstance(ex, dict) or not ex.get("sha"):
        return "unknown", None
    sha = ex["sha"]
    if ex.get("encoding") == "base64" and ex.get("content"):
        try:
            if base64.b64decode(ex["content"]) == raw:
                return "skip", sha
        except Exception:
            pass
    return "update", sha


def push_review_json(token, repo, branch):
    """把 data/review.json 同步到远端（snap.js 的兜底）。

    为什么需要（2026-12-10 补）：
      snapshot.js 的 loadReview 是 `pickBundle("review") || pickLocal("review.json")`，
      正常情况都走 snap.js。但只要 snap.js 加载超时（1.28 MB，最多重试 3 次 × 15s），
      就会回落到 data/review.json —— 而这份文件**从来没被推送过**，
      线上一直是几个月前的旧版本。表现为：数据明明更新了，
      网络差或冷启动的用户打开看到的是很旧的名单，而且不会有任何报错。

      这不是理论风险：2026-12-10 实测线上 data/review.json 停在 780 条，
      而 snap.js 里已经是 928 条。兜底路径一旦被触发就会「倒退」。

    失败不致命：主通道是 snap.js，这份只是兜底。
    """
    path = os.path.join(ROOT, "dashboard", "data", "review.json")
    if not os.path.exists(path):
        return
    remote = "data/review.json"
    try:
        raw = open(path, "rb").read()
        action, sha = remote_sha_for_push(repo, token, branch, remote, raw)
        if action == "skip":
            log("  %-14s 内容未变化，跳过" % "review.json")
            return
        if action == "unknown":
            # 状态不明时绝不能 PUT（文件多半已存在，不带 sha 会被 422 拒绝）。
            # 跳过本轮，下次同步再试；主通道 snap.js 已更新，不影响用户。
            log("  %-14s 本轮跳过（远端状态查询失败，下轮重试）" % "review.json")
            return
        payload = {"message": "update review.json %s" % time.strftime("%Y-%m-%d %H:%M:%S"),
                   "content": base64.b64encode(raw).decode(), "branch": branch}
        if sha:
            payload["sha"] = sha
        api("PUT", "/repos/%s/contents/%s" % (repo, remote), token, payload)
        log("  review.json 已同步（snap.js 兜底）")
    except Exception as e:
        log("  review.json 同步失败（不影响 snap.js 主通道）：%s" % str(e)[:120])


def push_direction_agg(token, repo, branch):
    """把 data/direction-agg.json 同步到远端。

    页面 DirectionAgg 加载顺序是「远端 snap.js → 本地 data/direction-agg.json」。
    远端那份是兜底：万一 snap.js 里的 directionAgg 又被写成空，
    页面仍能从站点自带文件恢复，涨跌归因不至于整块消失。
    """
    path = os.path.join(ROOT, "dashboard", "data", "direction-agg.json")
    if not os.path.exists(path):
        return
    try:
        raw = open(path, "rb").read()
        action, sha = remote_sha_for_push(repo, token, branch, REMOTE_DIR_AGG, raw)
        if action == "skip":
            log("  %-14s 内容未变化，跳过" % "direction-agg")
            return
        if action == "unknown":
            log("  %-14s 本轮跳过（远端状态查询失败，下轮重试）" % "direction-agg")
            return
        payload = {"message": "update direction-agg %s" % time.strftime("%Y-%m-%d %H:%M:%S"),
                   "content": base64.b64encode(raw).decode(), "branch": branch}
        if sha:
            payload["sha"] = sha
        api("PUT", "/repos/%s/contents/%s" % (repo, REMOTE_DIR_AGG), token, payload)
        log("  %-14s 已更新" % "direction-agg")
    except Exception as e:
        log("  direction-agg 同步失败（不影响 snap.js 内嵌数据）：%s" % str(e)[:120])



def push_full_daily(token, repo, branch):
    """把 data/full-daily.json 同步到远端。

    非金币洞察 TOP10 的数据源（全量日耗 · 单曲/会员方向按 CID 聚合）。
    不塞进 snap.js 是为了不让 1.4MB 拖慢首屏；独立文件随快照版本加载。
    """
    path = os.path.join(ROOT, "dashboard", "data", "full-daily.json")
    remote = "data/full-daily.json"
    if not os.path.exists(path):
        return
    try:
        raw = open(path, "rb").read()
        action, sha = remote_sha_for_push(repo, token, branch, remote, raw)
        if action == "skip":
            log("  %-14s 内容未变化，跳过" % "full-daily")
            return
        if action == "unknown":
            log("  %-14s 本轮跳过（远端状态查询失败，下轮重试）" % "full-daily")
            return
        payload = {
            "message": "同步全量日耗单曲明细 %s" % time.strftime("%Y-%m-%d %H:%M:%S"),
            "content": base64.b64encode(raw).decode(), "branch": branch,
        }
        if sha:
            payload["sha"] = sha
        api("PUT", "/repos/%s/contents/%s" % (repo, remote), token, payload)
        log("  %-14s 已更新" % "full-daily")
    except Exception as e:
        log("  full-daily 同步失败（不影响 snap.js 主通道）：%s" % str(e)[:120])


def push_meta(token, repo, branch, base):
    """顺带把 meta.json 推到 data/ 下。

    为什么必须一起推（2026-12-09 补）：
    snapshot.js 先读 data/meta.json 拿 version，再用它拼 `snap.js?v=<version>`
    并做版本一致性校验。只推 snap.js 不推 meta.json 的话，两边版本号脱节：
    页面拿着旧 version 去请求，取回来发现版本对不上，会再发一次带随机参数的
    重取请求 —— 白白多一次 1.28 MB 传输，冷启动时还可能撞超时。

    失败不致命：meta 只是缓存键，内容缺失时页面仍能回落到读 data/*.json。
    """
    path = os.path.join(ROOT, "dashboard", "data", "meta.json")
    if not os.path.exists(path):
        return
    try:
        raw = open(path, "rb").read()
        action, sha = remote_sha_for_push(repo, token, branch, "data/meta.json", raw)
        if action == "skip":
            log("  %-14s 内容未变化，跳过" % "meta.json")
            return
        if action == "unknown":
            log("  %-14s 本轮跳过（远端状态查询失败，下轮重试）" % "meta.json")
            return
        payload = {"message": "update meta %s" % time.strftime("%Y-%m-%d %H:%M:%S"),
                   "content": base64.b64encode(raw).decode(), "branch": branch}
        if sha:
            payload["sha"] = sha
        api("PUT", "/repos/%s/contents/data/meta.json" % repo, token, payload)
        log("  meta.json 已同步")
    except Exception as e:
        log("  meta.json 同步失败（不影响数据可用性）：%s" % str(e)[:120])


# ---------------------------------------------------------------- EdgeOne


def find_edgeone():
    for name in ("edgeone", "edgeone.cmd"):
        path = shutil.which(name)
        if path:
            return path
    return None


def push_edgeone(cfg, content):
    cli = find_edgeone()
    if not cli:
        raise RuntimeError("未找到 edgeone 命令，请先执行：npm install -g edgeone@latest")

    project = cfg.get("project")
    token = cfg.get("token")
    if not project or not token:
        raise RuntimeError("缺少项目名或 API Token")

    # EdgeOne 部署的是整个目录，这里准备一个只含数据包的临时目录
    tmp = tempfile.mkdtemp(prefix="edgeone-")
    try:
        with open(os.path.join(tmp, "snap.js"), "wb") as f:
            f.write(content)
        # 放一个占位首页，避免根路径 404
        with open(os.path.join(tmp, "index.html"), "w", encoding="utf-8") as f:
            f.write("<!DOCTYPE html><meta charset=\"utf-8\"><title>dashboard data</title>"
                    "<p>数据包地址：<a href=\"./snap.js\">snap.js</a></p>\n")

        cmd = [cli, "pages", "deploy", tmp, "-n", project, "-t", token,
               "--site", cfg.get("site", "china"), "--json"]
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
        out = (proc.stdout or "") + (proc.stderr or "")

        # --json 会输出一行纯 JSON，取出其中的 url
        url = ""
        for line in reversed(out.strip().split("\n")):
            line = line.strip()
            if line.startswith("{") and '"url"' in line:
                try:
                    url = json.loads(line).get("url", "")
                    break
                except Exception:
                    continue
        if not url:
            raise RuntimeError("部署未返回地址：%s" % out[-400:])

        clean = url.split("?")[0].rstrip("/")
        if not cfg.get("base") or cfg.get("base") != clean:
            cfg["base"] = clean
            save_config(cfg)
        return "deployed", clean
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


# ---------------------------------------------------------------- 验证


def verify(base, expect_version=""):
    """检查远端是否已返回本次推送的版本。

    GitHub Pages 有 10 分钟 CDN 缓存（cache-control: max-age=600）且忽略 URL 查询参数，
    所以刚推送后可能仍返回旧内容。这里区分三种情况，避免误报：
      已是最新 / 仍在缓存（等待生效）/ 完全读不到
    """
    url = base.rstrip("/") + "/" + REMOTE_SNAP_PATH
    seen_old = False
    for i in range(8):
        try:
            req = urllib.request.Request(url, method="GET")
            req.add_header("Cache-Control", "no-cache")
            req.add_header("Pragma", "no-cache")
            with urllib.request.urlopen(req, timeout=20) as resp:
                body = resp.read().decode("utf-8", "replace")
            if "__SNAPSHOT__" in body:
                if not expect_version or ('"version":"%s"' % expect_version) in body:
                    return "fresh", len(body.encode("utf-8"))
                seen_old = True
        except Exception:
            pass
        time.sleep(5)
    if seen_old:
        return "cached", 0
    return "missing", 0


def main():
    args = parse_args(sys.argv[1:])
    cfg = load_config()

    if "setup" in args:
        provider = args.get("provider") or cfg.get("provider") or "github"
        token = args.get("token") or cfg.get("token", "")
        cfg = {"provider": provider, "token": token}

        if provider == "github":
            if not token:
                log("缺少 Token。请先生成 GitHub Token（勾选 repo 权限），然后执行：")
                log("  python3 scripts/push_remote.py --setup --provider github --token ghp_xxx")
                return 1
            try:
                # 建仓库 + 开 Pages 全自动完成，用户只需提供 Token
                repo, base, branch = github_setup(token, args.get("repo-name"))
            except Exception as e:
                log("GitHub 初始化失败：%s" % str(e)[:300])
                return 1
            cfg.update({"repo": repo, "base": base, "branch": branch})
            save_config(cfg)
            log("")
            log("配置完成")
            log("  仓库：%s" % repo)
            log("  远端：%s" % base)
            log("  GitHub Pages 首次生效约需 1~2 分钟")
        else:
            cfg["site"] = args.get("site") or cfg.get("site") or "china"
            cfg["project"] = args.get("project") or cfg.get("project", "")
            save_config(cfg)
            log("已保存配置（provider=edgeone）")

    provider = cfg.get("provider") or "github"
    token = cfg.get("token")
    if not token:
        log("缺少令牌。请先执行配置：")
        log("  python3 scripts/push_remote.py --setup --provider github --token ghp_xxx")
        return 1

    if not os.path.exists(SNAP_PATH):
        log("未找到 %s，请先执行：python3 scripts/build_static_snapshot.py" % os.path.relpath(SNAP_PATH, ROOT))
        return 1

    with open(SNAP_PATH, "rb") as f:
        content = f.read()

    log("平台：%s    数据包：%.1f KB" % (provider, len(content) / 1024.0))
    try:
        if provider == "github":
            if not cfg.get("repo"):
                log("缺少仓库名，请用 --setup --provider github --repo 用户名/仓库名 配置")
                return 1
            result, base = push_github(cfg, content)
        else:
            result, base = push_edgeone(cfg, content)
    except Exception as e:
        log("推送失败：%s" % str(e)[:400])
        return 1

    log("推送结果：%s    地址：%s" % (result, base))

    # ── 同步到已发布的实时看板站点（2026-12-10）──────────────────
    # GitHub Pages 有 10 分钟 CDN 缓存，而分享链接走的是 workbuddy.host
    # 国内节点。数据链路每次跑完这里，直接把最新的 data/ 推到那个站点，
    # 访客秒级看到新数据，不必等 CDN、也不必重新发布（链接不变）。
    # 这一步失败不影响 GitHub 主链路，只记警告。
    try:
        live = os.path.join(ROOT, "scripts", "push_live_site.py")
        if os.path.exists(live):
            import subprocess as _sp
            lr = _sp.run([sys.executable, live], cwd=ROOT,
                         capture_output=True, text=True, timeout=120)
            for line in (lr.stdout or "").strip().splitlines():
                log("  [线上] " + line.strip())
            if lr.returncode != 0:
                log("  [线上] ⚠ 实时站点同步未成功（不影响 GitHub 数据）：%s"
                    % (lr.stderr or "")[:120])
    except Exception as e:
        log("  [线上] ⚠ 实时站点同步异常：%s" % str(e)[:120])

    if result == "unchanged":
        log("远端内容未变化，提交已跳过")
        return 0

    # 取本次推送的版本号，用于判断远端是否已切到新内容
    expect = ""
    m = re.search(r'"version":"(\d+)"', content.decode("utf-8", "replace"))
    if m:
        expect = m.group(1)

    log("确认远端生效…")
    state, size = verify(base, expect)
    if state == "fresh":
        log("远端已生效：%s/%s（%.1f KB）" % (base, REMOTE_SNAP_PATH, size / 1024.0))
        log("注意：GitHub Pages 有约 10 分钟 CDN 缓存，其他人可能稍后才看到新数据（不影响正确性）")
        return 0
    if state == "cached":
        log("提交已成功，但 GitHub Pages 仍在返回缓存副本（max-age=600，约 10 分钟）")
        log("数据本身已更新，稍后自动生效，无需重试")
        return 0

    log("暂未读到远端文件，请稍后手动确认：%s/%s" % (base, REMOTE_SNAP_PATH))
    return 2


if __name__ == "__main__":
    sys.exit(main())
