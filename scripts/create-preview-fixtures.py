from __future__ import annotations

import math
import struct
import wave
from pathlib import Path

from docx import Document
from openpyxl import Workbook
from pptx import Presentation
from reportlab.lib.pagesizes import A4
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.pdfgen.canvas import Canvas


ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "dist" / "file-preview-fixtures"
TITLE = "Relay 文件预览测试"


def write_markdown() -> None:
    (OUTPUT / f"{TITLE}.md").write_text(
        f"# {TITLE}\n\n"
        "这是用于验证 Markdown 预览的中文内容。\n\n"
        "| 项目 | 状态 |\n| --- | --- |\n| 标题 | 正常显示 |\n| 表格 | 正常显示 |\n\n"
        "```ts\nconst preview = true;\nconsole.log('Relay 文件预览测试');\n```\n",
        encoding="utf-8",
    )


def write_text() -> None:
    (OUTPUT / f"{TITLE}.txt").write_text(
        f"{TITLE}\n\n纯文本预览内容。\n第二行用于确认换行显示。\n",
        encoding="utf-8",
    )


def write_pdf() -> None:
    pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))
    canvas = Canvas(str(OUTPUT / f"{TITLE}.pdf"), pagesize=A4)
    canvas.setTitle(TITLE)
    canvas.setFont("STSong-Light", 20)
    canvas.drawString(72, 770, TITLE)
    canvas.setFont("STSong-Light", 13)
    canvas.drawString(72, 735, "PDF 第 1 页：用于验证中文渲染与第一页预览。")
    canvas.drawString(72, 710, "请使用下一页按钮查看第 2 页。")
    canvas.showPage()
    canvas.setFont("STSong-Light", 20)
    canvas.drawString(72, 770, TITLE)
    canvas.setFont("STSong-Light", 13)
    canvas.drawString(72, 735, "PDF 第 2 页：下一页预览验证完成。")
    canvas.drawString(72, 710, "两页都包含清晰的中文测试文字。")
    canvas.save()


def write_docx() -> None:
    document = Document()
    document.add_heading(TITLE, level=1)
    document.add_paragraph("用于验证 DOCX 的中文标题、正文和表格预览。")
    table = document.add_table(rows=2, cols=2)
    table.cell(0, 0).text = "项目"
    table.cell(0, 1).text = "结果"
    table.cell(1, 0).text = "文档预览"
    table.cell(1, 1).text = "正常"
    document.save(OUTPUT / f"{TITLE}.docx")


def write_xlsx() -> None:
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "预览测试"
    sheet.append([TITLE, "状态"])
    sheet.append(["中文单元格", "正常显示"])
    sheet.append(["表格内容", "可滚动查看"])
    sheet.column_dimensions["A"].width = 28
    sheet.column_dimensions["B"].width = 18
    workbook.save(OUTPUT / f"{TITLE}.xlsx")


def write_pptx() -> None:
    presentation = Presentation()
    slide = presentation.slides.add_slide(presentation.slide_layouts[0])
    slide.shapes.title.text = TITLE
    slide.placeholders[1].text = "用于验证 PPTX 的首屏预览"
    presentation.save(OUTPUT / f"{TITLE}.pptx")


def write_html() -> None:
    (OUTPUT / f"{TITLE}.html").write_text(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>"
        f"{TITLE}</title></head><body><h1>{TITLE}</h1><p>静态 HTML 标题预览。</p></body></html>",
        encoding="utf-8",
    )


def write_wav() -> None:
    sample_rate = 44_100
    duration_seconds = 1
    with wave.open(str(OUTPUT / f"{TITLE}.wav"), "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(sample_rate)
        for index in range(sample_rate * duration_seconds):
            sample = int(8_000 * math.sin(2 * math.pi * 440 * index / sample_rate))
            audio.writeframesraw(struct.pack("<h", sample))


def main() -> None:
    OUTPUT.mkdir(parents=True, exist_ok=True)
    write_markdown()
    write_text()
    write_pdf()
    write_docx()
    write_xlsx()
    write_pptx()
    write_html()
    write_wav()


if __name__ == "__main__":
    main()
