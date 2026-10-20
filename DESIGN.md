# AITerminal 核心架构与系统设计方案 (Architecture & Design Specification)

> **版本**：v1.0.0 (Milestone Release)  
> **更新时间**：2026-10-16  
> **文档定位**：AITerminal 核心设计蓝图、系统交互规范与技术实现规范。

---

## 一、项目愿景与定位

**AITerminal** 是一款对标 **阿里云 Cloud Shell / Workbench** 体验的高性能、智能化运维终端。它将传统的底层命令行控制台与新一代 **自主推理 Agent** 深度结合，旨在消除传统运维排障中高频的手动查错、参数翻找、命令误操作风险，提供兼具 **“原生终端极速响应”** 与 **“AI 自动推理规划诊断”** 的全流程运维伴侣。

### 核心设计原则
1. **运维第一，AI 赋能**：常规命令（如 `dir`、`ls`、`ping`、`git` 等）秒级直通底层，保持原生排版与纯净流式输出，绝不强制插手；自然语言意图或复杂排障任务主动激活 Agent 推理规划。
2. **Web 级富交互与卡片嵌入**：彻底告别枯燥的纯字符终端，将命令授权审批、5 列运维指标诊断表格、排查建议、自动倒计时等以美观、深色的 Web 卡片形式自然嵌入终端上下文中。
3. **极致安全与自主可控**：集成命令风险等级评估（Safe / Warning / Critical）、手动单步审批、无干预自主多步免审批切换，并提供进程级强杀取消机制（`taskkill /F /T` 与 <kbd>Ctrl+C</kbd>）。

---

## 二、系统技术栈与选型

```
+-----------------------------------------------------------------------+
|                             AITerminal UI                             |
|    React 18 + TypeScript + TailwindCSS + Lucide Icons + Vite 8.3       |
+-----------------------------------+-----------------------------------+
                                    | IPC (Tauri v2 Invoke)
+-----------------------------------v-----------------------------------+
|                        Tauri 2.0 Rust Core Layer                      |
|  - Process & Tree Manager (taskkill / PID Tracking / Non-blocking)    |
|  - System Command Executor (PowerShell UTF-8 / Bash)                  |
|  - AI Engine (OpenAI API Compatible: DeepSeek / Qwen / GPT / Claude)  |
|  - Native PTY Virtual Terminal Engine (portable-pty)                  |
+-----------------------------------------------------------------------+
                                    | OS API
+-----------------------------------v-----------------------------------+
|                    Host Operating System (Windows / Linux)            |
|       powershell.exe / cmd.exe / bash / System Performance APIs       |
+-----------------------------------------------------------------------+
```

| 层次 | 核心技术 | 选型考量与优势 |
| :--- | :--- | :--- |
| **桌面运行时** | **Tauri v2** | 相比 Electron 内存占用降低 80% 以上，二进制安装包体积小（~6.5MB），原生跨平台；与 Rust 零开销无缝通信。 |
| **系统后端** | **Rust (2024 Edition)** | 极致的执行性能、内存安全；利用 `tokio` 异步运行时保障网络 IO 与子进程调用不阻塞 UI 界面。 |
| **前端应用** | **React 18 + TypeScript** | 组件化拆分终端流块（StreamBlock）、审批块（ApprovalBlock）与诊断块（ReviewBlock）；强类型保障系统可靠性。 |
| **排版与样式** | **TailwindCSS** | 现代化深色海军蓝（Alibaba Cloud 风格）色彩规范；自定义等宽等高字体与滚动条样式。 |
| **AI 交互层** | **Reqwest (Rust)** | 原生异步 HTTP 客户端，支持任意兼容 OpenAI 标准协议的大模型（DeepSeek-V3/R1、Qwen-Max、Claude 3.5、GPT-4o 等）。 |

---

## 三、核心模块与关键机制设计

### 1. 终端流式混合渲染架构 (Terminal Stream Architecture)

AITerminal 抛弃了传统终端将整个屏幕虚拟为单一不可编辑字符网格的限制，创造性地引入了 **`StreamBlock` 响应式流模型**：

