//! LLM HTTP transport, multi-endpoint URL resolution, exponential-backoff retry policy,
//! OpenAI/Anthropic request translation, SSE token streaming, model discovery, and
//! resilient JSON/markdown command extraction for `AiEngine`.

use serde::Deserialize;
use tauri::Emitter;

use super::AiEngine;

impl AiEngine {
    /// Returns true if the endpoint points to a local keyless inference server
    /// (Ollama, LM Studio, vLLM, LocalAI, etc.).
    pub fn is_local_keyless_endpoint(endpoint: &str) -> bool {
        let lower = endpoint.trim().to_lowercase();
        lower.contains("localhost")
            || lower.contains("127.0.0.1")
            || lower.contains("[::1]")
            || lower.contains(":11434")
            || lower.contains(":1234")
            || lower.contains(":8000")
    }

    /// Returns true if the URL targets Anthropic's official Messages API (`/v1/messages`).
    pub fn is_anthropic_endpoint(url: &str) -> bool {
        let lower = url.trim().trim_end_matches('/').to_lowercase();
        if lower.contains("/chat/completions") {
            return false;
        }
        lower.contains("api.anthropic.com") || lower.ends_with("/messages")
    }

    pub(super) fn url_has_api_subpath(trimmed_url: &str) -> bool {
        if let Some(scheme_pos) = trimmed_url.find("://") {
            let after_scheme = &trimmed_url[scheme_pos + 3..];
            if let Some(slash_pos) = after_scheme.find('/') {
                let path = after_scheme[slash_pos..].trim_matches('/');
                return !path.is_empty();
            }
        }
        false
    }

    pub(super) fn is_openai_reasoning_model(model_name: &str) -> bool {
        let ml = model_name.trim().to_lowercase();
        let base = ml.rsplit('/').next().unwrap_or(&ml);
        base.starts_with("o1")
            || base.starts_with("o3")
            || base.starts_with("o4")
            || base.starts_with("gpt-5")
    }

    /// Intelligent multi-candidate endpoint resolution:
    /// Resolves base URLs into prioritized candidate paths for robust connectivity
    /// across OpenAI, Anthropic, Zhipu GLM (/v4), Volcano Ark (/v3), Qianfan (/v2),
    /// Gemini (/v1beta/openai), DashScope (/compatible-mode/v1), and custom gateways.
    pub fn get_candidate_chat_urls(base_url: Option<String>) -> Vec<String> {
        let default_base = "https://api.openai.com/v1".to_string();
        let raw = base_url.unwrap_or(default_base);
        let trimmed = raw.trim().trim_end_matches('/');

        if trimmed.is_empty() {
            return vec!["https://api.openai.com/v1/chat/completions".to_string()];
        }

        let mut candidates = Vec::new();

        if Self::is_anthropic_endpoint(trimmed) {
            if trimmed.ends_with("/messages") {
                candidates.push(trimmed.to_string());
            } else if trimmed.ends_with("/v1") || Self::url_has_api_subpath(trimmed) {
                candidates.push(format!("{}/messages", trimmed));
            } else {
                candidates.push(format!("{}/v1/messages", trimmed));
                candidates.push(format!("{}/messages", trimmed));
            }
            candidates.dedup();
            return candidates;
        }

        if trimmed.ends_with("/chat/completions") {
            candidates.push(trimmed.to_string());
            if trimmed.contains("/v1/chat/completions") {
                candidates.push(trimmed.replace("/v1/chat/completions", "/chat/completions"));
            } else {
                candidates.push(trimmed.replace("/chat/completions", "/v1/chat/completions"));
            }
        } else if trimmed.ends_with("/v1") {
            candidates.push(format!("{}/chat/completions", trimmed));
            let without_v1 = trimmed.trim_end_matches("/v1");
            candidates.push(format!("{}/chat/completions", without_v1));
        } else if Self::url_has_api_subpath(trimmed) {
            // URL already contains a versioned or gateway subpath (e.g., Zhipu /api/paas/v4,
            // Volcano Ark /api/v3, Qianfan /v2, Gemini /v1beta/openai, DashScope /compatible-mode):
            // try direct /chat/completions FIRST so we never hit a bogus /v4/v1/chat/completions!
            candidates.push(format!("{}/chat/completions", trimmed));
            candidates.push(format!("{}/v1/chat/completions", trimmed));
        } else {
            // Bare root domain (e.g. https://api.openai.com or https://api.deepseek.com)
            // Candidate 1: /v1/chat/completions (Standard OpenAI / OneAPI / DeepSeek)
            candidates.push(format!("{}/v1/chat/completions", trimmed));
            // Candidate 2: /chat/completions (Direct gateway mount without /v1)
            candidates.push(format!("{}/chat/completions", trimmed));
        }

        candidates.dedup();
        candidates
    }

