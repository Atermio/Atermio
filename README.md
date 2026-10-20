# ⚡ AITerminal - 现代化 AI 智能运维终端

<p align="center">
  <b>融合底层原生 Shell 极速体验与自主 Agent 规划复盘的新一代运维终端</b>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Tauri-v2.0-blue?logo=tauri" alt="Tauri">
  <img src="https://img.shields.io/badge/React-18-61dafb?logo=react" alt="React">
  <img src="https://img.shields.io/badge/Rust-2024-orange?logo=rust" alt="Rust">
  <img src="https://img.shields.io/badge/TailwindCSS-v3-38bdf8?logo=tailwind-css" alt="Tailwind">
  <img src="https://img.shields.io/badge/License-MIT-green" alt="License">
</p>

---

## 🌟 核心亮点

* **对标阿里云 Workbench 体验**：深色海军蓝终端风格，彻底告别字符终端的简陋，将**执行审批卡片**、**5 列运维指标诊断表格**与**排查建议**优美地嵌入终端流中。
* **双模式无缝切换 (Ctrl+Shift+I)**：
  * **Shell 模式**：完全关闭 AI 拦截，所有命令 100% 直连底层 Shell，纯原生输出；
  * **Agent 模式**：激活意图推理，支持自然语言运维、智能参数补全与自动多步排障。
* **原生环境驱动 Tab 补全引擎 (Native Tab Completion)**：
  * **PowerShell 真实引擎直连**：Windows 本地会话调用底层真实 PowerShell `CommandCompletion::CompleteInput`，100% 动态精准解析系统级 Cmdlet、别名、函数与细粒度参数（如 `-Path`, `-Filter`, `-Recurse`），绝无任何人工编造的死规则；
  * **SSH 真实配置感知**：自动解析真实 `~/.ssh/known_hosts` 与 `~/.ssh/config`，支持 `ssh <Tab>`、`ssh root@<Tab>` 快速补全已知主机与 IP；
  * **Linux / Readline 原生体验**：按一次 Tab 无歧义或公共前缀自动补全，有歧义则不打扰；连按两次（双击 Tab）直接在终端输出区以原生整齐对齐网格列出所有可用补全；
  * **环境智能自动适配**：基于会话类型自动精准匹配补全交互规范（本地 PowerShell 轮换 vs 远程 Linux/网络设备双击列出），无需任何冗余手动切换开关。
* **原生命令零干扰直出**：常规命令（`dir`、`ls`、`ping`、`git` 等）不加任何方框包裹，直接以文本流呈现；绝不出现多余的 AI 规划提示或复盘干扰。
* **进程树强杀防卡死机制**：运行中遇到耗时过长或死循环命令，支持点击 **`[✕ 取消执行]`** 或按下 <kbd>Ctrl+C</kbd>，底层通过 `taskkill /F /T` 强行终止整棵子进程树，秒级恢复光标。
* **三态互斥安全审批架构**：
  * **一体化胶囊控制**：底部工具栏集成 `审批: [手动] [安全免审批] [全免审批]`，直观互斥，点击即切；
  * **安全免审批（开）**：只读与安全命令（Safe）自动执行；任何涉及文件删除、修改、进程终止或高危模式（如 `rm`, `Remove-Item`, `kill` 等）自动暂停并保留审批界面等待人工授权；
  * **全免审批（开）**：除极度危险（Critical）外全自动连续流转执行；
  * **历史任务时序隔离**：提出新问题后，早前未执行的历史推荐命令自动封存，绝不在后续开启免审批时发生跨轮次串扰自动执行。
* **企业级会话资产与分组管理器 (Session & Group Manager)**：
  * **会话多层分组树**：支持创建自定义分组（如 Linux 服务器、核心交换机、串口设备等），支持分组折叠、重命名与一键管理；
  * **认证账号与凭据持久化**：全面支持记住密码、SSH 私钥路径（id_rsa）、8-N-1 串口规范持久化存储，无需每次重复输入；
  * **会话双击秒级直连**：保存的会话支持双击/单击在新标签页中秒级建立连接，并支持在线编辑与属性调整。
* **多协议远程控制引擎 (SSH / Telnet / Serial)**：
  * **Serial 串口控制台**：底层调用 Rust `serialport` 原生驱动，自动扫描宿主机可用物理/虚拟 COM 端口，支持 9600/115200 等波特率直连网络设备与嵌入式单板；
  * **Telnet 网络会话**：内置 Rust TCP + Telnet IAC 协商状态机，支持传统交换机与工控设备自动化登录与命令下发；
  * **SSH 远程会话**：集成 OpenSSH 远程执行协议栈，支持免密与公私钥远程运维调度。