```typescript
export type StreamBlockType = 
  | 'user_prompt'       // 用户输入行 (amber 专属用户名提示符 ❯)
  | 'ai_approval'       // AI 规划的命令审批卡片
  | 'command_output'    // 纯原生终端命令输出流 (包含执行转圈与取消按钮)
  | 'ai_review';        // AI 复盘与诊断分析卡片 (5 列指标表格与建议)
```

- **纯原生命令输出**：对于标准命令输出，直接以等宽文本流直出（不加任何外边框与卡片背景），保留 100% 原生体验；
- **AI 行为卡片嵌入**：仅当模型生成规划或复盘时，在输出下方嵌入一体化深蓝/翡翠绿卡片；
- **全文本自由选取**：卡片容器采用 `select-text`，诊断总结、表格指标、分析详情、推荐命令均可随时用鼠标划词选取或按 <kbd>Ctrl+C</kbd> 复制。

---

### 2. 进程树管理与防卡死强行终止引擎 (Process Tree Cancellation)

#### 问题背景
在运维过程中，经常会遇到耗时漫长的命令（如全盘 `Get-ChildItem -Recurse`、持续 `ping -t` 或某些进入死循环的脚本），若不能秒级终止，将导致界面完全失去响应。

#### 机制设计
在 Rust 端引入了全局 `CommandManager` 状态单例：
1. **执行注册**：每次运行命令前生成全局唯一 `execution_id`，启动进程后通过 `child.id()` 将底层 PID 注册入运行哈希表；
2. **进程树强杀**：当用户点击界面上的 **`[✕ 取消执行]`** 按钮或按下 <kbd>Ctrl+C</kbd> 时，Tauri 触发 `cancel_system_command`：
   - Windows 环境下调用原生：`taskkill /F /T /PID <pid>`
   - 参数 `/T` 确保将 PowerShell 及其派生的所有子进程（curl, ping, python 等）整棵树连根强杀；
3. **优雅回落**：命令立刻中断，标准错误捕获并回写 `(命令已被用户手动终止)`，退出代码标为 `130`，瞬间释放前端光标。

---

### 3. 自主 Agent 多步闭环与「历史任务隔离」安全机制

#### 模式对比
- **Shell 模式**：通过顶部工具栏或快捷键 <kbd>Ctrl+Shift+I</kbd> 一键切换。完全关闭 AI 意图拦截，所有输入纯粹直连 Shell。
- **Agent 模式**：开启智能意图识别，支持自然语言提问与分步自动化排障。

#### 最新活动任务隔离（Anti-Historical Execution Guard）
为了解决用户在历史问题未执行推荐、又提出新问题时造成的跨上下文串扰 Bug，系统设计了严格的时序判定规则：

```typescript
// 仅当该 review 卡片是终端流中的最后一个 review，且在此之后没有用户提交的新提示词时，才允许自动流转！
const isLatestActiveReview = 
  idx === lastReviewIndex && lastReviewIndex > lastPromptIndex;
```

```
[任务 1: 定位文件] ---> [生成推荐: 删除文件] (用户未执行，留存屏幕)
       |
[用户输入新提问: 查看当前内存] (lastPromptIndex 推进)
       |
[用户开启免审批模式]
       |
       +---> 校验: 任务 1 的 lastReviewIndex < lastPromptIndex
             ===> 判定为【历史过期任务】，禁止自动执行！仅支持用户手动点击。
       +---> 校验: 任务 2 处于最新活动链，正常推进！
```

---

### 4. 高保真语法着色与原生空格对齐引擎 (Terminal Colorizer)

针对终端输出在 Web 渲染中常见的“空格坍塌”与“排版错位”问题：
1. **字符级等宽与空白保护**：输出容器与子元素严格采用 `font-mono whitespace-pre select-text`；
2. **正则捕获组分离**：针对 PowerShell `dir` / `ls` 的输出（`Mode`, `LastWriteTime`, `Length`, `Name`），严格将列间的所有原始空格与制表符（`spacePart`）原样保留为单独的 text segment，彻底杜绝了 `d-----2026-10-15` 或 `130525Cargo.lock` 等字符粘连问题；
3. **ANSI 转义序列还原**：内置 ANSI 16 色与加粗解析器，原生兼容 Cargo、Git、Vite、Docker 的彩色转义字符。

