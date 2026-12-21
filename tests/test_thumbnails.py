"""
缩略图生成测试
运行：在项目根目录执行 backend/venv/bin/python -m pytest tests
"""

import os
import sys

import pytest
from PIL import Image

BACKEND = os.path.join(os.path.dirname(__file__), '..', 'backend')
sys.path.insert(0, BACKEND)

import app as app_module  # noqa: E402
from thumbnails import THUMB_WIDTH, ensure_thumbnail  # noqa: E402


def make_image(path, size=(1920, 1080), mode='RGB', color=0):
    Image.new(mode, size, color).save(path)


def thumb_path(tmp_path, name):
    return tmp_path / 'thumbs' / f'{name}.webp'


@pytest.mark.parametrize('name,mode', [('a.jpg', 'RGB'), ('b.png', 'RGBA'), ('c.png', 'P'), ('中文 圖.png', 'L')])
def test_generates_readable_small_image(tmp_path, name, mode):
    make_image(tmp_path / name, mode=mode)
    result = ensure_thumbnail(str(tmp_path), name)
    target = thumb_path(tmp_path, name)
    assert result['file'] == target.name
    assert target.stat().st_mode & 0o777 == 0o644
    with Image.open(target) as im:
        assert im.size == (THUMB_WIDTH, 495)
    assert [p.name for p in target.parent.iterdir()] == [target.name]


def test_small_image_is_not_enlarged(tmp_path):
    make_image(tmp_path / 'a.png', size=(300, 100))
    ensure_thumbnail(str(tmp_path), 'a.png')
    with Image.open(thumb_path(tmp_path, 'a.png')) as im:
        assert im.size == (300, 100)


def test_reused_until_source_changes(tmp_path):
    make_image(tmp_path / 'a.png')
    first = ensure_thumbnail(str(tmp_path), 'a.png')
    inode = thumb_path(tmp_path, 'a.png').stat().st_ino
    assert ensure_thumbnail(str(tmp_path), 'a.png') == first
    assert thumb_path(tmp_path, 'a.png').stat().st_ino == inode
    make_image(tmp_path / 'a.png', size=(1000, 1000))
    os.utime(tmp_path / 'a.png', (1, 1))  # 换成修改时间更旧的图片
    assert ensure_thumbnail(str(tmp_path), 'a.png')['version'] != first['version']
    with Image.open(thumb_path(tmp_path, 'a.png')) as im:
        assert im.size == (THUMB_WIDTH, THUMB_WIDTH)


@pytest.mark.parametrize('name', ['../a.png', '/etc/passwd', '..', '', ['a'], 'missing.png'])
def test_rejects_bad_names(tmp_path, name):
    with pytest.raises((OSError, ValueError)):
        ensure_thumbnail(str(tmp_path), name)


def test_api_falls_back_when_image_is_broken(tmp_path, monkeypatch):
    (tmp_path / 'bad.png').write_text('not an image')
    make_image(tmp_path / 'ok.png')
    monkeypatch.setattr(app_module, 'IMG_FOLDER', str(tmp_path))
    monkeypatch.setattr(app_module, 'PROJECTS', {
        'bad': {'bgImage': 'bad.png'}, 'ok': {'bgImage': 'ok.png'}, 'none': {}})
    response = app_module.app.test_client().get('/api/projects')
    projects = response.get_json()['projects']
    assert response.status_code == 200
    assert projects['bad']['thumbnail'] is None
    assert projects['none']['thumbnail'] is None
    assert projects['ok']['thumbnail']['file'] == 'ok.png.webp'
