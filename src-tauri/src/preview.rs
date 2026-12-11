//! Structured previews for formats the code editor would only garble.
//!
//! Office files, EPUB and zip archives are zip containers. SQLite is asked of
//! the system `sqlite3`. Notebooks are JSON. The webview gets a bounded table
//! or chapter, never the raw bytes.

use flate2::read::DeflateDecoder;
use serde_json::{json, Value};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::process::Command;

const MAX_BYTES: u64 = 32 * 1024 * 1024;
const MAX_ENTRY_BYTES: usize = 16 * 1024 * 1024;
const MAX_ROWS: usize = 80;
const MAX_COLS: usize = 40;
const MAX_ENTRIES: usize = 400;
const MAX_TEXT: usize = 24_000;

struct ZipEntry {
    name: String,
    flags: u16,
    method: u16,
    compressed_size: u64,
    uncompressed_size: u64,
    local_header_offset: u64,
}

struct ZipArchive {
    file: File,
    file_len: u64,
    entries: Vec<ZipEntry>,
}

impl ZipArchive {
    fn open(path: &Path) -> Result<Self, String> {
        let mut file = File::open(path).map_err(|error| format!("{}: {error}", path.display()))?;
        let file_len = file
            .metadata()
            .map_err(|error| format!("{}: {error}", path.display()))?
            .len();
        if file_len < 22 {
            return Err("不是有效的 ZIP 文件".into());
        }

        // EOCD is 22 bytes + up to 65535 bytes of comment; include 20 extra bytes
        // directly preceding EOCD so an adjacent ZIP64 EOCD Locator is captured too.
        let tail_len = file_len.min(22 + 65_535 + 20) as usize;
        let tail_offset = file_len - tail_len as u64;
        let mut tail = vec![0u8; tail_len];
        file.seek(SeekFrom::Start(tail_offset))
            .and_then(|_| file.read_exact(&mut tail))
            .map_err(|error| format!("读取 ZIP 目录失败：{error}"))?;

        let mut eocd_pos = None;
        let mut fallback_pos = None;
        for pos in (0..=tail.len() - 22).rev() {
            if &tail[pos..pos + 4] == b"PK\x05\x06" {
                if fallback_pos.is_none() {
                    fallback_pos = Some(pos);
                }
                let comment_len = u16::from_le_bytes([tail[pos + 20], tail[pos + 21]]) as usize;
                if pos + 22 + comment_len == tail.len() {
                    eocd_pos = Some(pos);
                    break;
                }
            }
        }
        let pos = eocd_pos.or(fallback_pos).ok_or("找不到 ZIP 中央目录")?;
        let eocd = &tail[pos..pos + 22];
        let mut total_entries = u16::from_le_bytes([eocd[10], eocd[11]]) as u64;
        let mut cd_size = u32::from_le_bytes([eocd[12], eocd[13], eocd[14], eocd[15]]) as u64;
        let mut cd_offset = u32::from_le_bytes([eocd[16], eocd[17], eocd[18], eocd[19]]) as u64;

        if pos >= 20 && &tail[pos - 20..pos - 16] == b"PK\x06\x07" {
            let loc = &tail[pos - 20..pos];
            let zip64_eocd_offset = u64::from_le_bytes([
                loc[8], loc[9], loc[10], loc[11], loc[12], loc[13], loc[14], loc[15],
            ]);
            if zip64_eocd_offset + 56 <= file_len {
                let mut rec = [0u8; 56];
                file.seek(SeekFrom::Start(zip64_eocd_offset))
                    .and_then(|_| file.read_exact(&mut rec))
                    .map_err(|error| format!("读取 ZIP64 目录失败：{error}"))?;
                if &rec[0..4] != b"PK\x06\x06" {
                    return Err("ZIP64 中央目录头损坏".into());
                }
                total_entries = u64::from_le_bytes([
                    rec[32], rec[33], rec[34], rec[35], rec[36], rec[37], rec[38], rec[39],
                ]);
                cd_size = u64::from_le_bytes([
                    rec[40], rec[41], rec[42], rec[43], rec[44], rec[45], rec[46], rec[47],
                ]);
                cd_offset = u64::from_le_bytes([
                    rec[48], rec[49], rec[50], rec[51], rec[52], rec[53], rec[54], rec[55],
                ]);
            }
        }

        if cd_offset > file_len || cd_size > file_len - cd_offset || cd_size > MAX_BYTES {
            return Err("ZIP 中央目录越界".into());
        }

        let mut cd_buf = vec![0u8; cd_size as usize];
        file.seek(SeekFrom::Start(cd_offset))
            .and_then(|_| file.read_exact(&mut cd_buf))
            .map_err(|error| format!("读取 ZIP 中央目录失败：{error}"))?;

        let mut entries = Vec::new();
        let mut cursor = 0usize;
        while cursor + 46 <= cd_buf.len() && (entries.len() as u64) < total_entries.max(1) {
            if &cd_buf[cursor..cursor + 4] != b"PK\x01\x02" {
                break;
            }
            let hdr = &cd_buf[cursor..];
            let flags = u16::from_le_bytes([hdr[8], hdr[9]]);
            let method = u16::from_le_bytes([hdr[10], hdr[11]]);
            let mut compressed_size =
                u32::from_le_bytes([hdr[20], hdr[21], hdr[22], hdr[23]]) as u64;
            let mut uncompressed_size =
                u32::from_le_bytes([hdr[24], hdr[25], hdr[26], hdr[27]]) as u64;
            let name_len = u16::from_le_bytes([hdr[28], hdr[29]]) as usize;
            let extra_len = u16::from_le_bytes([hdr[30], hdr[31]]) as usize;
            let comment_len = u16::from_le_bytes([hdr[32], hdr[33]]) as usize;
            let mut local_header_offset =
                u32::from_le_bytes([hdr[42], hdr[43], hdr[44], hdr[45]]) as u64;

            let Some(end) = cursor
                .checked_add(46)
                .and_then(|v| v.checked_add(name_len))
                .and_then(|v| v.checked_add(extra_len))
                .and_then(|v| v.checked_add(comment_len))
            else {
                return Err("ZIP 条目长度溢出".into());
            };
            if end > cd_buf.len() {
                break;
            }

            let name_bytes = &cd_buf[cursor + 46..cursor + 46 + name_len];
            let name = String::from_utf8_lossy(name_bytes).replace('\\', "/");
            let extra = &cd_buf[cursor + 46 + name_len..cursor + 46 + name_len + extra_len];

            if uncompressed_size == 0xFFFF_FFFF
                || compressed_size == 0xFFFF_FFFF
                || local_header_offset == 0xFFFF_FFFF
            {
                let mut ex = 0usize;
                while ex + 4 <= extra.len() {
                    let header_id = u16::from_le_bytes([extra[ex], extra[ex + 1]]);
                    let data_size = u16::from_le_bytes([extra[ex + 2], extra[ex + 3]]) as usize;
                    let data_start = ex + 4;
                    let Some(data_end) = data_start.checked_add(data_size) else {
                        break;
                    };
                    if data_end > extra.len() {
                        break;
                    }
                    if header_id == 0x0001 {
                        let mut field = &extra[data_start..data_end];
                        if uncompressed_size == 0xFFFF_FFFF && field.len() >= 8 {
                            uncompressed_size = u64::from_le_bytes([
                                field[0], field[1], field[2], field[3], field[4], field[5],
                                field[6], field[7],
                            ]);
                            field = &field[8..];
                        }
                        if compressed_size == 0xFFFF_FFFF && field.len() >= 8 {
                            compressed_size = u64::from_le_bytes([
                                field[0], field[1], field[2], field[3], field[4], field[5],
                                field[6], field[7],
                            ]);
                            field = &field[8..];
                        }
                        if local_header_offset == 0xFFFF_FFFF && field.len() >= 8 {
                            local_header_offset = u64::from_le_bytes([
                                field[0], field[1], field[2], field[3], field[4], field[5],
                                field[6], field[7],
                            ]);
                        }
                        break;
                    }
                    ex = data_end;
                }
            }

            entries.push(ZipEntry {
                name,
                flags,
                method,
                compressed_size,
                uncompressed_size,
                local_header_offset,
            });
            cursor = end;
            if total_entries > 0 && (entries.len() as u64) >= total_entries {
                break;
            }
        }

        Ok(Self {
            file,
            file_len,
            entries,
        })
    }

