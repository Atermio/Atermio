//! Pure-Rust OpenXML Office document text extractor (`.docx`, `.xlsx`, `.pptx`)
//! built on the existing `zip` + `quick-xml` crates with ZIP-bomb & output size guards.

use quick_xml::events::Event;
use quick_xml::Reader;
use std::collections::HashMap;
use std::io::{Cursor, Read};

const MAX_ZIP_ENTRY_BYTES: u64 = 16 * 1024 * 1024;
const MAX_EXTRACTED_CHARS: usize = 180_000;
const MAX_XLSX_COLS: usize = 64;
const MAX_XLSX_ROWS_PER_SHEET: usize = 5_000;

/// Returns true if the lowercase file extension is a supported modern OpenXML Office format.
pub fn is_supported_office_ext(ext_lower: &str) -> bool {
    matches!(ext_lower, "docx" | "xlsx" | "pptx")
}

/// Returns true if the extension or magic bytes indicate a legacy pre-2007 OLE2 Office file.
pub fn is_legacy_office_file(ext_lower: &str, bytes: &[u8]) -> bool {
    if matches!(ext_lower, "doc" | "xls" | "ppt") {
        return true;
    }
    bytes.len() >= 8 && bytes.starts_with(b"\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1")
}

/// Returns the canonical MIME type for supported OpenXML extensions.
pub fn office_mime_type(ext_lower: &str) -> &'static str {
    match ext_lower {
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        _ => "application/octet-stream",
    }
}

/// Extracts clean, LLM-friendly Markdown/plain text from `.docx`, `.xlsx`, or `.pptx` bytes.
pub fn extract_office_text(ext_lower: &str, bytes: &[u8]) -> Result<String, String> {
    let raw = match ext_lower {
        "docx" => extract_docx(bytes)?,
        "xlsx" => extract_xlsx(bytes)?,
        "pptx" => extract_pptx(bytes)?,
        _ => return Err(format!("Unsupported Office format: {}", ext_lower)),
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("OFFICE_EMPTY_CONTENT".to_string());
    }
    Ok(truncate_chars(trimmed, MAX_EXTRACTED_CHARS))
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max_chars).collect();
    out.push_str("\n\n...[truncated]");
    out
}

fn read_zip_entry_string(
    archive: &mut zip::ZipArchive<Cursor<&[u8]>>,
    entry_name: &str,
) -> Result<Option<String>, String> {
    let entry = match archive.by_name(entry_name) {
        Ok(f) => f,
        Err(zip::result::ZipError::FileNotFound) => return Ok(None),
        Err(e) => return Err(format!("Failed to open ZIP entry '{}': {}", entry_name, e)),
    };
    let mut limited = entry.take(MAX_ZIP_ENTRY_BYTES + 1);
    let mut buf = Vec::new();
    limited
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed reading ZIP entry '{}': {}", entry_name, e))?;
    if buf.len() as u64 > MAX_ZIP_ENTRY_BYTES {
        return Err(format!("ZIP entry '{}' exceeds safety size limit", entry_name));
    }
    Ok(Some(String::from_utf8_lossy(&buf).into_owned()))
}

fn escape_md_cell(raw: &str) -> String {
    raw.replace('\r', "")
        .replace('\n', " ")
        .replace('|', "\\|")
        .trim()
        .to_string()
}

fn format_md_row(cells: &[String]) -> String {
    let mut line = String::from("| ");
    for (idx, cell) in cells.iter().enumerate() {
        if idx > 0 {
            line.push_str(" | ");
        }
        line.push_str(&escape_md_cell(cell));
    }
    line.push_str(" |");
    line
}

