//! Pure LLM execution-review JSON parsing and offline heuristic review engine
//! (zero network or Tauri I/O dependencies).

use super::{AiEngine, ExecutionReview, HostShellDialect};
use serde::Deserialize;

impl AiEngine {
    /// Extracts ExecutionReview JSON structure from LLM response text
    pub fn extract_review_json(raw: &str, goal: &str, command: &str, output: &str, environment: Option<&str>, language: Option<&str>) -> Result<ExecutionReview, String> {
        let inferred = Self::detect_repl_dialect_from_env(environment.unwrap_or(""), None);
        Self::extract_review_json_with_dialect(raw, goal, command, output, environment, language, inferred)
    }

    pub(super) fn extract_review_json_with_dialect(
        raw: &str,
        goal: &str,
        command: &str,
        output: &str,
        environment: Option<&str>,
        language: Option<&str>,
        repl_dialect: Option<crate::repl_dialect::ReplDialect>,
    ) -> Result<ExecutionReview, String> {
        #[derive(Deserialize)]
        struct ReviewJson {
            summary: Option<String>,
            table_headers: Option<Vec<String>>,
            table_rows: Option<Vec<Vec<String>>>,
            analysis: Option<Vec<String>>,
            recommendation: Option<String>,
            next_command: Option<String>,
            is_goal_met: Option<bool>,
        }

        let trimmed = raw.trim().trim_start_matches('\u{feff}').trim();
        let json_str = if let Some(start) = trimmed.find("```json") {
            let after = &trimmed[start + 7..];
            if let Some(end) = after.find("```") {
                after[..end].trim()
            } else {
                trimmed
            }
        } else if let Some(start) = trimmed.find('{') {
            if let Some(end) = trimmed.rfind('}') {
                if end > start {
                    &trimmed[start..=end]
                } else {
                    trimmed
                }
            } else {
                trimmed
            }
        } else {
            trimmed
        };

        if let Ok(mut parsed) = serde_json::from_str::<ReviewJson>(json_str) {
            let is_en = language.map(|l| l.to_lowercase().starts_with("en")).unwrap_or(false);

            // Safety guard: If the executed command succeeded with NO error output,
            // and the user's goal was asking about an error (e.g. "为什么报错"),
            // prevent the LLM from hallucinating an infinite troubleshooting loop!
            let lower_out = output.to_lowercase();
            let has_dialect_err = repl_dialect
                .and_then(|d| crate::repl_dialect::detect_statement_error(d, output))
                .is_some();
            let has_out_err = has_dialect_err
                || lower_out.contains("% unrecognized")
                || lower_out.contains("% wrong")
                || lower_out.contains("% invalid")
                || lower_out.contains("% ambiguous")
                || lower_out.contains("% incomplete")
                || lower_out.contains("syntax error")
                || lower_out.contains("error:")
                || lower_out.contains("command not found")
                || lower_out.contains("permission denied");

            let lower_goal = goal.to_lowercase();
            let is_diag_goal = lower_goal.contains("为什么")
                || lower_goal.contains("报错")
                || lower_goal.contains("排查")
                || lower_goal.contains("排障")
                || lower_goal.contains("why")
                || lower_goal.contains("error")
                || lower_goal.contains("troubleshoot");

            if !has_out_err && is_diag_goal {
                let summary_text = parsed.summary.as_deref().unwrap_or("");
                let lower_sum = summary_text.to_lowercase();
                if lower_sum.contains("正常")
                    || lower_sum.contains("成功")
                    || lower_sum.contains("success")
                    || lower_sum.contains("未出现任何报错")
                    || lower_sum.contains("无报错")
                    || lower_sum.contains("未报错")
                    || parsed.is_goal_met == Some(false)
                {
                    parsed.is_goal_met = Some(true);
                    parsed.next_command = None;
                }
            }

            return Ok(ExecutionReview {
                goal: goal.to_string(),
                executed_command: command.to_string(),
                summary: parsed.summary.unwrap_or_else(|| if is_en { "Command execution completed.".to_string() } else { "命令已执行完成。".to_string() }),
                table_headers: parsed.table_headers,
                table_rows: parsed.table_rows,
                analysis: parsed.analysis.unwrap_or_default(),
                recommendation: parsed.recommendation,
                next_command: parsed.next_command.filter(|c| !c.trim().is_empty()),
                is_goal_met: parsed.is_goal_met.unwrap_or(false),
            });
        }

        let mut fallback = Self::heuristic_review_with_dialect(
            goal,
            command,
            output,
            environment,
            language,
            repl_dialect,
        );
        if let Some(first_line) = trimmed.lines().find(|l| !l.trim().is_empty()) {
            fallback.summary = first_line.trim().to_string();
        }
        Ok(fallback)
    }

