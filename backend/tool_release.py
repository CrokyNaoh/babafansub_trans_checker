"""
本機翻譯工具（單個 HTML 文件）的版本發佈。

- 部署時把打包好的工具放到 data/tool_release/pending.html（不入庫），它是「待發佈」的版本。
- 管理頁（需要密碼）上看得到待發佈和已發佈的版本號；點「發佈」才把待發佈的那一份變成已發佈的。
- 組員的工具帶「項目 + 項目密鑰」來問最新版本號、下載已發佈的那一份；沒發佈之前它們什麼都看不到。
- 另有一個「最低可用版本」，平時是空的：填了之後，比它舊的工具會要求使用者必須更新。
- 更新紀錄（每個版本改了什麼）放在 data/tool_release/changelog.json，工具打開「更新紀錄」時來取；只給已發佈的版本及更早的。

版本號不另外登記：直接從 HTML 開頭的 <meta name="babacat-version" content="1.0|2026-12-30"> 讀，
所以傳上來的是哪一版、發佈出去的是哪一版，都以文件本身為準，不會和登記的數字對不上。
"""

import hashlib
import html
import json
import os
import re
import shutil
import threading

FOLDER = 'tool_release'
PENDING = 'pending.html'
PUBLISHED = 'published.html'
STATE = 'state.json'
CHANGELOG = 'changelog.json'
CHANGELOG_BYTES = 200 * 1024   # 更新紀錄：每版幾句話，遠到不了這個大小
CHANGELOG_VERSIONS = 300
CHANGELOG_LINES = 30
CHANGELOG_LINE_CHARS = 300
MAX_BYTES = 5 * 1024 * 1024   # 工具目前約 300KB；超過這個大小的肯定不是它
HEAD_BYTES = 8192             # 版本號寫在文件開頭，只讀這麼多來找