fn extract_docx(bytes: &[u8]) -> Result<String, String> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("Invalid DOCX archive: {}", e))?;
    let xml = read_zip_entry_string(&mut archive, "word/document.xml")?
        .ok_or_else(|| "DOCX missing word/document.xml".to_string())?;

    let mut reader = Reader::from_str(&xml);
    reader.config_mut().trim_text(false);

    let mut out = String::new();
    let mut in_text = false;
    let mut table_depth: usize = 0;
    let mut current_para = String::new();
    let mut current_cell_paras: Vec<String> = Vec::new();
    let mut current_row: Vec<String> = Vec::new();
    let mut in_cell = false;
    let mut row_index_in_table: usize = 0;

    loop {
        match reader.read_event() {
            Ok(Event::Start(ref ev)) => match ev.local_name().as_ref() {
                b"t" => in_text = true,
                b"tbl" => {
                    table_depth += 1;
                    if table_depth == 1 {
                        row_index_in_table = 0;
                    }
                }
                b"tr" if table_depth == 1 => {
                    current_row.clear();
                }
                b"tc" if table_depth == 1 => {
                    in_cell = true;
                    current_cell_paras.clear();
                    current_para.clear();
                }
                b"p" => {
                    current_para.clear();
                }
                _ => {}
            },
            Ok(Event::Empty(ref ev)) => match ev.local_name().as_ref() {
                b"tab" => current_para.push('\t'),
                b"br" | b"cr" => current_para.push('\n'),
                _ => {}
            },
            Ok(Event::Text(ref ev)) if in_text => {
                if let Ok(decoded) = ev.unescape() {
                    current_para.push_str(&decoded);
                }
            }
            Ok(Event::CData(ref ev)) if in_text => {
                current_para.push_str(&String::from_utf8_lossy(ev.as_ref()));
            }
            Ok(Event::End(ref ev)) => match ev.local_name().as_ref() {
                b"t" => in_text = false,
                b"p" => {
                    let trimmed = current_para.trim();
                    if in_cell {
                        if !trimmed.is_empty() {
                            current_cell_paras.push(trimmed.to_string());
                        }
                    } else if !trimmed.is_empty() {
                        if !out.is_empty() {
                            out.push('\n');
                        }
                        out.push_str(trimmed);
                    }
                    current_para.clear();
                }
                b"tc" if table_depth == 1 => {
                    in_cell = false;
                    current_row.push(current_cell_paras.join(" / "));
                    current_cell_paras.clear();
                }
                b"tr" if table_depth == 1 => {
                    if current_row.iter().any(|c| !c.trim().is_empty()) {
                        if !out.is_empty() {
                            out.push('\n');
                        }
                        out.push_str(&format_md_row(&current_row));
                        if row_index_in_table == 0 {
                            out.push('\n');
                            let sep: Vec<String> = vec!["---".to_string(); current_row.len()];
                            out.push_str(&format_md_row(&sep));
                        }
                        row_index_in_table += 1;
                    }
                    current_row.clear();
                }
                b"tbl" => {
                    if table_depth > 0 {
                        table_depth -= 1;
                    }
                    if table_depth == 0 && !out.is_empty() {
                        out.push('\n');
                    }
                }
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("Failed parsing DOCX XML: {}", e)),
            _ => {}
        }
        if out.len() > MAX_EXTRACTED_CHARS * 4 {
            break;
        }
    }

    Ok(out)
}

fn parse_xlsx_shared_strings(xml: &str) -> Vec<String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);
    let mut items = Vec::new();
    let mut in_si = false;
    let mut in_t = false;
    let mut in_phonetic = false;
    let mut cur = String::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(ref ev)) => match ev.local_name().as_ref() {
                b"si" => {
                    in_si = true;
                    cur.clear();
                }
                b"rPh" => in_phonetic = true,
                b"t" if in_si && !in_phonetic => in_t = true,
                _ => {}
            },
            Ok(Event::Text(ref ev)) if in_t => {
                if let Ok(decoded) = ev.unescape() {
                    cur.push_str(&decoded);
                }
            }
            Ok(Event::CData(ref ev)) if in_t => {
                cur.push_str(&String::from_utf8_lossy(ev.as_ref()));
            }
            Ok(Event::End(ref ev)) => match ev.local_name().as_ref() {
                b"t" => in_t = false,
                b"rPh" => in_phonetic = false,
                b"si" => {
                    in_si = false;
                    items.push(std::mem::take(&mut cur));
                }
                _ => {}
            },
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    items
}