---

### 5. 原生环境驱动 Tab 补全引擎 (Native Environment-Driven Completion Engine)

针对日常高频运维操作（特别是 SSH 远程运维、PowerShell 自动化与网络设备排障），AITerminal 彻底摒弃了“硬编码静态规则字典”的伪补全方案，全面接入底层系统与环境的原生补全机制：

1. **PowerShell 真实引擎直连 (Windows)**：
   - 底层由 Rust 动态驱动 PowerShell 官方 `[System.Management.Automation.CommandCompletion]::CompleteInput` 核心接口；
   - 100% 真实动态解析当前主机上安装的所有 Cmdlet、别名、环境变量、函数以及细粒度参数（如 `-Path`, `-Filter`, `-Recurse`, `-pv` 等），杜绝人工维护字典的遗漏与滞后；
2. **SSH 真实配置感知 (Linux & 网络设备运维)**：
   - 动态解析当前用户的 `~/.ssh/known_hosts`（支持提取 IP、域名、去除端口 `[host]:port` 与多重逗号别名）与 `~/.ssh/config`（`Host <alias>` 提取）；
   - 支持 `ssh <Tab>` 触发所有已知目标主机、支持 `ssh root@<Tab>` 保留用户名前缀匹配；
3. **真实文件系统与路径补全**：
   - 基于工作目录（CWD）解析真实磁盘文件与目录，目录自动追加斜杠（`/` 或 `\`），支持多级路径连续补全；
4. **Linux / Readline 原生补全交互哲学**：
   - **按一次 Tab**：
     - 若**无歧义**（唯一匹配）：直接自动补全！
     - 若有多个不确定候选项且存在更长的**公共前缀**：自动补齐到最长公共前缀；
     - 若已经位于公共前缀（**存在歧义**）：**则不补全**，绝不弹出多余的浮层打扰用户输入；
   - **连按两次 Tab (Double Tab, 500ms 内)**：
     - 触发原生 Bash / Linux 终端行为，**在终端输出区以整齐的多列网格列出所有可用补全**，用户当前输入行与光标原样保留，随时继续按字符过滤或按 Tab 补全；
    - **环境智能自动感知**：系统依据会话类型（`session.type`）毫秒级自动适配原生补全交互规范：
      - **本地 Windows 会话**（`local`）：自动适配 PowerShell 官方补全机制与 Tab 轮替交互；
      - **远程 SSH / Telnet 会话**（`ssh` / `telnet`）：自动适配 Linux / 网络设备终端原生行为（单击补全公共前缀，双击 Tab 在输出区列出候选矩阵），无需任何人工手动切换。

---

### 6. 三态互斥安全审批架构 (Mutually Exclusive Approval Architecture)

为满足不同运维团队在效率与安全性之间的权衡，系统设计了严格互斥的三态审批机制，并在底部状态栏以一体化胶囊控件优雅呈现：

| 模式 | 状态标识 | 行为特征 | 适用场景 |
| :--- | :--- | :--- | :--- |
| **手动审批模式 (Manual)** | 审批: **[手动]** | 所有命令（包括只读查询）均弹出审批卡片，必须人工点击确认。 | 生产高敏环境、新手运维教学 |
| **安全免审批模式 (Safe Auto)** | 审批: **[安全免审批]** | **只读与安全命令（Safe）自动执行**；任何涉及文件删除、修改、进程终止或高危模式（如 `rm`, `Remove-Item`, `kill`, `shutdown`, 重定向覆写等）**一律暂停自动推进**并保留界面等待人工确认。 | 日常排障检查、系统指标巡检 |
| **全免审批模式 (Full Auto)** | 审批: **[全免审批]** | 除极度危险（Critical）命令外，所有步骤自动连续流转执行，无需人工干预。 | 自动化脚本编排、可信沙箱环境 |

- **一体化胶囊控件**：底部状态栏采用 `审批: [手动] [安全免审批] [全免审批]` 紧凑胶囊联动组件，直观互斥，点击即切，杜绝界面臃肿与歧义。
- **多步复盘防破坏拦截**：在多步任务诊断阶段（Review Block），`isCommandSafe()` 函数对下一步推荐命令进行动态正则检测，杜绝破坏性指令被自动触发。

---

### 7. 会话管理器与多协议远程控制引擎 (Session Management & Multi-Protocol Remote Engine)

AITerminal 对标 Xshell、SecureCRT、MobaXterm 构建了企业级会话资产管理器与底层通信架构：

```
+-----------------------------------------------------------------------------------+
|                            AITerminal 会话与凭据管理中心                           |
|  - 分组管理 (Session Groups): 默认分组 / Linux 服务器 / 核心交换机 / 串口调试设备   |
|  - 凭据管理 (Credentials): 用户名 / 密码记忆 / 公私钥文件 (id_rsa) / 8-N-1 串口规范  |
+-----------------------------------------+-----------------------------------------+
                                          | 分发执行
               +--------------------------+--------------------------+
               |                          |                          |
    [Local PowerShell / Bash]     [SSH / Telnet 远程协议栈]    [Serial 串口通信引擎]
    - Windows ConPTY / UTF-8     - OpenSSH / TCP IAC 协商    - serialport 跨平台驱动
    - 本地磁盘路径动态补全         - 远程 Linux 服务器集群      - 物理 COM / USB UART