    pub(crate) fn is_retryable_http_status(status: reqwest::StatusCode) -> bool {
        matches!(status.as_u16(), 408 | 429 | 500 | 502 | 503 | 504)
    }

    pub(crate) fn compute_retry_delay_ms(retry_after_header: Option<&str>, attempt: usize) -> u64 {
        if let Some(secs) = retry_after_header.and_then(|s| s.trim().parse::<u64>().ok()) {
            return secs.saturating_mul(1000).clamp(200, 4000);
        }
        match attempt {
            0 => 600,
            1 => 1400,
            _ => 2500,
        }
    }

    /// Sends a JSON POST request with bounded exponential-backoff retry on transient upstream
    /// failures (HTTP 408/429/500/502/503/504 or transient network connect/timeout resets).
    /// Retries strictly BEFORE any response stream is consumed so SSE deltas are never duplicated.
    pub(super) async fn send_post_json_with_retry(
        client: &reqwest::Client,
        url: &str,
        headers: &[(&str, String)],
        payload: &serde_json::Value,
        max_retries: usize,
    ) -> Result<reqwest::Response, String> {
        let mut attempt = 0usize;
        loop {
            let mut req = client.post(url);
            for (k, v) in headers {
                req = req.header(*k, v);
            }
            match req.json(payload).send().await {
                Ok(resp) => {
                    let status = resp.status();
                    if Self::is_retryable_http_status(status) && attempt < max_retries {
                        let retry_after = resp
                            .headers()
                            .get(reqwest::header::RETRY_AFTER)
                            .and_then(|v| v.to_str().ok())
                            .map(|s| s.to_string());
                        let delay_ms = Self::compute_retry_delay_ms(retry_after.as_deref(), attempt);
                        eprintln!(
                            "[AI] Transient HTTP {} from {}, retrying attempt {}/{} in {}ms",
                            status.as_u16(),
                            url,
                            attempt + 1,
                            max_retries,
                            delay_ms
                        );
                        drop(resp);
                        tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                        attempt += 1;
                        continue;
                    }
                    return Ok(resp);
                }
                Err(e) => {
                    let transient = e.is_timeout() || e.is_connect() || e.is_request();
                    if transient && attempt < max_retries {
                        let delay_ms = Self::compute_retry_delay_ms(None, attempt);
                        eprintln!(
                            "[AI] Transient network error to {} ({}), retrying attempt {}/{} in {}ms",
                            url,
                            e,
                            attempt + 1,
                            max_retries,
                            delay_ms
                        );
                        tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                        attempt += 1;
                        continue;
                    }
                    return Err(format!("Request to {} failed: {}", url, e));
                }
            }
        }
    }

