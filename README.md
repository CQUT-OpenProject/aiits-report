# oneclick-aiits

重庆理工大学「知行·AI智轨平台」走读生每日报备脚本。

## 使用 GitHub Action 完成报备

1. 将项目 Fork 到自己的私有仓库

2. 打开仓库的 **Settings → Secrets and variables → Actions**，点击 **New repository secret**，分别添加以下两项：

| Name            | Secret           |
| --------------- | ---------------- |
| `CQUT_ACCOUNT`  | 学号             |
| `CQUT_PASSWORD` | 统一身份认证密码 |

3. 回到 **Actions → AIITS Report**，点击 **Run workflow** 展开表单。第一次把运行模式改成 `dry-run`，再点击表单底部的 **Run workflow** 以检查能否运行。

4. 若能成功运行，将运行模式改为 `report`，按实际情况选择「在寝」「在校不在寝」或「离校」。补充说明可以留空。

5. 确认位置后，点击 **Run workflow** 提交。

## 自动运行

在私有仓库配置好 Secrets 后，取消 [.github/workflows/report.yml](.github/workflows/report.yml) 中 `schedule` 的注释即可，默认报备时间为北京时间 `22:00`。

## 智能跳过

- 手动运行时勾选 **智能跳过**，或通过 API 在 `inputs` 中传入 `"smart": true`。默认关闭。
- 定时运行时，在 **Settings → Secrets and variables → Actions → Variables** 中将仓库变量 `REPORT_SMART` 设为 `true`。此变量只影响定时任务。
- 本地运行时添加 `--smart`，例如 `pnpm report:dry --smart`。

建议先选择实际位置并运行 `dry-run`。预检只展示判断结果，不提交报备。正式运行时，脚本根据预警引擎、校历和最近轨迹判断是否跳过，原因见运行摘要。`probe` 不进行智能判断。

---

Python+Playwright 实现（by [ShimaRin](https://github.com/DemoJustLuGuo)）位于 python 分支，功能效果与此 TS 实现等价。安装 Python 环境即可运行。
