# aiits-report

针对重庆理工大学「知行·AI智轨平台」走读生每日自主报备脚本。用 Playwright 驱动 Chromium 完成统一身份认证登录，再直接调用后端接口提交报备并校验结果。

## 环境要求

- Python >= 3.14

### 推荐使用方式

使用 `uv` 安装依赖并下载 Chromium：

```bash
uv sync
uv run playwright install chromium
```

如果没有装 `uv`，也可以用 `pip`：

```bash
python -m venv .venv
# Linux / macOS: source .venv/bin/activate
# Windows: .venv\Scripts\activate
pip install -r requirements.txt
playwright install chromium
```

## 配置凭据

复制模板文件为 `.env`，填入账号和密码：

```bash
cp .env.example .env
```

`.env` 内容：

```env
cqut_account=你的学号
cqut_password=你的密码
```

脚本只读取同目录下的 `.env` 文件，解析时支持 `#` 注释、`export ` 前缀，以及单/双引号包裹的值。

## 使用方法

```bash
uv run aiits_report.py [离校|在校不在寝|在寝] [补充说明]
```

如果用的是 `pip` + 虚拟环境，激活后把 `uv run` 换成 `python` 即可：

```bash
python aiits_report.py [离校|在校不在寝|在寝] [补充说明]
```

两个参数都可以省略：

- 第一个参数是位置状态，可选值为 `离校`、`在校不在寝`、`在寝`，默认 `离校`。
- 第二个参数是补充说明，默认为空；只有传了非空内容才会放进请求体。

示例：

```bash
# 默认报备“离校”
uv run aiits_report.py

# 报备“在校不在寝”并附带说明
uv run aiits_report.py 在校不在寝 图书馆自习

# 报备“在寝”
uv run aiits_report.py 在寝
```

### 定时运行

如果你不想每次都手动执行一次，可以参考以下方案

**Linux / macOS（cron）**

注意用 `uv` 的绝对路径，并先切到脚本所在目录：

```cron
0 21 * * * cd /path/to/aiits-report-py && /path/to/uv run aiits_report.py 离校
```

**Windows（任务计划程序）**

打开「任务计划程序」→「创建基本任务」，触发器选每天固定时间，操作选「启动程序」，按下面填：

- 程序或脚本：`uv.exe` 的完整路径（不知道路径可以在终端跑 `where uv` 查看）
- 添加参数：`run aiits_report.py 离校`
- 起始于：项目所在目录，例如 `C:\path\to\aiits-report-py`

如果想用命令行直接建任务，也可以在 PowerShell / CMD 里执行（按需替换时间和路径）：

```cmd
schtasks /Create /SC DAILY /ST 21:00 /TN "aiits-report" /TR "cmd /c cd /d C:\path\to\aiits-report-py && C:\path\to\uv.exe run aiits_report.py 离校"
```

## 实现原理

整个流程分四步：

1. **启动无头 Chromium 并监听请求**
   使用 Playwright 自带的 Chromium（`headless=True`、禁用 `AutomationControlled` 特征），模拟 Android 移动端视口（390×844、触控、`zh-CN`）。同时挂上 `request` 事件监听，从请求 URL 的 `token` 参数或 `Authorization: Bearer ...` 请求头里截取 JWT。

2. **走 CAS 登录拿到 token**
   访问 `https://aiits.cqut.edu.cn/h5`，最多循环检测 4 次。如果跳到了 `uis.cqut.edu.cn`，就填写学号密码，用鼠标坐标点击勾选协议框和「登录」按钮；如果页面已经离开登录域，则检查页面文本是否出现「自主报备」，或者再等 5 秒确认是否已经抓到 token。

3. **在页面上下文中调接口提交报备**
   拿到 token 后，直接通过 `page.evaluate` 在浏览器里发 `fetch` 请求（带上同源凭证和 `Bearer token`）：
   - `GET /api/h5/me`：读取学生 `id` 和当前 `location_status`。
   - `POST /api/students/{id}/self-declare`：提交 `{"location": "..."}`（有备注时带上 `remark`），检查返回 JSON 的 `code == 200`。

4. **回查校验**
   提交成功 2 秒后，再次请求 `GET /api/h5/me` 确认 `location_status` 已更新，并拉取 `GET /api/students/{id}/trajectory` 打印最新一条轨迹记录，最后关闭浏览器。

### 状态码对应关系

| `location_status` | 含义 |
| --- | --- |
| `1` | 离校 |
| `2` | 在校不在寝 |
| `3` | 在寝 |

### 日志与退出码

脚本会把每次运行的起止时间、状态变化和接口返回同时输出到终端，并追加写入同目录的 `aiits_report.log`。

| 退出码 | 含义 |
| --- | --- |
| `0` | 报备成功 |
| `1` | 缺少凭据、登录未拿到 token、获取学生信息失败或报备接口返回异常 |
| `2` | 位置参数不合法 |

## 注意事项
- 本脚本不涉及任何对学校接口的破坏，纯协议性复现，仅为校友行方便之用。