    /// Translates an OpenAI-formatted chat request into Anthropic Messages API JSON when needed,
    /// sends it with `x-api-key` + `anthropic-version`, and normalizes the response back
    /// into OpenAI `{ choices: [{ message: { role, content, tool_calls } }] }` format.
    pub(super) async fn send_compat_chat_request(
        client: &reqwest::Client,
        url: &str,
        api_key: &str,
        body_map: serde_json::Map<String, serde_json::Value>,
    ) -> Result<(reqwest::StatusCode, String), String> {
        if !Self::is_anthropic_endpoint(url) {
            let payload = serde_json::Value::Object(body_map);
            let headers = [
                ("Authorization", format!("Bearer {}", api_key.trim())),
                ("Content-Type", "application/json".to_string()),
            ];
            let resp = Self::send_post_json_with_retry(client, url, &headers, &payload, 2).await?;
            let status = resp.status();
            let text = resp
                .text()
                .await
                .map_err(|e| format!("Failed to read response from {}: {}", url, e))?;
            return Ok((status, text));
        }

        // Build Anthropic Messages API payload from OpenAI-style body_map
        let model = body_map
            .get("model")
            .and_then(|v| v.as_str())
            .unwrap_or("claude-sonnet-4-5")
            .to_string();
        let max_tokens = body_map
            .get("max_tokens")
            .or_else(|| body_map.get("max_completion_tokens"))
            .and_then(|v| v.as_u64())
            .unwrap_or(4096)
            .max(16);

        let mut system_parts: Vec<String> = Vec::new();
        let mut anth_messages: Vec<serde_json::Value> = Vec::new();

        let push_anth_msg = |list: &mut Vec<serde_json::Value>, role: &str, mut blocks: Vec<serde_json::Value>| {
            if blocks.is_empty() {
                return;
            }
            if let Some(last) = list.last_mut() {
                if last.get("role").and_then(|r| r.as_str()) == Some(role) {
                    if let Some(arr) = last.get_mut("content").and_then(|c| c.as_array_mut()) {
                        arr.append(&mut blocks);
                        return;
                    }
                }
            }
            list.push(serde_json::json!({
                "role": role,
                "content": blocks,
            }));
        };

        if let Some(msgs) = body_map.get("messages").and_then(|v| v.as_array()) {
            for m in msgs {
                let role = m.get("role").and_then(|r| r.as_str()).unwrap_or("user");
                if role == "system" {
                    if let Some(s) = m.get("content").and_then(|c| c.as_str()) {
                        if !s.trim().is_empty() {
                            system_parts.push(s.to_string());
                        }
                    }
                    continue;
                }
                if role == "tool" {
                    let tool_use_id = m
                        .get("tool_call_id")
                        .and_then(|id| id.as_str())
                        .unwrap_or("tool_call");
                    let content_str = m
                        .get("content")
                        .and_then(|c| c.as_str())
                        .unwrap_or("")
                        .to_string();
                    push_anth_msg(
                        &mut anth_messages,
                        "user",
                        vec![serde_json::json!({
                            "type": "tool_result",
                            "tool_use_id": tool_use_id,
                            "content": content_str,
                        })],
                    );
                    continue;
                }

                let mut blocks: Vec<serde_json::Value> = Vec::new();
                if let Some(content_val) = m.get("content") {
                    if let Some(s) = content_val.as_str() {
                        if !s.is_empty() {
                            blocks.push(serde_json::json!({ "type": "text", "text": s }));
                        }
                    } else if let Some(parts) = content_val.as_array() {
                        for p in parts {
                            match p.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                                "text" => {
                                    if let Some(txt) = p.get("text").and_then(|t| t.as_str()) {
                                        blocks.push(serde_json::json!({ "type": "text", "text": txt }));
                                    }
                                }
                                "image_url" => {
                                    if let Some(img_url) = p
                                        .get("image_url")
                                        .and_then(|u| u.get("url"))
                                        .and_then(|u| u.as_str())
                                    {
                                        if let Some(rest) = img_url.strip_prefix("data:") {
                                            if let Some((meta, b64_data)) = rest.split_once(',') {
                                                let media_type = meta.split(';').next().unwrap_or("image/png");
                                                blocks.push(serde_json::json!({
                                                    "type": "image",
                                                    "source": {
                                                        "type": "base64",
                                                        "media_type": media_type,
                                                        "data": b64_data,
                                                    }
                                                }));
                                            }
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }

                if role == "assistant" {
                    if let Some(tcs) = m.get("tool_calls").and_then(|t| t.as_array()) {
                        for tc in tcs {
                            let id = tc.get("id").and_then(|v| v.as_str()).unwrap_or("toolu_0");
                            let name = tc
                                .get("function")
                                .and_then(|f| f.get("name"))
                                .and_then(|n| n.as_str())
                                .unwrap_or("");
                            let args_raw = tc
                                .get("function")
                                .and_then(|f| f.get("arguments"))
                                .and_then(|a| a.as_str())
                                .unwrap_or("{}");
                            let input_val: serde_json::Value =
                                serde_json::from_str(args_raw).unwrap_or_else(|_| serde_json::json!({}));
                            if !name.is_empty() {
                                blocks.push(serde_json::json!({
                                    "type": "tool_use",
                                    "id": id,
                                    "name": name,
                                    "input": input_val,
                                }));
                            }
                        }
                    }
                }

                let mapped_role = if role == "assistant" { "assistant" } else { "user" };
                push_anth_msg(&mut anth_messages, mapped_role, blocks);
            }
        }

        let mut anth_body = serde_json::Map::new();
        anth_body.insert("model".to_string(), serde_json::Value::String(model));
        anth_body.insert("max_tokens".to_string(), serde_json::json!(max_tokens));
        anth_body.insert("messages".to_string(), serde_json::Value::Array(anth_messages));
        if !system_parts.is_empty() {
            anth_body.insert(
                "system".to_string(),
                serde_json::Value::String(system_parts.join("\n\n")),
            );
        }

        if let Some(tools) = body_map.get("tools").and_then(|t| t.as_array()) {
            let mut anth_tools: Vec<serde_json::Value> = Vec::new();
            for t in tools {
                if let Some(func) = t.get("function") {
                    let name = func.get("name").and_then(|n| n.as_str()).unwrap_or("");
                    let desc = func.get("description").and_then(|d| d.as_str()).unwrap_or("");
                    let schema = func
                        .get("parameters")
                        .cloned()
                        .unwrap_or_else(|| serde_json::json!({ "type": "object", "properties": {} }));
                    if !name.is_empty() {
                        anth_tools.push(serde_json::json!({
                            "name": name,
                            "description": desc,
                            "input_schema": schema,
                        }));
                    }
                }
            }
            if !anth_tools.is_empty() {
                anth_body.insert("tools".to_string(), serde_json::Value::Array(anth_tools));
            }
        }

        let anth_payload = serde_json::Value::Object(anth_body);
        let anth_headers = [
            ("x-api-key", api_key.trim().to_string()),
            ("anthropic-version", "2023-06-01".to_string()),
            ("content-type", "application/json".to_string()),
        ];
        let resp = Self::send_post_json_with_retry(client, url, &anth_headers, &anth_payload, 2).await?;

        let status = resp.status();
        let text = resp
            .text()
            .await
            .map_err(|e| format!("Failed to read response from {}: {}", url, e))?;

        if !status.is_success() {
            return Ok((status, text));
        }

        // Convert Anthropic response into OpenAI Chat Completions JSON shape
        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&text) {
            let mut text_chunks: Vec<String> = Vec::new();
            let mut tool_calls: Vec<serde_json::Value> = Vec::new();
            if let Some(blocks) = parsed.get("content").and_then(|c| c.as_array()) {
                for b in blocks {
                    match b.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                        "text" => {
                            if let Some(t) = b.get("text").and_then(|t| t.as_str()) {
                                text_chunks.push(t.to_string());
                            }
                        }
                        "tool_use" => {
                            let id = b.get("id").and_then(|v| v.as_str()).unwrap_or("call_0");
                            let name = b.get("name").and_then(|v| v.as_str()).unwrap_or("");
                            let input_str = b
                                .get("input")
                                .map(|v| v.to_string())
                                .unwrap_or_else(|| "{}".to_string());
                            tool_calls.push(serde_json::json!({
                                "id": id,
                                "type": "function",
                                "function": {
                                    "name": name,
                                    "arguments": input_str,
                                }
                            }));
                        }
                        _ => {}
                    }
                }
            }
            let mut msg_obj = serde_json::Map::new();
            msg_obj.insert("role".to_string(), serde_json::Value::String("assistant".to_string()));
            msg_obj.insert(
                "content".to_string(),
                serde_json::Value::String(text_chunks.join("\n")),
            );
            if !tool_calls.is_empty() {
                msg_obj.insert("tool_calls".to_string(), serde_json::Value::Array(tool_calls));
            }
            let normalized = serde_json::json!({
                "choices": [{ "message": serde_json::Value::Object(msg_obj) }]
            });
            return Ok((status, normalized.to_string()));
        }

        Ok((status, text))
    }

    /// Sends a Chat Completions request with SSE token streaming when `app` and `request_id`
    /// are provided on OpenAI-compatible endpoints, emitting `ai-chat-stream-delta` events
    /// incrementally while returning the exact normalized OpenAI Chat Completions JSON shape.
    pub(super) async fn send_compat_chat_request_streaming(
        client: &reqwest::Client,
        url: &str,
        api_key: &str,
        mut body_map: serde_json::Map<String, serde_json::Value>,
        app: Option<&tauri::AppHandle>,
        request_id: Option<&str>,
    ) -> Result<(reqwest::StatusCode, String), String> {
        let (Some(app_handle), Some(req_id)) = (app, request_id) else {
            return Self::send_compat_chat_request(client, url, api_key, body_map).await;
        };
        if Self::is_anthropic_endpoint(url) {
            return Self::send_compat_chat_request(client, url, api_key, body_map).await;
        }

        body_map.insert("stream".to_string(), serde_json::Value::Bool(true));

        let stream_payload = serde_json::Value::Object(body_map);
        let stream_headers = [
            ("Authorization", format!("Bearer {}", api_key.trim())),
            ("Content-Type", "application/json".to_string()),
            ("Accept", "text/event-stream, application/json".to_string()),
        ];
        let mut resp = Self::send_post_json_with_retry(client, url, &stream_headers, &stream_payload, 2).await?;

        let status = resp.status();
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_lowercase();

        // If error status or server returned plain JSON instead of SSE, read full body directly
        if !status.is_success() || content_type.contains("application/json") {
            let text = resp
                .text()
                .await
                .map_err(|e| format!("Failed to read response from {}: {}", url, e))?;
            return Ok((status, text));
        }

        let mut raw_buf: Vec<u8> = Vec::new();
        let mut full_content = String::new();
        let mut tool_calls_map: std::collections::BTreeMap<usize, (String, String, String)> =
            std::collections::BTreeMap::new();
        let mut saw_sse_data = false;

        let mut process_line = |line_str: &str| {
            let trimmed = line_str.trim();
            if trimmed.is_empty() || trimmed.starts_with(':') {
                return;
            }
            let payload = match trimmed.strip_prefix("data:") {
                Some(rest) => rest.trim(),
                None => return,
            };
            if payload.is_empty() || payload == "[DONE]" {
                return;
            }
            let Ok(val) = serde_json::from_str::<serde_json::Value>(payload) else {
                return;
            };
            saw_sse_data = true;

            let Some(choice) = val.get("choices").and_then(|c| c.as_array()).and_then(|a| a.first()) else {
                return;
            };
            let delta_obj = choice.get("delta").or_else(|| choice.get("message"));
            let Some(delta_obj) = delta_obj else {
                return;
            };

            if let Some(content_delta) = delta_obj.get("content").and_then(|c| c.as_str()) {
                if !content_delta.is_empty() {
                    full_content.push_str(content_delta);
                    let _ = app_handle.emit(
                        "ai-chat-stream-delta",
                        serde_json::json!({
                            "request_id": req_id,
                            "delta": content_delta,
                            "reset": false
                        }),
                    );
                }
            }

            if let Some(tcs) = delta_obj.get("tool_calls").and_then(|t| t.as_array()) {
                for tc in tcs {
                    let idx = tc.get("index").and_then(|i| i.as_u64()).unwrap_or(0) as usize;
                    let entry = tool_calls_map
                        .entry(idx)
                        .or_insert_with(|| (String::new(), String::new(), String::new()));
                    if let Some(id) = tc.get("id").and_then(|v| v.as_str()) {
                        if !id.is_empty() {
                            entry.0 = id.to_string();
                        }
                    }
                    if let Some(func) = tc.get("function") {
                        if let Some(name) = func.get("name").and_then(|v| v.as_str()) {
                            entry.1.push_str(name);
                        }
                        if let Some(args) = func.get("arguments").and_then(|v| v.as_str()) {
                            entry.2.push_str(args);
                        }
                    }
                }
            }
        };

        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| format!("Failed reading stream chunk from {}: {}", url, e))?
        {
            raw_buf.extend_from_slice(&chunk);
            while let Some(nl_pos) = raw_buf.iter().position(|&b| b == b'\n') {
                let line_bytes: Vec<u8> = raw_buf.drain(..=nl_pos).collect();
                let line_str = String::from_utf8_lossy(&line_bytes);
                process_line(&line_str);
            }
        }

        if !raw_buf.is_empty() {
            let tail_str = String::from_utf8_lossy(&raw_buf).to_string();
            process_line(&tail_str);
            drop(process_line);
            if !saw_sse_data && tail_str.trim_start().starts_with('{') {
                // Upstream returned non-SSE JSON without application/json content-type header
                return Ok((status, tail_str));
            }
        }

        let mut msg_obj = serde_json::Map::new();
        msg_obj.insert("role".to_string(), serde_json::Value::String("assistant".to_string()));
        msg_obj.insert("content".to_string(), serde_json::Value::String(full_content));
        if !tool_calls_map.is_empty() {
            let tool_calls: Vec<serde_json::Value> = tool_calls_map
                .into_iter()
                .map(|(idx, (id, name, args))| {
                    let call_id = if id.is_empty() {
                        format!("call_{}", idx)
                    } else {
                        id
                    };
                    serde_json::json!({
                        "id": call_id,
                        "type": "function",
                        "function": {
                            "name": name,
                            "arguments": args
                        }
                    })
                })
                .collect();
            msg_obj.insert("tool_calls".to_string(), serde_json::Value::Array(tool_calls));
        }

        let normalized = serde_json::json!({
            "choices": [{ "message": serde_json::Value::Object(msg_obj) }]
        });
        Ok((status, normalized.to_string()))
    }

    /// Fetches available model IDs from an OpenAI-compatible, Anthropic, or Ollama endpoint.
    pub async fn fetch_models(
        api_key: &str,
        base_url: Option<String>,
    ) -> Result<Vec<String>, String> {
        let raw = base_url.unwrap_or_else(|| "https://api.openai.com/v1".to_string());
        let trimmed = raw.trim().trim_end_matches('/');
        if trimmed.is_empty() {
            return Err("Base URL is required".to_string());
        }

        let is_anth = Self::is_anthropic_endpoint(trimmed);
        let clean_base = trimmed
            .trim_end_matches("/chat/completions")
            .trim_end_matches("/messages")
            .trim_end_matches('/');

        let mut candidate_urls: Vec<String> = Vec::new();
        if clean_base.ends_with("/models") {
            candidate_urls.push(clean_base.to_string());
        } else if clean_base.ends_with("/v1") || Self::url_has_api_subpath(clean_base) {
            candidate_urls.push(format!("{}/models", clean_base));
            if clean_base.ends_with("/v1") {
                let root = clean_base.trim_end_matches("/v1");
                candidate_urls.push(format!("{}/api/tags", root));
            }
        } else {
            candidate_urls.push(format!("{}/v1/models", clean_base));
            candidate_urls.push(format!("{}/models", clean_base));
            candidate_urls.push(format!("{}/api/tags", clean_base));
        }
        candidate_urls.dedup();

        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

        let mut last_err = String::new();
        for url in &candidate_urls {
            let mut req = client.get(url).header("Accept", "application/json");
            let trimmed_key = api_key.trim();
            if is_anth {
                if !trimmed_key.is_empty() {
                    req = req.header("x-api-key", trimmed_key);
                }
                req = req.header("anthropic-version", "2023-06-01");
            } else if !trimmed_key.is_empty() {
                req = req.header("Authorization", format!("Bearer {}", trimmed_key));
            }

            let resp = match req.send().await {
                Ok(r) => r,
                Err(e) => {
                    last_err = format!("{} failed: {}", url, e);
                    continue;
                }
            };
            let status = resp.status();
            let text = match resp.text().await {
                Ok(t) => t,
                Err(e) => {
                    last_err = format!("Failed reading {}: {}", url, e);
                    continue;
                }
            };
            if !status.is_success() {
                last_err = format!("HTTP {} from {}", status, url);
                continue;
            }
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) {
                let mut models: Vec<String> = Vec::new();
                if let Some(arr) = json.get("data").and_then(|d| d.as_array()) {
                    for item in arr {
                        if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                            let clean = id.strip_prefix("models/").unwrap_or(id).trim();
                            if !clean.is_empty() {
                                models.push(clean.to_string());
                            }
                        }
                    }
                } else if let Some(arr) = json.get("models").and_then(|m| m.as_array()) {
                    for item in arr {
                        if let Some(name) = item
                            .get("name")
                            .or_else(|| item.get("id"))
                            .and_then(|v| v.as_str())
                        {
                            let clean = name.strip_prefix("models/").unwrap_or(name).trim();
                            if !clean.is_empty() {
                                models.push(clean.to_string());
                            }
                        }
                    }
                }
                models.sort();
                models.dedup();
                if !models.is_empty() {
                    return Ok(models);
                }
                last_err = format!("No models returned from {}", url);
            } else {
                last_err = format!("Invalid JSON response from {}", url);
            }
        }

        Err(if last_err.is_empty() {
            "Failed to fetch model list from provider".to_string()
        } else {
            last_err
        })
    }