# 只認半角數字（Python 的 \d 也認全形數字，工具那邊的 JS 不認：填了全形的會「設了卻不生效」）
_VERSION_RE = re.compile(r'^[0-9]{1,4}\.[0-9]{1,4}$')
_META_VERSION = re.compile(r'<meta name="babacat-version" content="([0-9]{1,4}\.[0-9]{1,4})\|([0-9]{4}-[0-9]{2}-[0-9]{2})">')
_DATE_RE = re.compile(r'^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
_META_NOTES = re.compile(r'<meta name="babacat-notes" content="([^"<>]{0,1200})">')
_lock = threading.Lock()


class Rejected(Exception):
    """做不了：message 是可以直接給管理頁看的原因"""


def _dir(data_folder):
    return os.path.join(data_folder, FOLDER)


def _describe(path):
    """
    讀出一份工具文件是哪一版；文件不存在、太大、認不出版本號、不完整都返回 None。
    不完整：文件結尾不是 </html>（傳到一半、傳輸中斷的文件開頭是好的，光看開頭會把壞文件當成可以發佈）。
    sha 是整個文件的指紋：管理頁確認發佈時帶上它，保證發佈出去的就是當時看到的那一份
    """
    try:
        size = os.path.getsize(path)
        if size <= 0 or size > MAX_BYTES:
            return None
        with open(path, 'rb') as f:
            data = f.read(MAX_BYTES + 1)
    except OSError:
        return None
    if len(data) > MAX_BYTES or not data.rstrip().endswith(b'</html>'):
        return None
    head = data[:HEAD_BYTES].decode('utf-8', errors='replace')
    found = _META_VERSION.search(head)
    if not found:
        return None
    notes = _META_NOTES.search(head)
    return {
        'version': found.group(1),
        'date': found.group(2),
        'notes': html.unescape(notes.group(1))[:200] if notes else '',
        'size': len(data),
        'sha': hashlib.sha256(data).hexdigest(),
    }


def _read_state(data_folder):
    """返回 (最低可用版本, 狀態文件是否壞了)。文件不存在是「沒設」；存在卻讀不懂是壞了，按沒設處理但要讓管理頁知道"""
    try:
        with open(os.path.join(_dir(data_folder), STATE), 'r', encoding='utf-8') as f:
            value = json.load(f).get('min', '')
    except FileNotFoundError:
        return '', False
    except (OSError, ValueError, AttributeError):
        return '', True
    if value == '':
        return '', False
    if isinstance(value, str) and _VERSION_RE.fullmatch(value):
        return value, False
    return '', True


def _read_min(data_folder):
    return _read_state(data_folder)[0]


def version_key(version):
    """'1.10' → (1, 10)，用來比新舊；不是版本號返回 None"""
    if not isinstance(version, str) or not _VERSION_RE.fullmatch(version):
        return None
    major, minor = version.split('.')
    return int(major), int(minor)


def admin_info(data_folder):
    """管理頁看的：待發佈的、已發佈的、最低可用版本"""
    folder = _dir(data_folder)
    return {
        'pending': _describe(os.path.join(folder, PENDING)),
        'published': _describe(os.path.join(folder, PUBLISHED)),
        'min': _read_min(data_folder),
        # 記著最低可用版本的文件壞了（斷電、磁盤問題）：強制更新此時不生效，要在管理頁上重新保存一次
        'stateBroken': _read_state(data_folder)[1],
    }


def public_info(data_folder):
    """組員的工具看的：只有已發佈的那一版。還沒發佈過時 latest 是空的"""
    published = _describe(os.path.join(_dir(data_folder), PUBLISHED))
    minimum = _read_min(data_folder)
    if not published:
        return {'latest': '', 'date': '', 'notes': '', 'min': ''}
    # 最低可用版本不能比已發佈的還新：那樣所有人都會被要求更新，卻下載不到夠新的版本
    if minimum and version_key(minimum) > version_key(published['version']):
        minimum = ''
    return {'latest': published['version'], 'date': published['date'], 'notes': published['notes'], 'min': minimum}


def _changelog_entry(raw):
    """一個版本的更新紀錄；格式不對返回 None"""
    if not isinstance(raw, dict) or version_key(raw.get('version')) is None:
        return None
    date, notes = raw.get('date', ''), raw.get('notes')
    if not isinstance(date, str) or (date and not _DATE_RE.fullmatch(date)):
        return None
    if not isinstance(notes, list) or not notes or len(notes) > CHANGELOG_LINES:
        return None
    if not all(isinstance(line, str) and line.strip() and len(line) <= CHANGELOG_LINE_CHARS for line in notes):
        return None
    try:
        ''.join(notes).encode('utf-8')   # 帶半個代理字符的文字發不出去，整個接口會出錯：這一條不要
    except UnicodeEncodeError:
        return None
    return {'version': raw['version'], 'date': date, 'notes': [line.strip() for line in notes]}


def public_changelog(data_folder):
    """
    組員的工具看的更新紀錄：data/tool_release/changelog.json（部署時和工具一起傳上來，不入庫的運行數據）。
    只給「不比已發佈的版本新」的那些：還沒發佈的版本寫了什麼，組員看不到。新的在前。
    文件沒有、讀不懂、太大時返回空的；其中格式不對的條目跳過。latest 是已發佈的版本號（工具據此決定要不要給「更新」按鈕）
    """
    published = _describe(os.path.join(_dir(data_folder), PUBLISHED))
    if not published:
        return {'latest': '', 'items': []}
    empty = {'latest': published['version'], 'items': []}
    path = os.path.join(_dir(data_folder), CHANGELOG)
    try:
        if os.path.getsize(path) > CHANGELOG_BYTES:
            return empty
        with open(path, 'r', encoding='utf-8') as f:
            raw = json.load(f)
    except (OSError, ValueError, RecursionError):   # 讀不了、不是 JSON、不是 UTF-8、嵌套深得離譜
        return empty
    rows = raw.get('items') if isinstance(raw, dict) else None
    if not isinstance(rows, list):
        return empty
    limit = version_key(published['version'])
    items = {}
    for row in rows[:CHANGELOG_VERSIONS]:
        entry = _changelog_entry(row)
        if entry and version_key(entry['version']) <= limit:
            items.setdefault(version_key(entry['version']), entry)   # 同一個版本寫了兩次的（1.2 和 1.02 也算同一個），只要前面那個
    return {'latest': published['version'], 'items': [items[k] for k in sorted(items, reverse=True)]}


def published_path(data_folder):
    """已發佈的那一份文件的路徑；沒有或認不出版本時返回 None"""
    path = os.path.join(_dir(data_folder), PUBLISHED)
    return path if _describe(path) else None


def publish(data_folder, version, sha):
    """
    把待發佈的那一份變成已發佈的。version、sha 是管理頁上看到的待發佈版本號和文件指紋。
    先把待發佈的文件複製成一份臨時文件，所有檢查都對這份臨時文件做，通過了才換上去：
    這樣檢查的和發佈出去的一定是同一份內容，複製期間原文件被換掉、傳到一半也不會發佈出去。
    管理頁上看到的和文件對不上（點按鈕之後文件被換過）就拒絕，不能發佈一個沒看過的版本
    """
    folder = _dir(data_folder)
    pending = os.path.join(folder, PENDING)
    tmp = os.path.join(folder, PUBLISHED + '.tmp')
    with _lock:
        try:
            shutil.copyfile(pending, tmp)
        except FileNotFoundError:
            raise Rejected('沒有待發佈的版本')
        try:
            info = _describe(tmp)
            if not info:
                raise Rejected('沒有待發佈的版本（文件不完整或認不出版本號）')
            if info['version'] != version or info['sha'] != sha:
                raise Rejected('待發佈的文件已經換過（現在是 ' + info['version'] + '），請刷新後再確認')
            current = _describe(os.path.join(folder, PUBLISHED))
            if current and version_key(info['version']) < version_key(current['version']):
                raise Rejected('待發佈的 ' + info['version'] + ' 比已發佈的 ' + current['version'] + ' 還舊')
            os.replace(tmp, os.path.join(folder, PUBLISHED))
        finally:
            if os.path.exists(tmp):
                os.remove(tmp)
    return info


def set_min(data_folder, version):
    """設最低可用版本；空字符串是取消。不能比已發佈的版本新"""
    if version != '' and version_key(version) is None:
        raise Rejected('版本號要寫成 1.0 這樣的兩段數字')
    folder = _dir(data_folder)
    with _lock:
        if version:
            current = _describe(os.path.join(folder, PUBLISHED))
            if not current:
                raise Rejected('還沒有發佈過任何版本，不能設最低可用版本')
            if version_key(version) > version_key(current['version']):
                raise Rejected('最低可用版本不能比已發佈的 ' + current['version'] + ' 還新')
        os.makedirs(folder, exist_ok=True)
        tmp = os.path.join(folder, STATE + '.tmp')
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump({'min': version}, f)
            f.flush()
            os.fsync(f.fileno())   # 斷電後不能悄悄變回「沒設」
        os.replace(tmp, os.path.join(folder, STATE))
    return version