fn parse_xlsx_sheet_list(
    archive: &mut zip::ZipArchive<Cursor<&[u8]>>,
) -> Result<Vec<(String, String)>, String> {
    let mut rel_targets: HashMap<String, String> = HashMap::new();
    if let Some(rels_xml) = read_zip_entry_string(archive, "xl/_rels/workbook.xml.rels")? {
        let mut reader = Reader::from_str(&rels_xml);
        loop {
            match reader.read_event() {
                Ok(Event::Empty(ref ev)) | Ok(Event::Start(ref ev))
                    if ev.local_name().as_ref() == b"Relationship" =>
                {
                    let mut id = None;
                    let mut target = None;
                    for attr in ev.attributes().flatten() {
                        let key = attr.key.local_name();
                        if key.as_ref() == b"Id" {
                            id = attr
                                .decode_and_unescape_value(reader.decoder())
                                .ok()
                                .map(|s| s.into_owned());
                        } else if key.as_ref() == b"Target" {
                            target = attr
                                .decode_and_unescape_value(reader.decoder())
                                .ok()
                                .map(|s| s.into_owned());
                        }
                    }
                    if let (Some(rid), Some(t)) = (id, target) {
                        let norm = t.trim_start_matches('/').to_string();
                        let full = if norm.starts_with("xl/") {
                            norm
                        } else {
                            format!("xl/{}", norm)
                        };
                        rel_targets.insert(rid, full);
                    }
                }
                Ok(Event::Eof) | Err(_) => break,
                _ => {}
            }
        }
    }

    let mut sheets = Vec::new();
    if let Some(wb_xml) = read_zip_entry_string(archive, "xl/workbook.xml")? {
        let mut reader = Reader::from_str(&wb_xml);
        let mut idx = 0usize;
        loop {
            match reader.read_event() {
                Ok(Event::Empty(ref ev)) | Ok(Event::Start(ref ev))
                    if ev.local_name().as_ref() == b"sheet" =>
                {
                    idx += 1;
                    let mut name = None;
                    let mut rid = None;
                    for attr in ev.attributes().flatten() {
                        let key = attr.key.local_name();
                        if key.as_ref() == b"name" {
                            name = attr
                                .decode_and_unescape_value(reader.decoder())
                                .ok()
                                .map(|s| s.into_owned());
                        } else if key.as_ref() == b"id" {
                            rid = attr
                                .decode_and_unescape_value(reader.decoder())
                                .ok()
                                .map(|s| s.into_owned());
                        }
                    }
                    let sheet_name = name.unwrap_or_else(|| format!("Sheet{}", idx));
                    let path = rid
                        .and_then(|r| rel_targets.get(&r).cloned())
                        .unwrap_or_else(|| format!("xl/worksheets/sheet{}.xml", idx));
                    sheets.push((sheet_name, path));
                }
                Ok(Event::Eof) | Err(_) => break,
                _ => {}
            }
        }
    }

    if sheets.is_empty() {
        let mut fallback: Vec<(usize, String)> = Vec::new();
        for i in 0..archive.len() {
            if let Ok(entry) = archive.by_index(i) {
                let name = entry.name().to_string();
                if let Some(rest) = name
                    .strip_prefix("xl/worksheets/sheet")
                    .and_then(|s| s.strip_suffix(".xml"))
                {
                    let num = rest.parse::<usize>().unwrap_or(i + 1);
                    fallback.push((num, name));
                }
            }
        }
        fallback.sort_by_key(|(n, _)| *n);
        for (num, path) in fallback {
            sheets.push((format!("Sheet{}", num), path));
        }
    }

    Ok(sheets)
}

fn parse_excel_col_index(cell_ref: &str) -> Option<usize> {
    let mut col: usize = 0;
    let mut saw_letter = false;
    for b in cell_ref.bytes() {
        if b.is_ascii_alphabetic() {
            saw_letter = true;
            let digit = (b.to_ascii_uppercase() - b'A') as usize + 1;
            col = col.checked_mul(26)?.checked_add(digit)?;
        } else {
            break;
        }
    }
    if saw_letter && col > 0 {
        Some(col - 1)
    } else {
        None
    }
}