```

1. **会话分组与持久化 (Session Tree & Groups)**：
   - 侧边栏双轨架构：上半区为**工作区活跃标签页 (Active Tabs)**，下半区为**持久化会话树 (Session Tree)**；
   - 分组支持自由新建、重命名、删除（级联迁移至默认分组）与折叠/展开；
   - 保存的会话支持单击/双击直连工作区、在线编辑账号密码参数、克隆副本与移除。
2. **多协议远程控制通信引擎 (Rust Remote Engine)**：
   - **Serial 串口直连引擎**：底层基于 Rust `serialport` 异步库，提供 `list_serial_ports` 动态扫描宿主机当前可用的物理/虚拟 COM 口，并按 8 数据位、1 停止位、无校验（8-N-1）与自定义波特率（9600、115200 等）向串口发送指令与拉取设备回显；
   - **Telnet 网络会话引擎**：基于 Rust `TcpStream` 实现网络流控制，内置 Telnet IAC（0xFF）基本协商状态机，自动响应终端模式并支持用户名/密码交互登录与命令下发；
   - **SSH 远程会话引擎**：集成 OpenSSH 客户端，支持指定端口、私钥路径（`-i`）、免密认证与批处理命令执行，实现远程主机无缝运维。

---

## 四、核心系统时序流程图 (Sequence Diagram)

```mermaid
sequenceDiagram
    autonumber
    actor User as 运维工程师
    participant UI as 前端视图 (React)
    participant Rust as Tauri 核心 (Rust)
    participant LLM as 大语言模型 (API)
    participant OS as 系统 Shell (PowerShell)

    User->>UI: 输入运维目标 (如: 查找 E:\model.pcap 并删除)
    UI->>Rust: check_ai_intent(input)
    Rust-->>UI: true (判定为自然语言/Agent运维意图)
    
    UI->>Rust: ask_ai(prompt, context)
    Rust->>LLM: 发送运维意图与上下文
    LLM-->>Rust: 返回建议命令与风险等级 (safe)
    Rust-->>UI: 返回 AiSuggestion
    
    alt 免审批模式开启 (Auto-Approve ON)
        UI->>UI: 触发 300ms 自动授权倒计时
    else 手动审批模式 (Auto-Approve OFF)
        UI->>User: 呈现执行审批卡片 (等待手动点击或按 Enter)
        User->>UI: 点击【立即执行 ↵】
    end

    UI->>Rust: execute_system_command(executionId, cmd)
    Rust->>OS: 启动 powershell.exe 执行命令
    Note over UI,OS: 期间支持点击【取消执行】或按 Ctrl+C 调用 taskkill 强杀
    OS-->>Rust: 返回执行结果 (stdout, stderr, exitCode)
    Rust-->>UI: 返回 CommandOutputResult

    UI->>UI: 终端流高保真原样直出输出结果 (保留所有列空格)
    UI->>UI: 提示【AI 正在深度复盘输出结果并生成运维诊断...】

    UI->>Rust: review_command_execution(goal, cmd, output)
    Rust->>LLM: 提交实际命令输出进行诊断
    LLM-->>Rust: 返回 5 列指标表格、排查建议与下一步推荐命令
    Rust-->>UI: 返回 ExecutionReview

    UI->>User: 嵌入【诊断结论与建议 (发现异常 / 排查中)】卡片
    
    alt 目标未达成且免审批开启
        UI->>UI: 显示倒计时指示器【免审批已开启: 2s 后自动执行下一步】
        UI->>Rust: 自动流转执行下一步命令 (循环至目标达成)
    else 目标达成或手动模式
        UI->>User: 显示【(✓ 目标已达成)】或等待用户点击下一步
    end