    /// Resiliently extracts a JSON string (or `null` -> empty string) value for `key` from slightly
    /// malformed LLM JSON (e.g. duplicate trailing `"}`, raw unescaped newline inside a string, or
    /// unescaped quotes inside a prose explanation), preventing raw JSON wrappers from ever leaking
    /// into `command`.
    pub(super) fn extract_json_string_field_loose(raw: &str, key: &str) -> Option<String> {
        let needle = format!("\"{}\"", key);
        let mut search_from = 0usize;
        while let Some(rel) = raw[search_from..].find(&needle) {
            let pos = search_from + rel + needle.len();
            let after = raw[pos..].trim_start();
            let Some(after_colon) = after.strip_prefix(':') else {
                search_from = pos;
                continue;
            };
            let val = after_colon.trim_start();
            if val.starts_with("null") {
                return Some(String::new());
            }
            let Some(rest) = val.strip_prefix('"') else {
                search_from = pos;
                continue;
            };
            let mut out = String::new();
            let mut chars = rest.char_indices().peekable();
            while let Some((idx, ch)) = chars.next() {
                if ch == '\\' {
                    if let Some((_, esc)) = chars.next() {
                        match esc {
                            '"' => out.push('"'),
                            '\\' => out.push('\\'),
                            '/' => out.push('/'),
                            'n' => out.push('\n'),
                            'r' => out.push('\r'),
                            't' => out.push('\t'),
                            'b' => out.push('\x08'),
                            'f' => out.push('\x0c'),
                            'u' => {
                                let mut hex = String::with_capacity(4);
                                for _ in 0..4 {
                                    if let Some((_, h)) = chars.next() {
                                        hex.push(h);
                                    }
                                }
                                if let Ok(cp) = u32::from_str_radix(&hex, 16) {
                                    if let Some(c) = char::from_u32(cp) {
                                        out.push(c);
                                    }
                                }
                            }
                            other => out.push(other),
                        }
                    }
                    continue;
                }
                if ch == '"' {
                    let tail = rest[idx + 1..].trim_start();
                    if tail.is_empty()
                        || tail.starts_with(',')
                        || tail.starts_with('}')
                        || tail.starts_with("```")
                    {
                        return Some(out);
                    }
                    out.push('"');
                    continue;
                }
                out.push(ch);
            }
            return Some(out);
        }
        None
    }

