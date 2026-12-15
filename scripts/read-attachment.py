#!/usr/bin/env python3
"""Read a bounded section of a local attachment. Never modify the original."""
import json
import os
import sys
import zipfile
from pathlib import Path
from attachment_formats import (
    archive_read, check_members, legacy_office, pixels, read_image, read_media,
)

path, offset, limit, page, render, *extra = sys.argv[1:]
offset, limit, page = int(offset), min(int(limit), 20000), int(page)
options = json.loads(extra[0]) if extra else {}
options["render"] = render == "1"


def pdf(filename):
    if options["render"]:
        import fitz
        with fitz.open(filename) as document:
            if page < 1 or page > len(document):
                raise ValueError("PDF 页码超出范围")
            rect = document[page-1].rect
            scale = min(1.5, 1600/max(rect.width, rect.height, 1))
            data = document[page-1].get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False).tobytes("png")
            return {**pixels(data), "page": page, "pages": len(document)}
    try:
        from pypdf import PdfReader
        document = PdfReader(filename)
        count = len(document.pages)
        get_text = lambda n: document.pages[n].extract_text()
    except ImportError:
        import fitz
        document = fitz.open(filename)
        count = len(document)
        get_text = lambda n: document[n].get_text()
    if page > count:
        raise ValueError("PDF 页码超出范围")
    selected = [page-1] if page else range(count)
    parts = []
    for index in selected:
        parts.append("[第 %d 页]\n%s" % (index+1, get_text(index) or "（此页无可提取文字，可用 render=true 查看页面）"))
        if sum(map(len, parts)) > offset + limit:
            break
    return {"text": "\n\n".join(parts), "pages": count, "page": page or None}


def open_document(archive):
    from xml.etree import ElementTree
    import io
    data = archive.read("content.xml")
    if b"<!DOCTYPE" in data or b"<!ENTITY" in data:
        raise ValueError("不支持包含实体声明的文档")
    parts = []
    length = 0
    for _, node in ElementTree.iterparse(io.BytesIO(data), events=("end",)):
        if node.tag.rsplit("}", 1)[-1] in ("p", "h"):
            part = "".join(node.itertext())
            parts.append(part)
            length += len(part)+1
            node.clear()
            if length > offset+limit:
                break
    return {"text": "\n".join(parts)}


def office(filename, extension):
    with zipfile.ZipFile(filename) as archive:
        check_members(archive.infolist())
        if extension in (".odt", ".ods"):
            return open_document(archive)
    parts = []
    if extension == ".docx":
        from docx import Document
        document = Document(filename)
        parts = [paragraph.text for paragraph in document.paragraphs]
        for table in document.tables:
            parts.append("[表格]\n" + "\n".join("\t".join(cell.text for cell in row.cells) for row in table.rows))
    elif extension == ".pptx":
        from pptx import Presentation
        document = Presentation(filename)
        for index, slide in enumerate(document.slides):
            if page and index+1 != page:
                continue
            text = []
            for shape in slide.shapes:
                if shape.has_text_frame:
                    text.append(shape.text)
                if shape.has_table:
                    text.extend("\t".join(cell.text for cell in row.cells) for row in shape.table.rows)
            parts.append("[幻灯片 %d]\n%s" % (index+1, "\n".join(text)))
    elif extension == ".xlsx":
        from openpyxl import load_workbook
        document = load_workbook(filename, read_only=True, data_only=False)
        length = 0
        for sheet in document:
            parts.append("[工作表 %s]" % sheet.title)
            for index, row in enumerate(sheet.iter_rows(values_only=True)):
                line = "[行 %d] %s" % (index+1, "\t".join("" if v is None else str(v) for v in row))
                parts.append(line)
                length += len(line)+1
                if length > offset+limit:
                    break
            if length > offset+limit:
                break
        document.close()
    return {"text": "\n\n".join(parts), "page": page or None}


def read(filename):
    extension = os.path.splitext(filename)[1].lower()
    if extension == ".pdf":
        return pdf(filename)
    if extension in (".docx", ".pptx", ".xlsx", ".ods", ".odt"):
        return office(filename, extension)
    if extension in (".doc", ".xls", ".ppt"):
        return legacy_office(filename, read)
    if extension == ".rtf":
        from striprtf.striprtf import rtf_to_text
        return {"text": rtf_to_text(Path(filename).read_text(encoding="latin1"))}
    if extension in (".mp3", ".wav", ".m4a", ".mp4", ".mov", ".webm"):
        return read_media(filename, options)
    if extension in (".heic", ".heif", ".avif", ".png", ".gif", ".webp", ".jpg", ".jpeg"):
        if not options.get("supportsImages"):
            raise ValueError("当前模型不支持图片输入")
        return read_image(filename, options.get("thumbnail"))
    text = Path(filename).read_text(encoding="utf-8-sig")
    if "\0" in text:
        raise ValueError("不支持读取此二进制文件")
    if extension == ".ipynb":
        notebook = json.loads(text)
        cells = notebook.get("cells") if isinstance(notebook, dict) else None
        if not isinstance(cells, list):
            raise ValueError("IPYNB 缺少单元列表")
        number = page or 1
        if not cells:
            return {"text": "", "page": 1, "pages": 0}
        if not 1 <= number <= len(cells):
            raise ValueError("笔记本单元序号超出范围")
        cell = cells[number - 1]
        if not isinstance(cell, dict) or not isinstance(cell.get("cell_type"), str):
            raise ValueError("笔记本单元格式错误")
        source = cell.get("source")
        if isinstance(source, list) and all(isinstance(line, str) for line in source):
            source = "".join(source)
        if not isinstance(source, str):
            raise ValueError("笔记本单元格式错误")
        return {"text": source, "page": number, "pages": len(cells), "cellType": cell["cell_type"]}
    return {"text": text}


try:
    if path.lower().endswith((".zip", ".tgz", ".tar.gz")):
        result = archive_read(path, options.get("entry"), read, options.get("entryStart", 0))
    else:
        result = read(path)
    if "text" in result:
        text = result["text"]
        result.update(text=text[offset:offset+limit], offset=offset,
                      nextOffset=offset+limit if offset+limit < len(text) else None)
    print(json.dumps(result, ensure_ascii=False))
except Exception as error:
    if isinstance(error, ImportError):
        reason = "缺少本机解析依赖 " + str(error.name)
    elif isinstance(error, ValueError) and not isinstance(error, UnicodeError):
        reason = str(error)[:240]
    else:
        reason = "文件损坏、格式不匹配或本机解析工具不可用"
    print(json.dumps({"error": "附件读取失败：" + reason + "。原文件已保留。"}, ensure_ascii=False))
    sys.exit(1)