    fn read_entry_bytes(&mut self, target: &str) -> Result<Option<Vec<u8>>, String> {
        let normalized = target.replace('\\', "/");
        let Some(index) = self.entries.iter().position(|e| e.name == normalized) else {
            return Ok(None);
        };
        let flags = self.entries[index].flags;
        let method = self.entries[index].method;
        let compressed_size = self.entries[index].compressed_size;
        let uncompressed_size = self.entries[index].uncompressed_size;
        let local_header_offset = self.entries[index].local_header_offset;

        if flags & 0x0001 != 0 {
            return Err("不支持加密的 ZIP 条目".into());
        }
        if uncompressed_size > MAX_ENTRY_BYTES as u64 {
            return Err("ZIP 条目解压体积超出预览上限".into());
        }
        if local_header_offset.checked_add(30).is_none_or(|end| end > self.file_len) {
            return Err("ZIP 本地文件头越界".into());
        }

        let mut lfh = [0u8; 30];
        self.file
            .seek(SeekFrom::Start(local_header_offset))
            .and_then(|_| self.file.read_exact(&mut lfh))
            .map_err(|error| format!("读取 ZIP 本地文件头失败：{error}"))?;
        if &lfh[0..4] != b"PK\x03\x04" {
            return Err("ZIP 本地文件头损坏".into());
        }
        let local_name_len = u16::from_le_bytes([lfh[26], lfh[27]]) as u64;
        let local_extra_len = u16::from_le_bytes([lfh[28], lfh[29]]) as u64;
        let Some(data_offset) = local_header_offset
            .checked_add(30)
            .and_then(|v| v.checked_add(local_name_len))
            .and_then(|v| v.checked_add(local_extra_len))
        else {
            return Err("ZIP 数据偏移溢出".into());
        };
        if data_offset
            .checked_add(compressed_size)
            .is_none_or(|end| end > self.file_len)
        {
            return Err("ZIP 压缩数据越界".into());
        }

        self.file
            .seek(SeekFrom::Start(data_offset))
            .map_err(|error| format!("定位 ZIP 数据失败：{error}"))?;

        let cap = (MAX_ENTRY_BYTES + 1) as u64;
        let mut out = Vec::with_capacity((uncompressed_size as usize).min(256 * 1024));
        match method {
            0 => {
                (&mut self.file)
                    .take(compressed_size)
                    .take(cap)
                    .read_to_end(&mut out)
                    .map_err(|error| format!("读取 ZIP 条目失败：{error}"))?;
            }
            8 => {
                let limited = (&mut self.file).take(compressed_size);
                DeflateDecoder::new(limited)
                    .take(cap)
                    .read_to_end(&mut out)
                    .map_err(|error| format!("解压 ZIP 条目失败：{error}"))?;
            }
            other => {
                return Err(format!("不支持的 ZIP 压缩方式：{other}"));
            }
        }
        if out.len() > MAX_ENTRY_BYTES {
            return Err("ZIP 条目解压体积超出预览上限".into());
        }
        Ok(Some(out))
    }