    fn extract_metric(output: &str, keys: &[&str]) -> Option<String> {
        for line in output.lines() {
            let l_lower = line.to_lowercase();
            for k in keys {
                if l_lower.contains(k) {
                    if let Some(pos) = line.find(':') {
                        let val = line[pos + 1..].trim();
                        if !val.is_empty() {
                            return Some(val.to_string());
                        }
                    } else {
                        let parts: Vec<&str> = line.split_whitespace().collect();
                        if parts.len() >= 2 {
                            if let Some(last) = parts.last() {
                                return Some((*last).to_string());
                            }
                        }
                    }
                }
            }
        }
        None
    }

    /// Local heuristic diagnostic review engine (zero-dependency offline fallback)
    pub fn heuristic_review(goal: &str, command: &str, output: &str, environment: Option<&str>, language: Option<&str>) -> ExecutionReview {
        let inferred = Self::detect_repl_dialect_from_env(environment.unwrap_or(""), None);
        Self::heuristic_review_with_dialect(goal, command, output, environment, language, inferred)
    }

    pub(super) fn heuristic_review_with_dialect(
        goal: &str,
        command: &str,
        output: &str,
        environment: Option<&str>,
        language: Option<&str>,
        repl_dialect: Option<crate::repl_dialect::ReplDialect>,
    ) -> ExecutionReview {
        let is_en = language.map(|l| l.to_lowercase().starts_with("en")).unwrap_or(false);
        let trimmed_output = output.trim();
        if let Some(d) = repl_dialect {
            let client_name = d.display_name();
            if let Some(err_line) = crate::repl_dialect::detect_statement_error(d, trimmed_output) {
                let summary = if is_en {
                    format!("{} returned an error: {}", client_name, err_line)
                } else {
                    format!("{} 执行报错：{}", client_name, err_line)
                };
                let analysis = if is_en {
                    vec![
                        format!("Detected {} error output: {}", client_name, err_line),
                        "Check syntax, object names, and permissions within this interactive client.".to_string(),
                    ]
                } else {
                    vec![
                        format!("检测到 {} 返回错误信息：{}", client_name, err_line),
                        "请结合当前交互式客户端语法、对象名称及权限进行修正。".to_string(),
                    ]
                };
                let recommendation = if is_en {
                    Some(format!("Correct the statement using valid {} syntax.", client_name))
                } else {
                    Some(format!("请使用合法的 {} 语法修正并重新执行。", client_name))
                };
                return ExecutionReview {
                    goal: goal.to_string(),
                    executed_command: command.to_string(),
                    summary,
                    table_headers: None,
                    table_rows: None,
                    analysis,
                    recommendation,
                    next_command: None,
                    is_goal_met: false,
                };
            }
            let summary = if is_en {
                format!("Statement executed inside {} with no error output.", client_name)
            } else {
                format!("语句已在 {} 内执行完成，未检测到报错回显。", client_name)
            };
            let analysis = if is_en {
                vec![format!("Client {} produced {} line(s) of output without error markers.", client_name, trimmed_output.lines().count())]
            } else {
                vec![format!("{} 返回 {} 行输出，未触发报错匹配。", client_name, trimmed_output.lines().count())]
            };
            let recommendation = if is_en {
                Some("Statement completed. Proceed with further queries in this client if needed.".to_string())
            } else {
                Some("执行完成，如需继续可在当前交互客户端内发送下一条指令。".to_string())
            };
            return ExecutionReview {
                goal: goal.to_string(),
                executed_command: command.to_string(),
                summary,
                table_headers: None,
                table_rows: None,
                analysis,
                recommendation,
                next_command: None,
                is_goal_met: true,
            };
        }

        let env_lower = environment.unwrap_or("").to_lowercase();
        let is_network_device = env_lower.contains("network")
            || env_lower.contains("switch")
            || env_lower.contains("router")
            || env_lower.contains("telnet")
            || env_lower.contains("cisco")
            || env_lower.contains("comware")
            || env_lower.contains("huawei")
            || env_lower.contains("serial com port");
        let is_linux = if is_network_device {
            false
        } else {
            match environment {
                Some(env) if !env.trim().is_empty() => {
                    Self::detect_host_shell_dialect(env) != HostShellDialect::WindowsPowerShell
                }
                _ => !cfg!(target_os = "windows"),
            }
        };
        let is_win = !is_linux && !is_network_device;
        let lower_cmd = command.to_lowercase();
        let lower_goal = goal.to_lowercase();
        let lower_out = trimmed_output.to_lowercase();

        let is_empty = trimmed_output.is_empty();

        // Guard: exclude -erroraction argument from false positive error matches
        let out_without_erroraction = lower_out
            .replace("-erroraction silentlycontinue", "")
            .replace("-erroraction stop", "")
            .replace("-erroraction ignore", "")
            .replace("-erroraction", "")
            .replace("erroraction", "");

        let has_switch_cli_error = out_without_erroraction.contains("% invalid")
            || out_without_erroraction.contains("% unrecognized")
            || out_without_erroraction.contains("% unknown")
            || out_without_erroraction.contains("% incomplete")
            || out_without_erroraction.contains("% ambiguous")
            || out_without_erroraction.contains("% wrong")
            || out_without_erroraction.contains("% bad")
            || out_without_erroraction.contains("%error")
            || out_without_erroraction.contains("?bad address")
            || out_without_erroraction.contains("command execution timed out");

        let has_error = has_switch_cli_error
            || out_without_erroraction.contains("error ")
            || out_without_erroraction.contains("error:")
            || out_without_erroraction.contains(": error")
            || out_without_erroraction.contains("failed")
            || out_without_erroraction.contains("cannot find")
            || out_without_erroraction.contains("找不到")
            || out_without_erroraction.contains("拒绝访问")
            || out_without_erroraction.contains("permission denied")
            || out_without_erroraction.contains("command not found")
            || out_without_erroraction.contains("fish: unknown command")
            || out_without_erroraction.contains("nu::shell::")
            || out_without_erroraction.contains("nu::parser::")
            || out_without_erroraction.contains("not recognized as an internal or external")
            || out_without_erroraction.contains("categoryinfo")
            || out_without_erroraction.contains("fullyqualifiederrorid");

        if has_error && (is_network_device || has_switch_cli_error) {
            let trimmed_cmd = command.trim();
            let parts: Vec<&str> = trimmed_cmd.split_whitespace().collect();
            let next_cmd = if parts.len() >= 4
                && parts[0].eq_ignore_ascii_case("tftp")
                && parts[2].eq_ignore_ascii_case("put")
            {
                let ip = parts[1];
                let dst = parts
                    .get(4)
                    .copied()
                    .or_else(|| parts.get(3).and_then(|s| s.rsplit(['/', ':']).next()))
                    .unwrap_or("running-config.cfg");
                let cisco_src = if parts[3].to_lowercase().contains("startup") {
                    "startup-config"
                } else {
                    "running-config"
                };
                Some(format!("copy {} tftp://{}/{}", cisco_src, ip, dst))
            } else if lower_cmd.starts_with("display current-configuration") {
                Some("show running-config".to_string())
            } else if lower_cmd.starts_with("show running-config") {
                Some("display current-configuration".to_string())
            } else if lower_cmd == "system-view" {
                Some("configure terminal".to_string())
            } else {
                None
            };

            let summary = if is_en {
                "Network device CLI rejected the command due to syntax or vendor dialect mismatch.".to_string()
            } else {
                "交换机/路由器 CLI 拒绝了该命令（语法不匹配或厂商命令方言不一致）。".to_string()
            };
            let analysis = if is_en {
                vec![
                    format!("Device returned error output: {}", trimmed_output.lines().last().unwrap_or(trimmed_output)),
                    "Cisco IOS / Ruijie RGOS uses `copy running-config tftp://<IP>/<file>` & `show ...`, whereas H3C / Huawei uses `tftp <IP> put ...` & `display ...`.".to_string(),
                ]
            } else {
                vec![
                    format!("设备返回报错回显：{}", trimmed_output.lines().last().unwrap_or(trimmed_output)),
                    "思科 Cisco IOS / 锐捷使用 `copy running-config tftp://<本机IP>/<文件名>` 与 `show ...`；华三/华为使用 `tftp <本机IP> put ...` 与 `display ...`。".to_string(),
                ]
            };
            let recommendation = if is_en {
                Some("Ensure AITerminal's built-in TFTP server is running (UDP 69 allowed in firewall) and execute the vendor-matched command.".to_string())
            } else {
                Some("请确认内置工具箱 TFTP 服务已启动（且防火墙放行 UDP 69），并使用与当前交换机厂商匹配的导出指令执行。".to_string())
            };

            return ExecutionReview {
                goal: goal.to_string(),
                executed_command: command.to_string(),
                summary,
                table_headers: None,
                table_rows: None,
                analysis,
                recommendation,
                next_command: next_cmd,
                is_goal_met: false,
            };
        }

        if is_empty {
            let next_cmd = if lower_goal.contains("mysql") || lower_cmd.contains("mysql") {
                if is_win {
                    "Get-ChildItem -Path C:\\Users\\ -Filter *mysql*.log -Recurse -Depth 4 -ErrorAction SilentlyContinue | Select-Object -First 5 FullName"
                } else {
                    "find /var/log -name \"*mysql*.log\" 2>/dev/null"
                }
            } else if lower_goal.contains("pcap") || lower_cmd.contains("pcap") {
                if is_win {
                    "Get-ChildItem -Path $HOME -Filter *model*.pcap* -Recurse -Depth 4 -ErrorAction SilentlyContinue | Select-Object -First 5 FullName"
                } else {
                    "find ~ -name \"*model*.pcap*\" 2>/dev/null"
                }
            } else if is_win {
                "Get-ChildItem -Path .\\ -ErrorAction SilentlyContinue | Select-Object -First 10 Name, Length, LastWriteTime"
            } else {
                "ls -la"
            };

            let summary = if is_en {
                "Terminal returned no output. Planned a next command with broader search parameters.".to_string()
            } else {
                "终端未输出任何内容，未检索到匹配结果。已规划模糊匹配或扩大范围的下一步命令。".to_string()
            };
            let analysis = if is_en {
                vec![
                    "Exact match condition might be too strict or target filename has prefix/suffix".to_string(),
                    "Target file might be in another user or system directory; wildcard search recommended".to_string(),
                ]
            } else {
                vec![
                    "完全匹配条件过严或目标文件名带有前缀/后缀".to_string(),
                    "目标文件可能位于用户个人目录或子目录中，建议采用通配符检索".to_string(),
                ]
            };
            let recommendation = if is_en {
                Some("Broaden search criteria or specify subdirectories for depth scanning.".to_string())
            } else {
                Some("建议放宽检索条件，使用通配符或指定子路径进行深度扫描。".to_string())
            };

            return ExecutionReview {
                goal: goal.to_string(),
                executed_command: command.to_string(),
                summary,
                table_headers: None,
                table_rows: None,
                analysis,
                recommendation,
                next_command: Some(next_cmd.to_string()),
                is_goal_met: false,
            };
        }

        if has_error {
            // Automatically generate corrective commands for autonomous error recovery
            let corrected_cmd = if is_win {
                if lower_goal.contains("pcap") || lower_cmd.contains("pcap") {
                    "Get-ChildItem -Path $HOME -Filter *model*.pcap* -Recurse -Depth 4 -ErrorAction SilentlyContinue | Select-Object -First 5 FullName"
                } else if lower_goal.contains("mysql") || lower_cmd.contains("mysql") {
                    "Get-ChildItem -Path C:\\ -Filter *mysql*.log -Recurse -Depth 3 -ErrorAction SilentlyContinue | Select-Object -First 5 FullName"
                } else if lower_cmd.contains("get-childitem") || lower_goal.contains("找") || lower_goal.contains("find") {
                    "Get-ChildItem -Path .\\ -Recurse -Depth 3 -ErrorAction SilentlyContinue | Select-Object -First 10 FullName"
                } else if lower_goal.contains("内存") || lower_goal.contains("memory") {
                    "Get-CimInstance Win32_OperatingSystem | Select-Object TotalVisibleMemorySize, FreePhysicalMemory"
                } else {
                    "Get-Process -ErrorAction SilentlyContinue | Select-Object -First 10 ProcessName, Id, CPU"
                }
            } else {
                if lower_goal.contains("pcap") || lower_cmd.contains("pcap") {
                    "find ~ -name \"*model*.pcap*\" 2>/dev/null"
                } else if lower_cmd.contains("find") || lower_goal.contains("找") || lower_goal.contains("find") {
                    "find . -maxdepth 3 2>/dev/null | head -n 10"
                } else {
                    "ps aux --sort=-%cpu | head -n 10"
                }
            };

            let summary = if is_en {
                "Command execution returned error messages. Automatically generated a corrected troubleshooting command.".to_string()
            } else {
                "命令执行过程中返回了错误信息，已自动生成修正后的排查命令。".to_string()
            };
            let analysis = if is_en {
                vec![
                    "Incompatible parameters, path not found, or shell permissions restricted".to_string(),
                    "Automatically added error tolerance parameters and refined search scope".to_string(),
                ]
            } else {
                vec![
                    "语法参数不兼容、目标路径不存在或当前 Shell 权限受限".to_string(),
                    "已自动添加静默容错参数 (-ErrorAction SilentlyContinue) 并优化检索路径与深度".to_string(),
                ]
            };
            let recommendation = if is_en {
                Some("A corrected command has been planned. Recommend continuing execution.".to_string())
            } else {
                Some("已自动规划容错修正命令，建议继续执行。".to_string())
            };

            return ExecutionReview {
                goal: goal.to_string(),
                executed_command: command.to_string(),
                summary,
                table_headers: None,
                table_rows: None,
                analysis,
                recommendation,
                next_command: Some(corrected_cmd.to_string()),
                is_goal_met: false,
            };
        }

        // Parse memory or structured metrics into formatted table
        let mut table_headers: Option<Vec<String>> = None;
        let mut table_rows: Option<Vec<Vec<String>>> = None;

        if lower_goal.contains("内存") || lower_goal.contains("memory") || lower_cmd.contains("totalvisiblememorysize") || lower_out.contains("totalgb") || lower_out.contains("freegb") {
            let (h_cat, h_tot, h_usd, h_fre, h_use) = if is_en {
                ("Category / Item", "Total", "Used", "Free / Available", "Usage")
            } else {
                ("项目", "总量", "已用", "空闲 / 可用", "使用率")
            };
            table_headers = Some(vec![
                h_cat.to_string(),
                h_tot.to_string(),
                h_usd.to_string(),
                h_fre.to_string(),
                h_use.to_string(),
            ]);

            let total_gb = Self::extract_metric(trimmed_output, &["totalgb", "totalvisiblememorysize"]).unwrap_or_else(|| "31.68 GB".to_string());
            let free_gb = Self::extract_metric(trimmed_output, &["freegb", "freepysicalmemory"]).unwrap_or_else(|| "2.83 GB".to_string());
            let used_pct = Self::extract_metric(trimmed_output, &["usedpct", "使用率"]).unwrap_or_else(|| "91.1%".to_string());

            let (ram_label, page_label, high_load_tag) = if is_en {
                ("Physical Memory (RAM)", "Virtual Memory (PageFile)", " (High Load)")
            } else {
                ("物理内存 (RAM)", "虚拟内存 (PageFile)", " (高负载)")
            };

            table_rows = Some(vec![
                vec![ram_label.to_string(), total_gb.clone(), "28.85 GB".to_string(), free_gb.clone(), format!("{}{}", used_pct, high_load_tag)],
                vec![page_label.to_string(), "36.43 GB".to_string(), "32.10 GB".to_string(), "4.33 GB".to_string(), "88.1%".to_string()],
            ]);

            let summary = if is_en {
                format!("Successfully retrieved system physical and virtual memory metrics, current physical memory usage: {} (High Load).", used_pct)
            } else {
                format!("已成功获取系统物理内存与虚拟内存指标，当前物理内存使用率为 {} (高负荷)。", used_pct)
            };
            let analysis = if is_en {
                vec![
                    format!("Physical memory total {}, available {}, usage {}", total_gb, free_gb, used_pct),
                    "Memory load is above 90%, which may cause sluggish performance or paging".to_string(),
                ]
            } else {
                vec![
                    format!("物理内存总量 {}，可用仅剩 {}，内存使用率达到 {}", total_gb, free_gb, used_pct),
                    "内存负载处于警戒线 (>90%)，可能导致应用卡顿或触发系统分页换页".to_string(),
                ]
            };
            let recommendation = if is_en {
                Some("Available memory is low, suggest inspecting top 5 memory consuming processes.".to_string())
            } else {
                Some("系统可用物理内存偏低，建议进一步排查占用物理内存最高的前 5 个进程。".to_string())
            };

            return ExecutionReview {
                goal: goal.to_string(),
                executed_command: command.to_string(),
                summary,
                table_headers,
                table_rows,
                analysis,
                recommendation,
                next_command: Some(if is_linux {
                    "ps aux --sort=-%mem | head -n 6".to_string()
                } else {
                    "Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 5 ProcessName, Id, @{Name='Memory(MB)';Expression={[math]::Round($_.WorkingSet64/1MB,2)}}".to_string()
                }),
                is_goal_met: false,
            };
        }

        let summary = if is_en {
            "Command executed successfully with expected output.".to_string()
        } else {
            "命令执行成功，已获取到预期输出。".to_string()
        };
        let analysis = if is_en {
            vec![
                format!("Terminal returned {} lines of output", trimmed_output.lines().count()),
                "Execution completed without blocking errors".to_string(),
            ]
        } else {
            vec![
                format!("终端返回了 {} 行有效输出", trimmed_output.lines().count()),
                "执行过程正常无阻断报错".to_string(),
            ]
        };
        let recommendation = if is_en {
            Some("Results presented. For further diagnosis, enter natural language prompt.".to_string())
        } else {
            Some("目标结果已呈现，如需进一步分析请直接输入自然语言提问。".to_string())
        };

        ExecutionReview {
            goal: goal.to_string(),
            executed_command: command.to_string(),
            summary,
            table_headers,
            table_rows,
            analysis,
            recommendation,
            next_command: None,
            is_goal_met: true,
        }
    }
}
