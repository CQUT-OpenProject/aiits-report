#!/usr/bin/env python3
"""知行·AI智轨平台 自主报备脚本（走读生每日上报）
用法: uv run aiits_report.py [离校|在校不在寝|在寝] [补充说明]
凭据: 本目录 .env（cqut_account / cqut_password）
日志: 追加写入本脚本所在目录的 aiits_report.log
流程: CAS 登录 → 抓 URL 里的 JWT → POST /students/{id}/self-declare → 用 /h5/me + 轨迹验证
依赖: playwright Chromium（uv run playwright install chromium）
"""
import json
import re
import sys
from datetime import datetime
from pathlib import Path

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
LOG_FILE = HERE / "aiits_report.log"

LOCATION_ENUM = {"1": "离校", "2": "在校不在寝", "3": "在寝"}
LOC = sys.argv[1] if len(sys.argv) > 1 else "离校"
REMARK = sys.argv[2] if len(sys.argv) > 2 else ""

UA = ("Mozilla/5.0 (Linux; Android 13; Pixel 6) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36")

API_JS = """async ([m, path, body, token]) => {
  const r = await fetch(path, {
    method: m, credentials: 'same-origin',
    headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { s: r.status, t: await r.text() };
}"""


def load_env():
    """读取脚本同目录下的 .env"""
    env_file = HERE / ".env"
    env = {}
    if not env_file.exists():
        return env
    for line in env_file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        k, v = line.split("=", 1)
        env[k.strip()] = v.strip().strip('"').strip("'")
    return env


_logf = open(LOG_FILE, "a", encoding="utf-8")


def log(msg, err=False):
    print(msg, file=sys.stderr if err else sys.stdout)
    _logf.write(msg + "\n")
    _logf.flush()


def api(p, token, method, path, body=None):
    return p.evaluate(API_JS, [method, path, body, token])


def main(env):
    acct = env.get("cqut_account")
    pwd = env.get("cqut_password")
    if not acct or not pwd:
        log("缺少凭据：请在脚本同目录 .env 里填写 cqut_account / cqut_password", err=True)
        return 1
    if LOC not in LOCATION_ENUM.values():
        log(f'位置必须是：离校 / 在校不在寝 / 在寝（收到 "{LOC}"）', err=True)
        return 2

    with sync_playwright() as pw:
        b = pw.chromium.launch(headless=True,
                               args=["--disable-blink-features=AutomationControlled"])
        try:
            ctx = b.new_context(user_agent=UA, ignore_https_errors=True,
                                viewport={"width": 390, "height": 844},
                                is_mobile=True, has_touch=True, locale="zh-CN")
            p = ctx.new_page()
            token = ""

            def on_req(req):
                nonlocal token
                m = re.search(r"[?&]token=(eyJ[\w.-]+)", req.url)
                if m:
                    token = m.group(1)
                a = req.headers.get("authorization")
                if a:
                    token = a.replace("Bearer ", "")

            p.on("request", on_req)

            # ---- 登录（含 CAS 重试）----
            p.goto("https://aiits.cqut.edu.cn/h5", wait_until="domcontentloaded", timeout=60000)
            ok = False
            for _ in range(4):
                if ok:
                    break
                p.wait_for_timeout(5000)
                if "uis.cqut.edu.cn" not in p.url:
                    try:
                        ok = "自主报备" in p.evaluate("() => document.body.innerText")
                    except Exception:
                        ok = False
                    if ok:
                        break
                    # SPA 已起但可能未渲染完
                    p.wait_for_timeout(5000)
                    if len(token) > 20:
                        ok = True
                    if ok:
                        break
                    continue
                p.wait_for_timeout(2000)
                if p.locator('input[placeholder*="学号"]').count():
                    p.locator('input[placeholder*="学号"]').fill(acct)
                    p.locator("input[type=password]").fill(pwd)
                    cb = p.locator(".el-checkbox").first.bounding_box()
                    if cb:
                        p.mouse.click(cb["x"] + cb["width"] / 2, cb["y"] + cb["height"] / 2)
                    p.wait_for_timeout(1200)
                    btn = p.get_by_text("登录", exact=True).first.bounding_box()
                    if btn:
                        p.mouse.click(btn["x"] + btn["width"] / 2, btn["y"] + btn["height"] / 2)
                p.wait_for_timeout(10000)
            if not token:
                log("登录失败：未拿到 token", err=True)
                return 1
            log("✓ 登录成功")

            # ---- 报备前状态 ----
            before = api(p, token, "GET", "/api/h5/me")
            try:
                sid = json.loads(before["t"])["data"]["student"]["id"]
            except Exception:
                sid = None
            if not sid:
                log(f"获取 student id 失败: {before['s']} {before['t'][:200]}", err=True)
                return 1
            st0 = json.loads(before["t"])["data"]["student"]
            log(f"✓ 报备前状态: {LOCATION_ENUM.get(str(st0['location_status']), st0['location_status'])}"
                f"（location_status={st0['location_status']}）")

            # ---- 提交报备 ----
            body = {"location": LOC, "remark": REMARK} if REMARK else {"location": LOC}
            res = api(p, token, "POST", f"/api/students/{sid}/self-declare", body)
            log(f"✓ POST /self-declare → HTTP {res['s']}")
            try:
                rd = json.loads(res["t"])
            except Exception:
                rd = None
            log("  返回: " + res["t"][:500])
            if not rd or rd.get("code") != 200:
                log("✗ 报备失败", err=True)
                return 1
            nls = (rd.get("data") or {}).get("new_location_status")
            log(f"✓ 报备成功: {rd.get('message', '')} new_location_status={nls}（{LOCATION_ENUM.get(str(nls), '')}）")

            # ---- 验证：me + 最新轨迹 ----
            p.wait_for_timeout(2000)
            after = api(p, token, "GET", "/api/h5/me")
            st1 = json.loads(after["t"])["data"]["student"]
            log(f"✓ 验证 /h5/me: location_status={st1['location_status']}"
                f"（{LOCATION_ENUM.get(str(st1['location_status']), '?')}）")
            traj = api(p, token, "GET", f"/api/students/{sid}/trajectory")
            try:
                t0 = json.loads(traj["t"])["data"]["trajectory"][0]
                log(f"✓ 轨迹最新一条: {t0['date']} {t0['time']} {t0['action']} — {t0.get('supplementary_info') or ''}")
            except Exception:
                log(f"（轨迹解析失败，原始: {traj['t'][:200]}）")

            log("完成")
            return 0
        finally:
            b.close()


if __name__ == "__main__":
    env = load_env()
    log(f"===== {datetime.now():%Y-%m-%d %H:%M:%S} 开始报备 =====")
    code = main(env)
    log(f"===== {datetime.now():%Y-%m-%d %H:%M:%S} 结束 (exit={code}) =====")
    sys.exit(code)