    fn read_text(&mut self, name: &str) -> Result<Option<String>, String> {
        Ok(self
            .read_entry_bytes(name)?
            .map(|bytes| String::from_utf8_lossy(&bytes).into_owned()))
    }
}

fn xml_texts(xml: &str, tag: &str) -> Vec<String> {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find(&open) {
        let after = &rest[start + open.len()..];
        let Some(content_at) = after.find('>') else { break };
        let body = &after[content_at + 1..];
        let Some(end) = body.find(&close) else { break };
        let text = decode_entities(body[..end].trim());
        if !text.is_empty() {
            out.push(text);
        }
        rest = &body[end + close.len()..];
    }
    out
}

fn decode_entities(value: &str) -> String {
    value
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

fn column_index(label: &str) -> Option<usize> {
    let mut index = 0usize;
    let mut seen = false;
    for ch in label.chars() {
        if !ch.is_ascii_alphabetic() {
            break;
        }
        seen = true;
        index = index * 26 + (ch.to_ascii_uppercase() as usize - 'A' as usize + 1);
    }
    seen.then_some(index.saturating_sub(1))
}

fn cell_ref(reference: &str) -> Option<(usize, usize)> {
    let col = column_index(reference)?;
    let row: usize = reference.chars().skip_while(|ch| ch.is_ascii_alphabetic()).collect::<String>().parse().ok()?;
    Some((row.saturating_sub(1), col))
}

fn shared_strings(xml: &str) -> Vec<String> {
    xml.split("<si").skip(1).map(|item| xml_texts(item, "t").join("")).collect()
}

fn sheet_rows(xml: &str, strings: &[String]) -> Vec<Vec<String>> {
    let mut grid: Vec<Vec<String>> = Vec::new();
    for cell in xml.split("<c ").skip(1) {
        let reference = cell.find("r=\"").and_then(|at| cell[at + 3..].split('"').next()).unwrap_or("");
        let Some((row, col)) = cell_ref(reference) else { continue };
        if row >= MAX_ROWS || col >= MAX_COLS {
            continue;
        }
        let kind = cell.find("t=\"").and_then(|at| cell[at + 3..].split('"').next()).unwrap_or("");
        let value = if kind == "inlineStr" {
            xml_texts(cell, "t").join("")
        } else {
            let raw = cell.find("<v>").and_then(|at| cell[at + 3..].split("</v>").next()).unwrap_or("").trim().to_string();
            if kind == "s" {
                raw.parse::<usize>().ok().and_then(|index| strings.get(index)).cloned().unwrap_or(raw)
            } else {
                decode_entities(&raw)
            }
        };
        if grid.len() <= row {
            grid.resize(row + 1, Vec::new());
        }
        if grid[row].len() <= col {
            grid[row].resize(col + 1, String::new());
        }
        grid[row][col] = value;
    }
    let width = grid.iter().map(Vec::len).max().unwrap_or(0).min(MAX_COLS);
    for row in &mut grid {
        row.resize(width, String::new());
    }
    grid
}

fn ensure_preview_size(path: &Path) -> Result<(), String> {
    let meta = std::fs::metadata(path).map_err(|error| format!("{}: {error}", path.display()))?;
    if meta.len() > MAX_BYTES {
        return Err("文件超过 32MB，不做预览".into());
    }
    Ok(())
}

fn preview_archive(path: &Path) -> Result<Value, String> {
    ensure_preview_size(path)?;
    let archive = ZipArchive::open(path)?;
    let total = archive.entries.len();
    let entries: Vec<Value> = archive
        .entries
        .into_iter()
        .take(MAX_ENTRIES)
        .map(|entry| json!({ "name": entry.name, "size": entry.uncompressed_size }))
        .collect();
    Ok(json!({ "kind": "archive", "entries": entries, "truncated": total > MAX_ENTRIES }))
}

fn preview_docx(path: &Path) -> Result<Value, String> {
    ensure_preview_size(path)?;
    let mut archive = ZipArchive::open(path)?;
    let xml = archive
        .read_text("word/document.xml")?
        .ok_or("这份 docx 没有正文")?;
    let mut paragraphs = Vec::new();
    for paragraph in xml.split("<w:p").skip(1) {
        let text = xml_texts(paragraph, "w:t").join("");
        if !text.trim().is_empty() {
            paragraphs.push(text);
        }
        if paragraphs.len() >= 400 {
            break;
        }
    }
    Ok(json!({ "kind": "document", "paragraphs": paragraphs }))
}

fn preview_xlsx(path: &Path) -> Result<Value, String> {
    ensure_preview_size(path)?;
    let mut archive = ZipArchive::open(path)?;
    let strings = archive
        .read_text("xl/sharedStrings.xml")?
        .map(|xml| shared_strings(&xml))
        .unwrap_or_default();
    let mut sheets = Vec::new();
    for index in 1..=8 {
        let name = format!("xl/worksheets/sheet{index}.xml");
        let Some(xml) = archive.read_text(&name)? else {
            continue;
        };
        sheets.push(json!({ "name": format!("Sheet {index}"), "rows": sheet_rows(&xml, &strings) }));
    }
    if sheets.is_empty() {
        return Err("这份表格没有工作表".into());
    }
    Ok(json!({ "kind": "sheet", "sheets": sheets }))
}

fn preview_pptx(path: &Path) -> Result<Value, String> {
    ensure_preview_size(path)?;
    let mut archive = ZipArchive::open(path)?;
    let mut slides = Vec::new();
    for index in 1..=40 {
        let name = format!("ppt/slides/slide{index}.xml");
        let Some(xml) = archive.read_text(&name)? else {
            if index > 1 {
                break;
            }
            continue;
        };
        let lines = xml_texts(&xml, "a:t");
        slides.push(json!({ "title": lines.first().cloned().unwrap_or_else(|| format!("幻灯片 {index}")), "lines": lines }));
    }
    Ok(json!({ "kind": "slides", "slides": slides }))
}

fn preview_epub(path: &Path) -> Result<Value, String> {
    ensure_preview_size(path)?;
    let mut archive = ZipArchive::open(path)?;
    let container = archive
        .read_text("META-INF/container.xml")?
        .unwrap_or_default();
    let opf = container
        .split("full-path=\"")
        .nth(1)
        .and_then(|value| value.split('"').next())
        .unwrap_or("OEBPS/content.opf");
    let package = archive.read_text(opf)?.unwrap_or_default();
    let title = xml_texts(&package, "dc:title")
        .into_iter()
        .next()
        .unwrap_or_else(|| "EPUB".into());
    let base = opf.rsplit_once('/').map(|(dir, _)| dir).unwrap_or("");
    let mut chapters = Vec::new();
    for item in package.split("<item ").skip(1).take(12) {
        let href = item.split("href=\"").nth(1).and_then(|value| value.split('"').next()).unwrap_or("");
        let media = item.split("media-type=\"").nth(1).and_then(|value| value.split('"').next()).unwrap_or("");
        if !media.contains("html") && !href.ends_with(".xhtml") && !href.ends_with(".html") {
            continue;
        }
        let joined = if base.is_empty() { href.to_string() } else { format!("{base}/{href}") };
        let html = match archive.read_text(&joined)? {
            Some(text) => text,
            None => match archive.read_text(href)? {
                Some(text) => text,
                None => continue,
            },
        };
        let stripped = html.replace("<script", "<!--").replace("</script>", "-->");
        let capped: String = stripped.chars().take(MAX_TEXT).collect();
        chapters.push(json!({ "title": href, "html": capped }));
        if chapters.len() >= 3 {
            break;
        }
    }
    Ok(json!({ "kind": "epub", "title": title, "chapters": chapters }))
}

fn sqlite_bin() -> String {
    if Path::new("/usr/bin/sqlite3").exists() {
        "/usr/bin/sqlite3".into()
    } else {
        "sqlite3".into()
    }
}

fn sqlite_query(path: &Path, sql: &str) -> Result<String, String> {
    let mut cmd = Command::new(sqlite_bin());
    cmd.arg("-json").arg(path).arg(sql);
    crate::hide_window_console(&mut cmd);
    let output = cmd
        .output()
        .map_err(|error| format!("无法运行 sqlite3：{error}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn ident(name: &str) -> Option<String> {
    if name.is_empty() || !name.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_') {
        return None;
    }
    Some(name.to_string())
}

fn preview_sqlite(path: &Path) -> Result<Value, String> {
    let listed = sqlite_query(path, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name LIMIT 12")?;
    let tables: Vec<Value> = serde_json::from_str(&listed).unwrap_or_default();
    let mut out = Vec::new();
    for table in tables {
        let Some(name) = table.get("name").and_then(Value::as_str).and_then(ident) else { continue };
        let rows_text = sqlite_query(path, &format!("SELECT * FROM \"{name}\" LIMIT {MAX_ROWS}"))?;
        let rows: Vec<Value> = serde_json::from_str(&rows_text).unwrap_or_default();
        out.push(json!({ "name": name, "rows": rows }));
    }
    Ok(json!({ "kind": "sqlite", "tables": out }))
}

fn preview_notebook(path: &Path) -> Result<Value, String> {
    let text = std::fs::read_to_string(path).map_err(|error| error.to_string())?;
    let value: Value = serde_json::from_str(&text).map_err(|error| format!("笔记本不是 JSON：{error}"))?;
    let mut cells = Vec::new();
    for cell in value.get("cells").and_then(Value::as_array).into_iter().flatten().take(40) {
        let kind = cell.get("cell_type").and_then(Value::as_str).unwrap_or("code");
        let source = match cell.get("source") {
            Some(Value::String(text)) => text.clone(),
            Some(Value::Array(parts)) => parts.iter().filter_map(Value::as_str).collect::<String>(),
            _ => String::new(),
        };
        cells.push(json!({ "kind": kind, "source": source.chars().take(8_000).collect::<String>() }));
    }
    Ok(json!({ "kind": "notebook", "cells": cells }))
}

#[tauri::command]
pub fn preview_document(path: String) -> Result<Value, String> {
    let path = Path::new(path.trim());
    if !path.is_file() {
        return Err("文件不存在".into());
    }
    let extension = path.extension().and_then(|value| value.to_str()).unwrap_or("").to_ascii_lowercase();
    match extension.as_str() {
        "zip" | "jar" => preview_archive(path),
        "docx" => preview_docx(path),
        "xlsx" | "xlsm" => preview_xlsx(path),
        "pptx" => preview_pptx(path),
        "epub" => preview_epub(path),
        "sqlite" | "sqlite3" | "db" => preview_sqlite(path),
        "ipynb" => preview_notebook(path),
        _ => Err("这个格式没有预览".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::{cell_ref, column_index, preview_document, xml_texts, ZipArchive, MAX_ENTRY_BYTES};
    use flate2::{write::DeflateEncoder, Compression};
    use std::io::Write;
    use std::path::PathBuf;

    fn build_zip(entries: &[(&str, &[u8], bool)], zip64: bool, lied_uncompressed: Option<u64>) -> Vec<u8> {
        let mut buf = Vec::new();
        let mut cd = Vec::new();

        for (name, raw, deflate) in entries {
            let local_offset = buf.len() as u64;
            let (method, payload): (u16, Vec<u8>) = if *deflate {
                let mut enc = DeflateEncoder::new(Vec::new(), Compression::fast());
                enc.write_all(raw).unwrap();
                (8, enc.finish().unwrap())
            } else {
                (0, raw.to_vec())
            };
            let name_bytes = name.as_bytes();
            let uncompressed_len = lied_uncompressed.unwrap_or(raw.len() as u64);
            let compressed_len = payload.len() as u64;

            // Local file header (with intentional 4-byte local extra field to verify LFH skipping)
            let local_extra = [0x99, 0x99, 0x00, 0x00];
            buf.extend_from_slice(b"PK\x03\x04");
            buf.extend_from_slice(&20u16.to_le_bytes());
            buf.extend_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 flag
            buf.extend_from_slice(&method.to_le_bytes());
            buf.extend_from_slice(&0u16.to_le_bytes());
            buf.extend_from_slice(&0u16.to_le_bytes());
            buf.extend_from_slice(&0u32.to_le_bytes());
            buf.extend_from_slice(&(compressed_len as u32).to_le_bytes());
            buf.extend_from_slice(&(uncompressed_len as u32).to_le_bytes());
            buf.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            buf.extend_from_slice(&(local_extra.len() as u16).to_le_bytes());
            buf.extend_from_slice(name_bytes);
            buf.extend_from_slice(&local_extra);
            buf.extend_from_slice(&payload);

            // Central directory header
            let mut cd_extra = Vec::new();
            if zip64 {
                cd_extra.extend_from_slice(&0x0001u16.to_le_bytes());
                cd_extra.extend_from_slice(&24u16.to_le_bytes());
                cd_extra.extend_from_slice(&uncompressed_len.to_le_bytes());
                cd_extra.extend_from_slice(&compressed_len.to_le_bytes());
                cd_extra.extend_from_slice(&local_offset.to_le_bytes());
            }
            cd.extend_from_slice(b"PK\x01\x02");
            cd.extend_from_slice(&45u16.to_le_bytes());
            cd.extend_from_slice(&45u16.to_le_bytes());
            cd.extend_from_slice(&0x0800u16.to_le_bytes());
            cd.extend_from_slice(&method.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u32.to_le_bytes());
            cd.extend_from_slice(&(if zip64 { u32::MAX } else { compressed_len as u32 }).to_le_bytes());
            cd.extend_from_slice(&(if zip64 { u32::MAX } else { uncompressed_len as u32 }).to_le_bytes());
            cd.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            cd.extend_from_slice(&(cd_extra.len() as u16).to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u32.to_le_bytes());
            cd.extend_from_slice(&(if zip64 { u32::MAX } else { local_offset as u32 }).to_le_bytes());
            cd.extend_from_slice(name_bytes);
            cd.extend_from_slice(&cd_extra);
        }

        let cd_offset = buf.len() as u64;
        let cd_size = cd.len() as u64;
        buf.extend_from_slice(&cd);

        if zip64 {
            let zip64_eocd_offset = buf.len() as u64;
            buf.extend_from_slice(b"PK\x06\x06");
            buf.extend_from_slice(&44u64.to_le_bytes());
            buf.extend_from_slice(&45u16.to_le_bytes());
            buf.extend_from_slice(&45u16.to_le_bytes());
            buf.extend_from_slice(&0u32.to_le_bytes());
            buf.extend_from_slice(&0u32.to_le_bytes());
            buf.extend_from_slice(&(entries.len() as u64).to_le_bytes());
            buf.extend_from_slice(&(entries.len() as u64).to_le_bytes());
            buf.extend_from_slice(&cd_size.to_le_bytes());
            buf.extend_from_slice(&cd_offset.to_le_bytes());

            buf.extend_from_slice(b"PK\x06\x07");
            buf.extend_from_slice(&0u32.to_le_bytes());
            buf.extend_from_slice(&zip64_eocd_offset.to_le_bytes());
            buf.extend_from_slice(&1u32.to_le_bytes());
        }

        let comment = b"Orbit pure-Rust ZIP";
        buf.extend_from_slice(b"PK\x05\x06");
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&(if zip64 { u16::MAX } else { entries.len() as u16 }).to_le_bytes());
        buf.extend_from_slice(&(if zip64 { u16::MAX } else { entries.len() as u16 }).to_le_bytes());
        buf.extend_from_slice(&(if zip64 { u32::MAX } else { cd_size as u32 }).to_le_bytes());
        buf.extend_from_slice(&(if zip64 { u32::MAX } else { cd_offset as u32 }).to_le_bytes());
        buf.extend_from_slice(&(comment.len() as u16).to_le_bytes());
        buf.extend_from_slice(comment);
        buf
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "orbit-preview-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn reads_a_cell_reference() {
        assert_eq!(column_index("AA"), Some(26));
        assert_eq!(cell_ref("B2"), Some((1, 1)));
    }

    #[test]
    fn pulls_text_nodes() {
        let xml = r#"<w:t>你好</w:t><w:t xml:space="preserve"> 世界</w:t>"#;
        assert_eq!(xml_texts(xml, "w:t"), vec!["你好".to_string(), "世界".to_string()]);
    }

    #[test]
    fn previews_docx_xlsx_pptx_epub_and_zip_without_external_unzip() {
        let dir = temp_dir("formats");

        // .docx (deflated)
        let docx_path = dir.join("sample.docx");
        let docx_bytes = build_zip(
            &[(
                "word/document.xml",
                b"<w:document><w:body><w:p><w:r><w:t>\xE4\xBD\xA0\xE5\xA5\xBD Orbit</w:t></w:r></w:p></w:body></w:document>",
                true,
            )],
            false,
            None,
        );
        std::fs::write(&docx_path, docx_bytes).unwrap();
        let docx = preview_document(docx_path.to_string_lossy().into_owned()).unwrap();
        assert_eq!(docx["kind"], "document");
        assert_eq!(docx["paragraphs"][0], "你好 Orbit");

        // .xlsx (stored + deflated)
        let xlsx_path = dir.join("sample.xlsx");
        let xlsx_bytes = build_zip(
            &[
                (
                    "xl/sharedStrings.xml",
                    b"<sst><si><t>Revenue</t></si></sst>",
                    false,
                ),
                (
                    "xl/worksheets/sheet1.xml",
                    b"<worksheet><sheetData><row r=\"1\"><c r=\"A1\" t=\"s\"><v>0</v></c><c r=\"B1\"><v>42</v></c></row></sheetData></worksheet>",
                    true,
                ),
            ],
            false,
            None,
        );
        std::fs::write(&xlsx_path, xlsx_bytes).unwrap();
        let xlsx = preview_document(xlsx_path.to_string_lossy().into_owned()).unwrap();
        assert_eq!(xlsx["kind"], "sheet");
        assert_eq!(xlsx["sheets"][0]["rows"][0][0], "Revenue");
        assert_eq!(xlsx["sheets"][0]["rows"][0][1], "42");

        // .pptx
        let pptx_path = dir.join("sample.pptx");
        let pptx_bytes = build_zip(
            &[(
                "ppt/slides/slide1.xml",
                b"<p:sld><a:t>Windows Launch</a:t><a:t>Zero unzip binary</a:t></p:sld>",
                true,
            )],
            false,
            None,
        );
        std::fs::write(&pptx_path, pptx_bytes).unwrap();
        let pptx = preview_document(pptx_path.to_string_lossy().into_owned()).unwrap();
        assert_eq!(pptx["kind"], "slides");
        assert_eq!(pptx["slides"][0]["title"], "Windows Launch");

        // .epub
        let epub_path = dir.join("sample.epub");
        let epub_bytes = build_zip(
            &[
                (
                    "META-INF/container.xml",
                    b"<container><rootfiles><rootfile full-path=\"OEBPS/content.opf\"/></rootfiles></container>",
                    false,
                ),
                (
                    "OEBPS/content.opf",
                    b"<package><metadata><dc:title>Orbit Guide</dc:title></metadata><manifest><item id=\"c1\" href=\"chap1.xhtml\" media-type=\"application/xhtml+xml\"/></manifest></package>",
                    true,
                ),
                (
                    "OEBPS/chap1.xhtml",
                    b"<html><body><h1>Chapter 1</h1><script>evil()</script></body></html>",
                    true,
                ),
            ],
            false,
            None,
        );
        std::fs::write(&epub_path, epub_bytes).unwrap();
        let epub = preview_document(epub_path.to_string_lossy().into_owned()).unwrap();
        assert_eq!(epub["kind"], "epub");
        assert_eq!(epub["title"], "Orbit Guide");
        assert!(epub["chapters"][0]["html"]
            .as_str()
            .unwrap()
            .contains("Chapter 1"));

        // .zip (ZIP64 + UTF-8 entry names)
        let zip_path = dir.join("sample.zip");
        let zip_bytes = build_zip(
            &[
                ("文档/说明.md", "中文内容".as_bytes(), false),
                ("src/main.rs", b"fn main() {}", true),
            ],
            true,
            None,
        );
        std::fs::write(&zip_path, zip_bytes).unwrap();
        let zip_val = preview_document(zip_path.to_string_lossy().into_owned()).unwrap();
        assert_eq!(zip_val["kind"], "archive");
        assert_eq!(zip_val["entries"][0]["name"], "文档/说明.md");
        assert_eq!(zip_val["entries"][0]["size"], 12);
        let mut arch = ZipArchive::open(&zip_path).unwrap();
        assert_eq!(arch.read_text("文档/说明.md").unwrap().as_deref(), Some("中文内容"));

        // Zip bomb refusal (deflate stream expanding past MAX_ENTRY_BYTES even if header lies)
        let bomb_path = dir.join("bomb.docx");
        let oversized = vec![b'A'; MAX_ENTRY_BYTES + 1024];
        let bomb_bytes = build_zip(&[("word/document.xml", &oversized, true)], false, Some(64));
        std::fs::write(&bomb_path, bomb_bytes).unwrap();
        assert!(preview_document(bomb_path.to_string_lossy().into_owned()).is_err());

        let _ = std::fs::remove_dir_all(dir);
    }
}