fn parse_xlsx_worksheet(xml: &str, shared_strings: &[String]) -> Result<Vec<Vec<String>>, String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);

    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut current_row: Vec<String> = Vec::new();
    let mut cell_type = String::new();
    let mut cell_col_idx: Option<usize> = None;
    let mut cell_val = String::new();
    let mut in_cell = false;
    let mut in_v = false;
    let mut in_is = false;
    let mut in_is_t = false;

    loop {
        match reader.read_event() {
            Ok(Event::Start(ref ev)) => match ev.local_name().as_ref() {
                b"row" => {
                    current_row.clear();
                }
                b"c" => {
                    in_cell = true;
                    cell_type.clear();
                    cell_val.clear();
                    cell_col_idx = None;
                    for attr in ev.attributes().flatten() {
                        let key = attr.key.local_name();
                        if key.as_ref() == b"t" {
                            if let Ok(v) = attr.decode_and_unescape_value(reader.decoder()) {
                                cell_type = v.into_owned();
                            }
                        } else if key.as_ref() == b"r" {
                            if let Ok(v) = attr.decode_and_unescape_value(reader.decoder()) {
                                cell_col_idx = parse_excel_col_index(&v);
                            }
                        }
                    }
                }
                b"v" if in_cell => in_v = true,
                b"is" if in_cell => in_is = true,
                b"t" if in_is => in_is_t = true,
                _ => {}
            },
            Ok(Event::Text(ref ev)) if in_v || in_is_t => {
                if let Ok(decoded) = ev.unescape() {
                    cell_val.push_str(&decoded);
                }
            }
            Ok(Event::CData(ref ev)) if in_v || in_is_t => {
                cell_val.push_str(&String::from_utf8_lossy(ev.as_ref()));
            }
            Ok(Event::End(ref ev)) => match ev.local_name().as_ref() {
                b"v" => in_v = false,
                b"t" => in_is_t = false,
                b"is" => in_is = false,
                b"c" if in_cell => {
                    in_cell = false;
                    let resolved = match cell_type.as_str() {
                        "s" => cell_val
                            .trim()
                            .parse::<usize>()
                            .ok()
                            .and_then(|idx| shared_strings.get(idx))
                            .cloned()
                            .unwrap_or_default(),
                        "b" => {
                            if cell_val.trim() == "1" {
                                "TRUE".to_string()
                            } else {
                                "FALSE".to_string()
                            }
                        }
                        _ => cell_val.clone(),
                    };

                    if let Some(col_idx) = cell_col_idx {
                        if col_idx < MAX_XLSX_COLS {
                            if current_row.len() <= col_idx {
                                current_row.resize(col_idx + 1, String::new());
                            }
                            current_row[col_idx] = resolved;
                        }
                    } else if current_row.len() < MAX_XLSX_COLS {
                        current_row.push(resolved);
                    }
                }
                b"row" => {
                    while current_row.last().map(|s| s.trim().is_empty()).unwrap_or(false) {
                        current_row.pop();
                    }
                    if !current_row.is_empty() {
                        rows.push(std::mem::take(&mut current_row));
                        if rows.len() >= MAX_XLSX_ROWS_PER_SHEET {
                            break;
                        }
                    }
                }
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("Failed parsing XLSX worksheet XML: {}", e)),
            _ => {}
        }
    }

    Ok(rows)
}

fn extract_xlsx(bytes: &[u8]) -> Result<String, String> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("Invalid XLSX archive: {}", e))?;

    let shared_strings = match read_zip_entry_string(&mut archive, "xl/sharedStrings.xml")? {
        Some(xml) => parse_xlsx_shared_strings(&xml),
        None => Vec::new(),
    };
    let sheets = parse_xlsx_sheet_list(&mut archive)?;
    if sheets.is_empty() {
        return Err("XLSX contains no worksheets".to_string());
    }

    let mut out = String::new();
    for (sheet_name, sheet_path) in sheets {
        let Some(sheet_xml) = read_zip_entry_string(&mut archive, &sheet_path)? else {
            continue;
        };
        let rows = parse_xlsx_worksheet(&sheet_xml, &shared_strings)?;
        if rows.is_empty() {
            continue;
        }
        let max_cols = rows.iter().map(|r| r.len()).max().unwrap_or(0);
        if max_cols == 0 {
            continue;
        }
        if !out.is_empty() {
            out.push_str("\n\n");
        }
        out.push_str("### Sheet: ");
        out.push_str(&sheet_name);
        out.push('\n');

        for (r_idx, mut row) in rows.into_iter().enumerate() {
            if row.len() < max_cols {
                row.resize(max_cols, String::new());
            }
            out.push_str(&format_md_row(&row));
            out.push('\n');
            if r_idx == 0 {
                let sep: Vec<String> = vec!["---".to_string(); max_cols];
                out.push_str(&format_md_row(&sep));
                out.push('\n');
            }
            if out.len() > MAX_EXTRACTED_CHARS * 4 {
                break;
            }
        }
    }

    Ok(out)
}