    /// Extracts executable command and explanation from LLM response text
    pub fn extract_command_and_explanation(raw: &str, prompt: &str) -> (String, String) {
        let trimmed = raw.trim();

        #[derive(Deserialize)]
        struct LlmJson {
            command: Option<String>,
            explanation: Option<String>,
        }

        let resolve_parsed = |parsed: LlmJson| -> Option<(String, String)> {
            let cmd = parsed.command.unwrap_or_default().trim().to_string();
            let exp = parsed.explanation.unwrap_or_default().trim().to_string();
            if !cmd.is_empty() {
                return Some((
                    cmd,
                    if !exp.is_empty() {
                        exp
                    } else {
                        format!("Goal: {}", prompt)
                    },
                ));
            }
            // Valid JSON with intentionally empty/null `command` and a real `explanation`
            // (e.g. Canvas AI Dock pure Q&A where no keystrokes or commands are needed).
            if !exp.is_empty() {
                return Some((String::new(), exp));
            }
            None
        };

        let parse_json_candidate = |json_str: &str| -> Option<(String, String)> {
            if let Ok(parsed) = serde_json::from_str::<LlmJson>(json_str) {
                if let Some(res) = resolve_parsed(parsed) {
                    return Some(res);
                }
            }
            // Fallback for slightly malformed JSON (duplicate trailing `"}`, raw newline in string, etc.)
            let loose_cmd = Self::extract_json_string_field_loose(json_str, "command");
            let loose_exp = Self::extract_json_string_field_loose(json_str, "explanation");
            if loose_cmd.is_some() || loose_exp.is_some() {
                return resolve_parsed(LlmJson {
                    command: loose_cmd,
                    explanation: loose_exp,
                });
            }
            None
        };

        // 1. Try extracting from ```json ... ``` code block
        if let Some(start) = trimmed.find("```json") {
            let after_start = &trimmed[start + 7..];
            if let Some(end) = after_start.find("```") {
                let json_str = after_start[..end].trim();
                if let Some(res) = parse_json_candidate(json_str) {
                    return res;
                }
            }
        }

        // 2. Try extracting from outermost JSON object { ... }
        if let Some(start) = trimmed.find('{') {
            if let Some(end) = trimmed.rfind('}') {
                if end > start {
                    let json_str = &trimmed[start..=end];
                    if let Some(res) = parse_json_candidate(json_str) {
                        return res;
                    }
                }
            } else if trimmed[start..].contains("\"command\"") || trimmed[start..].contains("\"explanation\"") {
                if let Some(res) = parse_json_candidate(&trimmed[start..]) {
                    return res;
                }
            }
        }

        // 3. Try extracting raw command from markdown code fences
        let code_fence_tags = ["```powershell", "```bash", "```sh", "```cmd", "```shell", "```"];
        for tag in code_fence_tags {
            if let Some(start) = trimmed.find(tag) {
                let after_start = &trimmed[start + tag.len()..];
                if let Some(end) = after_start.find("```") {
                    let cmd_str = after_start[..end].trim();
                    if !cmd_str.is_empty() && !cmd_str.starts_with('{') {
                        return (
                            cmd_str.to_string(),
                            format!("Execute command for goal: {}", prompt),
                        );
                    }
                }
            }
        }

        // 4. Fallback cleanup: strip conversational preamble phrases and never treat
        // bare JSON/markdown delimiters (`{`, `}`, `[`, `]`, ```) or raw JSON objects as commands.
        let looks_like_json_wrapper = |s: &str| -> bool {
            let t = s.trim();
            matches!(t, "{" | "}" | "[" | "]")
                || t.starts_with("```")
                || t.starts_with("\"command\"")
                || t.starts_with("\"explanation\"")
                || (t.starts_with('{') && (t.contains("\"command\"") || t.contains("\"explanation\"")))
        };

        let lines: Vec<&str> = trimmed.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();
        let mut chosen_cmd = String::new();
        for line in lines {
            let lower = line.to_lowercase();
            if lower.starts_with("好的")
                || lower.starts_with("这是")
                || lower.starts_with("请在")
                || lower.starts_with("你可以")
                || lower.starts_with("建议")
                || lower.starts_with("here is")
                || lower.starts_with("sure")
                || line.starts_with('#')
                || looks_like_json_wrapper(line)
            {
                continue;
            }
            chosen_cmd = line.to_string();
            break;
        }

        if chosen_cmd.is_empty() {
            let first = trimmed.lines().next().unwrap_or(trimmed).trim();
            if looks_like_json_wrapper(first) {
                return (String::new(), trimmed.to_string());
            }
            chosen_cmd = first.to_string();
        }

        (chosen_cmd, format!("Goal: {}", prompt))
    }

