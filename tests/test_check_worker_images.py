"""
检查子进程不受 Pillow 影响：表格内图片的处理与未安装 Pillow 时一致
"""

import json
import os
import subprocess
import sys
import zipfile

import openpyxl
from openpyxl.drawing.image import Image as SheetImage
from PIL import Image

WORKER = os.path.join(os.path.dirname(__file__), '..', 'backend', 'check_worker.py')


def test_worker_does_not_load_sheet_images(tmp_path):
    Image.new('RGB', (20, 20)).save(tmp_path / 'i.png')
    wb = openpyxl.Workbook()
    wb.active['A1'] = '測試'
    wb.active.add_image(SheetImage(str(tmp_path / 'i.png')), 'C3')
    wb.save(tmp_path / 'in.xlsx')
    (tmp_path / 'job.json').write_text(json.dumps({
        'input': str(tmp_path / 'in.xlsx'), 'output': str(tmp_path / 'out.xlsx'),
        'err_dict': {'err': {}, 'warn': {}, 'repeat': [], 'transhint': {}},
        'term_dict': {'version': '', 'words': {}},
        'config': {'mode': 'common', 'inputCol': 'A', 'outputCol1': 'D', 'outputCol2': 'E'},
    }), encoding='utf-8')

    result = subprocess.run([sys.executable, WORKER, str(tmp_path / 'job.json')], capture_output=True, text=True)

    assert result.returncode == 0, result.stdout + result.stderr
    names = zipfile.ZipFile(tmp_path / 'out.xlsx').namelist()
    assert not [n for n in names if 'media' in n]
