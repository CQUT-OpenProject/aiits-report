<div align="center">

# aiits-report

**面向重庆理工大学「知行·AI智轨平台」的走读生每日自主报备脚本**

[![Python](https://img.shields.io/badge/Python-%3E%3D3.14-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![Playwright](https://img.shields.io/badge/Playwright-%3E%3D1.66.1-2EAD33?logo=playwright&logoColor=white)](https://playwright.dev/python/)

[快速开始](#快速开始) · [配置说明](#配置说明) · [命令行用法](#命令行用法) · [定时运行](#定时运行) · [工作原理](#工作原理) · [免责声明](#免责声明与使用须知)

</div>

> [!CAUTION]
> **学习研究项目 · 请于 24 小时内删除**
>
> 本仓库仅用于学习 Python、Playwright 浏览器自动化与 Web 接口交互流程，不面向任何商业用途或违规用途。请在克隆、下载或获取本项目后的 **24 小时内** 彻底删除本地所有源码与衍生文件。使用者须遵守学校规章制度及相关法律法规，因使用本项目产生的一切后果均由使用者自行承担。完整条款见 [免责声明与使用须知](#免责声明与使用须知)。

`aiits-report` 是一个在本地独立运行的命令行脚本，无需部署服务端。它使用 Playwright 启动无头 Chromium，通过重庆理工大学统一身份认证（CAS）完成登录并获取临时 JWT，随后在页面上下文中调用平台接口提交每日自主报备，并自动回查最新状态与轨迹记录。

## 核心特点

- **单命令完成报备**：通过一条终端命令提交位置状态与可选补充说明，省去手动打开 H5 页面登录与填报的重复步骤。
- **自动回查结果**：提交完成后等待 2 秒，再次请求个人信息接口与轨迹接口，确认 `location_status` 已更新。
- **本地留痕与退出码**：每次运行将完整过程输出到终端，同时追加写入脚本同目录的 `aiits_report.log`，并通过退出码区分成功、运行失败与参数错误，便于接入定时任务。
- **纯本地运行**：凭据仅保存在本地 `.env` 文件中，网络请求仅发往学校平台域名，不经过任何第三方服务器。

### 运行输出示例

执行 `uv run aiits_report.py 离校` 后，成功时的终端与日志输出如下：

```text
===== 2026-01-01 21:00:01 开始报备 =====
✓ 登录成功
✓ 报备前状态: 在校不在寝（location_status=2）
✓ POST /self-declare → HTTP 200
  返回: {"code":200,"message":"报备成功","data":{"new_location_status":1}}
✓ 报备成功: 报备成功 new_location_status=1（离校）
✓ 验证 /h5/me: location_status=1（离校）
✓ 轨迹最新一条: 2026-01-01 21:00:05 自主报备 — 
完成
===== 2026-01-01 21:00:08 结束 (exit=0) =====
```

## 快速开始

### 前置条件

- 已安装 Python **3.14 或更高版本**。
- 拥有可用的重庆理工大学统一身份认证学号与密码。
- 当前网络环境能够正常访问 `https://aiits.cqut.edu.cn/h5` 与 `https://uis.cqut.edu.cn`。

### 1. 获取项目并安装依赖

推荐使用 `uv` 管理虚拟环境与依赖：

```bash
git clone https://github.com/yin2hao/aiits-report.git
cd aiits-report
uv sync
uv run playwright install chromium
```

<details>
<summary>未使用 uv 时，改用 pip 与 venv 安装</summary>

```bash
git clone https://github.com/yin2hao/aiits-report.git
cd aiits-report
python -m venv .venv

# Linux / macOS
source .venv/bin/activate
# Windows (PowerShell)
.venv\Scripts\Activate.ps1

pip install -r requirements.txt
playwright install chromium
```

</details>

### 2. 配置登录凭据

在项目根目录复制模板文件为 `.env`：

```bash
cp .env.example .env
```

打开 `.env`，将占位符替换为你的真实学号与密码：

```env
cqut_account=20240000000
cqut_password=your_password
```

### 3. 执行首次报备

```bash
uv run aiits_report.py
```

使用 `pip` 与虚拟环境时，先激活 `.venv`，再执行 `python aiits_report.py`。

**成功标志**：终端依次打印 `✓ 登录成功`、`✓ 报备成功`、`✓ 验证 /h5/me`、`完成`，并以 `结束 (exit=0)` 退出。

### 常见失败处理

| 现象或提示 | 原因与处理方式 |
| --- | --- |
| `缺少凭据：请在脚本同目录 .env 里填写 cqut_account / cqut_password` | 脚本同目录下缺少 `.env` 文件，或变量名拼写错误。检查文件路径与变量名，不要仅在系统环境变量中设置。 |
| `位置必须是：离校 / 在校不在寝 / 在寝`（退出码 `2`） | 第一个位置参数不在允许范围内。检查拼写，仅传入 `离校`、`在校不在寝` 或 `在寝`。 |
| 报错提示 Chromium 可执行文件不存在 | 未下载 Playwright 浏览器内核。执行 `uv run playwright install chromium` 后重试。 |
| `登录失败：未拿到 token` | 核对 `.env` 中的学号密码、网络连通性（如校园网或 VPN），或确认学校统一身份认证页面是否触发验证码或前端改版。 |

## 配置说明

脚本启动时**仅读取脚本同目录下的 `.env` 文件**，不读取系统环境变量。解析器自动忽略空行与 `#` 开头的注释行，支持 `export ` 前缀，并自动去除值首尾的单引号或双引号。

| 变量名 | 必填 | 说明 | 示例 |
| --- | --- | --- | --- |
| `cqut_account` | 是 | 重庆理工大学统一身份认证学号 | `20240000000` |
| `cqut_password` | 是 | 重庆理工大学统一身份认证密码 | `your_password` |

> [!WARNING]
> **数据与凭据安全**
> - `.env` 以明文保存账号密码。请勿将该文件提交到 Git 仓库、发送给他人或存放在公共设备上。
> - 项目 `.gitignore` 已忽略 `.env` 与 `*.log`。使用结束后请按要求及时删除本地凭据、日志与项目目录。

## 命令行用法

```bash
uv run aiits_report.py [位置状态] [补充说明]
```

使用 `pip` 虚拟环境时，激活 `.venv` 后将 `uv run` 替换为 `python`。两个参数均可省略：

- **位置状态**（第 1 个参数）：可选值为 `离校`、`在校不在寝`、`在寝`，省略时默认 `离校`。
- **补充说明**（第 2 个参数）：可选文本，默认为空。仅当传入非空字符串时，请求体才会附带 `remark` 字段。文本包含空格时请使用引号包裹。

### 常用示例

```bash
# 默认报备「离校」，不附带补充说明
uv run aiits_report.py

# 报备「在校不在寝」并附带补充说明
uv run aiits_report.py 在校不在寝 图书馆自习

# 报备「在寝」
uv run aiits_report.py 在寝
```

### 状态码与退出码

接口返回的 `location_status` 与位置状态对应关系如下：

| `location_status` | 位置状态 |
| --- | --- |
| `1` | 离校 |
| `2` | 在校不在寝 |
| `3` | 在寝 |

脚本运行结束后返回以下退出码，并将每次执行记录追加到脚本同目录的 `aiits_report.log`：

| 退出码 | 含义 |
| --- | --- |
| `0` | 报备成功并通过状态回查 |
| `1` | 缺少凭据、登录未获取 token、获取学生信息失败或报备接口返回异常 |
| `2` | 传入的位置状态参数不合法 |

## 定时运行

仅在符合使用规范且完成本地验证的前提下，可通过系统计划任务定时触发脚本。运行前请将示例中的路径替换为实际目录与 `uv` 绝对路径。

### Linux / macOS（cron）

执行 `crontab -e`，添加定时条目（示例为每天 21:00 报备「离校」）：

```cron
0 21 * * * cd /path/to/aiits-report && /path/to/uv run aiits_report.py 离校
```

### Windows（任务计划程序）

**方式一：图形界面**

1. 打开「任务计划程序」，选择「创建基本任务」。
2. 触发器选择「每天」并设置执行时间。
3. 操作选择「启动程序」，按以下内容填写：
   - **程序或脚本**：`uv.exe` 的完整路径（在终端运行 `where uv` 查看）
   - **添加参数**：`run aiits_report.py 离校`
   - **起始于**：项目根目录，例如 `C:\path\to\aiits-report`

**方式二：命令行创建**

在 PowerShell 或 CMD 中执行（按需替换时间与路径）：

```cmd
schtasks /Create /SC DAILY /ST 21:00 /TN "aiits-report" /TR "cmd /c cd /d C:\path\to\aiits-report && C:\path\to\uv.exe run aiits_report.py 离校"
```

## 工作原理

```mermaid
flowchart LR
    A["读取同目录 .env"] --> B["启动无头 Chromium<br/>模拟移动端访问 /h5"]
    B --> C["CAS 统一身份认证登录<br/>拦截请求捕获 JWT"]
    C --> D["GET /api/h5/me<br/>获取学生 ID 与当前状态"]
    D --> E["POST /api/students/{id}/self-declare<br/>提交位置与补充说明"]
    E --> F["等待 2 秒后回查<br/>/h5/me 与 /trajectory"]
    F --> G["写入 aiits_report.log<br/>关闭浏览器并返回退出码"]
```

1. **启动浏览器并监听请求**：以无头模式启动 Playwright Chromium，禁用 `AutomationControlled` 特征，模拟 Android 移动端视口（390×844、触控、`zh-CN`），并监听所有请求以从 URL 的 `token` 参数或 `Authorization: Bearer` 请求头中提取 JWT。
2. **完成统一身份认证**：访问 `https://aiits.cqut.edu.cn/h5`，最多进行 4 轮状态检测。若页面跳转至 `uis.cqut.edu.cn`，脚本填入 `.env` 中的学号和密码，点击勾选协议框并点击「登录」按钮；离开登录域后确认页面出现「自主报备」文案或已捕获有效 token。
3. **调用报备接口**：通过 `page.evaluate` 在页面上下文发起同源 `fetch` 请求，先调用 `GET /api/h5/me` 读取学生 `id` 与当前 `location_status`，再调用 `POST /api/students/{id}/self-declare` 提交报备并校验响应 JSON 中 `code == 200`。
4. **回查与清理**：提交成功 2 秒后，再次调用 `GET /api/h5/me` 核对状态更新，拉取 `GET /api/students/{id}/trajectory` 输出最新一条轨迹，最后关闭浏览器实例。

## 免责声明与使用须知

1. **仅限学习研究**：本项目仅用于个人学习 Python 编程、Playwright 浏览器自动化控制以及 Web 接口调试技术。作者不保证脚本对学校平台后续更新保持持续可用。
2. **24 小时内删除**：任何个人或组织在下载、克隆、复制或运行本项目后，均须在 **24 小时内** 彻底删除本地所有源码、配置、日志及衍生文件，不得长期留存或二次分发。
3. **禁止违规与商业用途**：严禁将本项目用于任何商业用途、盈利活动、批量代报备、虚假填报位置信息或任何违反学校规章制度及国家法律法规的行为。
4. **后果自负**：使用本项目所产生的一切风险与后果——包括但不限于账号异常、密码泄露、漏报、误报、数据异常、学校纪律处分或法律责任——均由使用者本人自行承担，项目作者不承担任何直接或间接责任。
5. **权利保护**：本项目不涉及对学校服务器或接口的攻击与破坏。若本仓库内容涉及侵权、安全顾虑或不符合校方管理要求，请通过 GitHub Issue 或联系仓库作者，作者将在核实后第一时间删除相关内容或整个仓库。