fn extract_pptx(bytes: &[u8]) -> Result<String, String> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("Invalid PPTX archive: {}", e))?;

    let mut slide_entries: Vec<(usize, String)> = Vec::new();
    for i in 0..archive.len() {
        if let Ok(entry) = archive.by_index(i) {
            let name = entry.name().to_string();
            if let Some(rest) = name
                .strip_prefix("ppt/slides/slide")
                .and_then(|s| s.strip_suffix(".xml"))
            {
                if let Ok(num) = rest.parse::<usize>() {
                    slide_entries.push((num, name));
                }
            }
        }
    }
    slide_entries.sort_by_key(|(n, _)| *n);

    let mut out = String::new();
    for (slide_num, path) in slide_entries {
        let Some(xml) = read_zip_entry_string(&mut archive, &path)? else {
            continue;
        };
        let mut reader = Reader::from_str(&xml);
        reader.config_mut().trim_text(false);
        let mut lines: Vec<String> = Vec::new();
        let mut cur_para = String::new();
        let mut in_t = false;

        loop {
            match reader.read_event() {
                Ok(Event::Start(ref ev)) => match ev.local_name().as_ref() {
                    b"p" => cur_para.clear(),
                    b"t" => in_t = true,
                    _ => {}
                },
                Ok(Event::Empty(ref ev)) if ev.local_name().as_ref() == b"br" => {
                    cur_para.push('\n');
                }
                Ok(Event::Text(ref ev)) if in_t => {
                    if let Ok(decoded) = ev.unescape() {
                        cur_para.push_str(&decoded);
                    }
                }
                Ok(Event::End(ref ev)) => match ev.local_name().as_ref() {
                    b"t" => in_t = false,
                    b"p" => {
                        let trimmed = cur_para.trim();
                        if !trimmed.is_empty() {
                            lines.push(trimmed.to_string());
                        }
                        cur_para.clear();
                    }
                    _ => {}
                },
                Ok(Event::Eof) => break,
                Err(e) => return Err(format!("Failed parsing PPTX slide XML: {}", e)),
                _ => {}
            }
        }

        if !lines.is_empty() {
            if !out.is_empty() {
                out.push_str("\n\n");
            }
            out.push_str(&format!("### Slide {}\n", slide_num));
            out.push_str(&lines.join("\n"));
        }
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    fn build_zip(entries: &[(&str, &str)]) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let opts = SimpleFileOptions::default();
            for (name, content) in entries {
                writer.start_file(*name, opts).expect("start zip entry");
                writer
                    .write_all(content.as_bytes())
                    .expect("write zip entry");
            }
            writer.finish().expect("finish zip");
        }
        cursor.into_inner()
    }

    #[test]
    fn extracts_docx_paragraphs_and_tables_with_unicode_and_entities() {
        let doc_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>部署变更说明 &amp; 检查清单</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>主机</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>IP 地址</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>web-01</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>10.0.2.201</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>"#;

        let zip_bytes = build_zip(&[("word/document.xml", doc_xml)]);
        let text = extract_office_text("docx", &zip_bytes).expect("extract docx");
        assert!(text.contains("部署变更说明 & 检查清单"));
        assert!(text.contains("| 主机 | IP 地址 |"));
        assert!(text.contains("| web-01 | 10.0.2.201 |"));
    }

    #[test]
    fn extracts_xlsx_named_sheets_shared_strings_and_sparse_columns() {
        let workbook = r#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="服务器资产" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>"#;
        let rels = r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
</Relationships>"#;
        let shared = r#"<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <si><t>节点</t></si>
  <si><t>端口</t></si>
  <si><t>备注</t></si>
  <si><r><t>ks-</t></r><r><t>kvm</t></r></si>
</sst>"#;
        let sheet1 = r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="D1" t="s"><v>2</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>3</v></c>
      <c r="B2"><v>5900</v></c>
      <c r="D2" t="inlineStr"><is><t>SPICE 正常</t></is></c>
    </row>
  </sheetData>
</worksheet>"#;

        let zip_bytes = build_zip(&[
            ("xl/workbook.xml", workbook),
            ("xl/_rels/workbook.xml.rels", rels),
            ("xl/sharedStrings.xml", shared),
            ("xl/worksheets/sheet1.xml", sheet1),
        ]);
        let text = extract_office_text("xlsx", &zip_bytes).expect("extract xlsx");
        assert!(text.contains("### Sheet: 服务器资产"));
        assert!(text.contains("| 节点 | 端口 |  | 备注 |"));
        assert!(text.contains("| ks-kvm | 5900 |  | SPICE 正常 |"));
    }

    #[test]
    fn extracts_pptx_slides_in_numeric_order() {
        let slide2 = r#"<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Second slide</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#;
        let slide1 = r#"<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>第一页标题</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#;
        let zip_bytes = build_zip(&[
            ("ppt/slides/slide2.xml", slide2),
            ("ppt/slides/slide1.xml", slide1),
        ]);
        let text = extract_office_text("pptx", &zip_bytes).expect("extract pptx");
        let pos1 = text.find("### Slide 1").expect("slide 1 header");
        let pos2 = text.find("### Slide 2").expect("slide 2 header");
        assert!(pos1 < pos2);
        assert!(text.contains("第一页标题"));
        assert!(text.contains("Second slide"));
    }
}