```

---

## 五、快捷键规范与操作指南

| 快捷键 | 功能描述 | 适用场景 |
| :--- | :--- | :--- |
| <kbd>Tab</kbd> | **智能命令/路径/SSH主机补全与候选项轮转** | 命令补全、路径探索、SSH快速直连 |
| <kbd>Enter</kbd> | 提交当前命令 / 确认当前待审批卡片 | 输入完成或审批命令时 |
| <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>I</kbd> | 在 **Shell 原生终端** 与 **Agent 智能终端** 之间秒级切换 | 需要执行纯命令免受任何 AI 拦截时 |
| <kbd>Ctrl</kbd> + <kbd>C</kbd> | **强行终止当前运行中的命令** / 取消输入行 | 避免耗时扫描或死循环脚本卡死 |
| <kbd>Ctrl</kbd> + <kbd>L</kbd> | 清空终端屏幕会话流 | 保持视口清爽 |
| <kbd>Ctrl</kbd> + <kbd>E</kbd> | 将审批卡片或推荐命令填入命令行进行人工修改 | 需要微调 AI 推荐的参数时 |
| <kbd>↑</kbd> / <kbd>↓</kbd> | 浏览上一条 / 下一条历史命令 | 命令回溯 |
| **鼠标右键** | 唤起终端专属上下文菜单（复制、粘贴、AI 诊断选区） | 任意文本选区操作 |

---

## 六、未来演进与路线图 (Roadmap)

- [ ] **Serial 串口 (Console) 直连与网络设备 CLI 智能引擎**：
  - 基于 Rust `serialport` 异步库实现跨平台串口通讯（Windows `COM1..N` 与 Linux `/dev/ttyUSB*` 自动枚举）；
  - 支持网络设备（Cisco IOS / 华为 VRP / H3C Comware）原生特性：<kbd>Tab</kbd> 自动补全、<kbd>?</kbd> 实时语法帮助（无需回车）、无歧义命令缩写执行；
  - AI 网络排障与配置生成：自然语言转网络配置（VLAN、Trunk、静态路由、ACL），并对 `reload`、`write erase` 等高危网络指令提供审批拦截。
- [ ] **SSH / 堡垒机安全协议直连 (Remote SSH Engine)**：
  - 内置 Rust 异步 SSH 客户端，支持远程 Linux 服务器集群一键直连、PTY 交互流透传、密钥对认证与 SFTP 文件快速管理；
- [ ] **Telnet 远程会话协议支持**：
  - 适配局域网环境、工控设备与老旧网络设备的带内管理；
- [ ] **多会话分屏支持 (Split Panes)**：
  - 支持横向、纵向多窗格会话对比与协同排障；
- [ ] **本地 RAG 运维知识库增强**：
  - 支持挂载企业内网 Runbook、网络拓扑与应急排障手册，让 Agent 依据企业规范输出精准指令；
- [ ] **端到端审计日志导出**：
  - 支持将完整排障轨迹（含 AI 推理步骤与系统真实输出）一键导出为 Markdown / PDF 报告。