    /// Tests LLM API connectivity with multi-endpoint fallback
    pub async fn test_connection(
        api_key: &str,
        base_url: Option<String>,
        model: Option<String>,
    ) -> Result<String, String> {
        let model_name = model.unwrap_or_else(|| "gpt-4o-mini".to_string());
        let candidate_urls = Self::get_candidate_chat_urls(base_url);

        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(12))
            .build()
            .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

        let mut last_error = String::new();

        for url in &candidate_urls {
            let mut body_map = serde_json::Map::new();
            body_map.insert("model".to_string(), serde_json::Value::String(model_name.clone()));
            body_map.insert(
                "messages".to_string(),
                serde_json::json!([
                    { "role": "user", "content": "ping" }
                ]),
            );
            if Self::is_openai_reasoning_model(&model_name) {
                body_map.insert("max_completion_tokens".to_string(), serde_json::json!(16));
            } else {
                body_map.insert("max_tokens".to_string(), serde_json::json!(16));
            }

            let start = std::time::Instant::now();
            let (status, text) = match Self::send_compat_chat_request(&client, url, api_key, body_map).await {
                Ok(pair) => pair,
                Err(e) => {
                    last_error = e;
                    continue;
                }
            };

            let trimmed_text = text.trim();
            // If HTML page is returned, endpoint likely hit a web router; try next candidate
            if trimmed_text.starts_with("<!doctype") || trimmed_text.starts_with("<html") {
                last_error = format!("Endpoint {} returned HTML page instead of API response", url);
                continue;
            }

            if status == reqwest::StatusCode::NOT_FOUND
                || status == reqwest::StatusCode::METHOD_NOT_ALLOWED
            {
                last_error = format!("Endpoint {} returned HTTP {}", url, status);
                continue;
            }

            let elapsed = start.elapsed().as_millis();
            if status.is_success() {
                return Ok(format!(
                    "Connection successful! Model responded normally [Latency: {}ms, Active endpoint: {}]",
                    elapsed, url
                ));
            } else {
                return Err(format!("API returned error (HTTP {}, endpoint: {}): {}", status, url, text));
            }
        }

        Err(format!(
            "Connection test failed: all probed endpoints were unsuccessful [{}]. Last error: {}",
            candidate_urls.join(", "),
            last_error
        ))
    }
}
