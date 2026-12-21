"""
项目背景图的缩略图：管理页卡片使用，避免为 96px 高的横幅下载整张原图
"""

import os
import tempfile
import threading

from PIL import Image, ImageOps

THUMB_DIR_NAME = 'thumbs'
# 卡片宽约 440px，按 2 倍屏准备
THUMB_WIDTH = 880
THUMB_QUALITY = 80

# 同一时间只生成一张，避免多个请求重复解码大图占用内存
_generate_lock = threading.Lock()


def _write_thumbnail(source, target):
    os.makedirs(os.path.dirname(target), exist_ok=True)
    with Image.open(source) as original:
        # JPEG 可直接按较小尺寸解码，省内存
        original.draft('RGB', (THUMB_WIDTH, THUMB_WIDTH))
        image = ImageOps.exif_transpose(original)
        if image.mode not in ('RGB', 'RGBA'):
            image = image.convert('RGBA')
        if image.width > THUMB_WIDTH:
            height = max(1, round(image.height * THUMB_WIDTH / image.width))
            image = image.resize((THUMB_WIDTH, height), Image.Resampling.LANCZOS)

    fd, tmp_path = tempfile.mkstemp(dir=os.path.dirname(target), suffix='.tmp')
    try:
        with os.fdopen(fd, 'wb') as f:
            image.save(f, 'WEBP', quality=THUMB_QUALITY)
        os.chmod(tmp_path, 0o644)  # nginx 以其他用户身份读取
        os.replace(tmp_path, target)
    except BaseException:
        os.unlink(tmp_path)
        raise


def ensure_thumbnail(img_dir, filename):
    """
    返回缩略图文件名和版本号，没有缩略图或原图更新后会重新生成。

    Raises:
        OSError, ValueError: 文件名不合法、原图不存在或无法解析
    """
    if not isinstance(filename, str) or filename != os.path.basename(filename) or filename in ('', '.', '..'):
        raise ValueError(f'图片文件名不合法: {filename!r}')
    source = os.path.join(img_dir, filename)
    target = os.path.join(img_dir, THUMB_DIR_NAME, f'{filename}.webp')
    version = os.stat(source).st_mtime_ns
    # 把原图的修改时间写到缩略图上，两者相同即为最新（换成更旧的图片也能识别）
    with _generate_lock:
        if not os.path.exists(target) or os.stat(target).st_mtime_ns != version:
            _write_thumbnail(source, target)
            os.utime(target, ns=(version, version))
    return {'file': f'{filename}.webp', 'version': str(version)}