* **高保真语法与空格对齐引擎**：
  * 完美保留 PowerShell `dir` 和 Linux `ls` 列间所有原生空格与对齐格式，杜绝空格坍塌与文字粘连；
  * 依据文件属性智能配色（可执行文件翡翠绿、代码天青蓝、配置琥珀黄、压缩包珊瑚粉等）。
* **全卡片文本自由选取与专属右键菜单**：
  * 诊断结论、指标表格、建议要点与命令均支持鼠标拖拽划词复制；
  * 内置终端专属右键上下文菜单（复制、粘贴、清屏、AI排障所选文本）。
* **广泛的大模型兼容性**：支持接入 DeepSeek (V3/R1)、Qwen (通义千问)、OpenAI (GPT-4o)、Claude 等任何兼容 OpenAI 接口协议的模型。

---

## 📸 功能特性一览

| 模块 | 特性描述 |
| :--- | :--- |
| **原生 Tab 补全** | 系统底层引擎直连（PowerShell / SSH / Compgen），智能自动感知环境（Linux 风格双击 Tab 列阵与 PowerShell 轮换）。 |
| **执行审批卡片** | 展示 AI 规划命令、参数解析、风险等级（Safe / Warning / Critical）以及风险提示。支持【立即执行 ↵】、【修改】与【复制】。 |
| **命令输出流** | 纯原生文本流直出，保留原生每列对齐格式，配备【正在执行中...】状态与【取消执行】防卡死按钮。 |
| **诊断结论与建议** | 5 列数据指标表格（指标项、基准范围、当前实测值、状态评估、运维建议），目标达成指示 `(✓ 目标已达成)` 或 `(● 发现异常 / 排查中)`。 |
| **底部超薄状态栏** | 28px 高度，集成快捷键提示、清屏、三态互斥审批胶囊（手动/安全免审批/全免审批）、AI 复盘与就绪状态，杜绝任何换行拥挤。 |

---

## ⌨️ 常用快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| <kbd>Tab</kbd> | **智能命令/路径/SSH主机补全与候选项轮转** |
| <kbd>Enter</kbd> | 执行命令 / 确认当前待审批卡片 |
| <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>I</kbd> | 切换 **Shell 原生终端** / **Agent 智能终端** 模式 |
| <kbd>Ctrl</kbd> + <kbd>C</kbd> | **强行终止当前正在执行的命令** / 取消当前输入 |
| <kbd>Ctrl</kbd> + <kbd>L</kbd> | 清空终端屏幕历史 |
| <kbd>Ctrl</kbd> + <kbd>E</kbd> | 将卡片中的命令快速填入命令行进行手动编辑修改 |
| <kbd>↑</kbd> / <kbd>↓</kbd> | 翻阅历史执行命令 |
| **鼠标右键** | 唤起终端专属上下文菜单 |

---

## 🚀 快速上手与本地开发

### 1. 环境准备
- [Node.js](https://nodejs.org/) (>= 18.x) 与 [pnpm](https://pnpm.io/)
- [Rust](https://www.rust-lang.org/) (建议最新稳定版，支持 2024 edition)
- Windows: 安装 Visual Studio C++ 生成工具

### 2. 安装依赖
```bash
pnpm install
```

### 3. 启动开发模式
```bash
pnpm tauri dev
```

### 4. 生产版本打包
```bash
pnpm tauri build --no-bundle
```
构建生成的可执行文件将位于：`src-tauri/target/release/aiterminal.exe`。

---

## ⚙️ AI 模型配置指南

点击界面左下角的 **「设置」** 图标即可配置大模型参数：

1. **API Key**：填入您的大模型平台 API 密钥（如 DeepSeek、SiliconFlow、OpenAI 等）；
2. **Base URL**：
   - 官方 DeepSeek：`https://api.deepseek.com`
   - 硅基流动：`https://api.siliconflow.cn/v1`
   - OpenAI 官方：`https://api.openai.com/v1`
3. **Model Name**：如 `deepseek-chat`、`deepseek-reasoner`、`gpt-4o` 等；
4. 点击 **「测试连接」**，验证模型就绪后即可享受完整的自主 Agent 运维排障体验！

---

## 📑 架构与设计文档

完整的系统架构说明、多步 Agent 隔离机制设计及进程强杀细节，请参见根目录下的设计方案文档：
👉 [DESIGN.md](./DESIGN.md)

---

## 📄 开源许可证

本项目基于 [MIT License](./LICENSE) 开源发布。
