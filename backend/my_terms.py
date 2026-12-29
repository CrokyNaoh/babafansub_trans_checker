"""
組員在本機翻譯工具裡自己登記的術語（「自定義術語」）。

- 工具用「項目 + 項目密鑰」提交：新增、改譯名、刪除自己登記的。
- 管理頁（需要密碼）裡查看、批量刪除、導出。
- 這裡只是收集，不改統一術語表：統一術語仍由負責人在本地整理後上傳。
  每一條的狀態是拿它和目前的統一術語表比出來的，不另外保存。

每個項目一個文件：data/myterms_<項目ID>.json（不入庫）。
"""

import csv
import io
import json
import os
import re
import threading
import time

MAX_ITEMS_PER_REQUEST = 50
MAX_ITEMS_PER_PROJECT = 3000
MAX_BODY_BYTES = 64 * 1024
MAX_JA = 60
MAX_ZH = 60
MAX_BY = 20
MAX_SRC = 200
# 每個項目每分鐘最多接受這麼多次提交（工具正常使用遠低於此，防止有人拿著密鑰灌數據）
RATE_LIMIT = 30
RATE_WINDOW = 60

_ID_RE = re.compile(r'^[0-9a-z]{6,40}$')
_PROJECT_RE = re.compile(r'^[0-9A-Za-z_-]{1,64}$')

_lock = threading.Lock()
_recent = {}   # 項目 ID → 最近幾次提交的時間


class Rejected(Exception):
    """提交的內容不合要求。status 是要返回的狀態碼"""

    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def _path(data_folder, project_id):
    if not isinstance(project_id, str) or not _PROJECT_RE.fullmatch(project_id):
        raise Rejected('bad project')
    return os.path.join(data_folder, f'myterms_{project_id}.json')


def _load(path):
    """讀出全部登記。文件不存在是空的；文件存在但內容不對就拋錯，絕不當成空的（否則下一次保存會把原有的登記全部蓋掉）"""
    try:
        with open(path, 'r', encoding='utf-8') as f:
            data = json.load(f)
    except FileNotFoundError:
        return {}
    items = data.get('items') if isinstance(data, dict) else None
    if not isinstance(items, dict):
        raise ValueError('myterms file has an unexpected structure')
    # 個別條目壞了就略過那一條，其他的照常
    return {uid: entry for uid, entry in items.items() if isinstance(entry, dict)}


def _save(path, items):
    # 先寫臨時文件再換名：寫到一半斷電也不會留下半個文件
    tmp = f'{path}.{os.getpid()}.tmp.json'
    try:
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump({'items': items}, f, ensure_ascii=False)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.remove(tmp)   # 沒寫成：不留下臨時文件
        except OSError:
            pass
        raise


def _text(value, limit):
    if not isinstance(value, str):
        return ''
    # 落單的代理字符（例如被截成半個的表情符號）存不進文件：換成問號。再去掉控制字符，截到上限
    value = value.encode('utf-8', 'replace').decode('utf-8')
    return re.sub(r'[\x00-\x1f\x7f]', ' ', value).strip()[:limit]


def _clean(raw, fallback_by, now_ms):
    """把工具送來的一條整理成要保存的樣子；不合要求返回 None"""
    if not isinstance(raw, dict):
        return None
    item_id = raw.get('id')
    if not isinstance(item_id, str) or not _ID_RE.fullmatch(item_id):
        return None
    # 登記者以這一條自己帶的為準，哪怕是空的（沒有顏色的稿件）。只有根本沒帶這個字段時才用整批的顏色：
    # 否則同一條登記換一份稿件提交時會被當成另一個人的，存成兩條、刪也刪不乾淨
    by = _text(raw.get('by'), MAX_BY) if 'by' in raw else fallback_by
    entry = {'id': item_id, 'by': by, 'del': raw.get('del') is True}
    if entry['del']:
        return entry
    ja, zh = _text(raw.get('ja'), MAX_JA), _text(raw.get('zh'), MAX_ZH)
    if not ja or not zh:
        return None
    t, row = raw.get('t'), raw.get('row')
    entry.update({
        'ja': ja,
        'zh': zh,
        # 登記時間以工具報的為準（毫秒）；明顯不對的（太早、比現在還晚一天以上）改用收到的時間
        't': t if isinstance(t, (int, float)) and not isinstance(t, bool) and 1_500_000_000_000 < t < now_ms + 86_400_000 else now_ms,
        'row': row if isinstance(row, int) and not isinstance(row, bool) and 0 <= row < 10_000_000 else 0,
        'src': _text(raw.get('src'), MAX_SRC),
    })
    return entry


def _check_rate(project_id, now):
    recent = [t for t in _recent.get(project_id, []) if now - t < RATE_WINDOW]
    if len(recent) >= RATE_LIMIT:
        _recent[project_id] = recent
        raise Rejected('too many requests', 429)
    recent.append(now)
    _recent[project_id] = recent


def submit(data_folder, project_id, body_text, now=None):
    """
    收下工具提交的一批登記。返回已經處理好的 id 列表（工具據此把它們標成「已提交」）。
    同一個人（顏色）的同一個 id 再送來就是更新；del 為真就是刪除。
    """
    now = time.time() if now is None else now
    if len(body_text.encode('utf-8')) > MAX_BODY_BYTES:
        raise Rejected('too large', 413)
    try:
        body = json.loads(body_text)
    except (ValueError, TypeError, RecursionError):   # 嵌套得極深的內容會讓解析器遞歸過深
        raise Rejected('bad json')
    if not isinstance(body, dict) or not isinstance(body.get('items'), list):
        raise Rejected('bad format')
    raw_items = body['items']
    if len(raw_items) > MAX_ITEMS_PER_REQUEST:
        raise Rejected('too many items', 413)
    fallback_by = _text(body.get('color'), MAX_BY)
    path = _path(data_folder, project_id)
    done = []
    with _lock:
        _check_rate(project_id, now)
        items = _load(path)
        changed = False
        for raw in raw_items:
            entry = _clean(raw, fallback_by, int(now * 1000))
            if entry is None:
                continue
            # 按「登記者 + id」存：不同的人即使 id 撞了也不會互相蓋掉
            key = f"{entry['by']}|{entry['id']}"
            if entry['del']:
                if items.pop(key, None) is not None:
                    changed = True
                done.append(entry['id'])
                continue
            if key not in items and len(items) >= MAX_ITEMS_PER_PROJECT:
                continue   # 這個項目已經滿了：不收新的，工具那邊會留著下次再試
            del entry['del']
            entry['recv'] = int(now * 1000)
            items[key] = entry
            changed = True
            done.append(entry['id'])
        if changed:
            _save(path, items)
    return done


def _unified_index(term_dict):
    """統一術語表 → { 原文詞: [譯名, 其他可接受的譯法…] }"""
    index = {}
    words = term_dict.get('word') if isinstance(term_dict, dict) else None
    for word in words if isinstance(words, list) else []:
        if not isinstance(word, dict):
            continue
        ja = str(word.get('ja') or '').strip()
        if not ja:
            continue
        alts = word.get('alt') if isinstance(word.get('alt'), list) else []
        for zh in [word.get('zh')] + alts:
            zh = str(zh or '').strip()
            if zh and zh not in index.setdefault(ja, []):
                index[ja].append(zh)
    return index


STATUS_SAME = 'same'   # 統一術語表裡已經有同樣的詞和譯名
STATUS_DIFF = 'diff'   # 統一術語表裡有這個詞，譯名不同
STATUS_NEW = 'new'     # 統一術語表裡還沒有
STATUS_LABEL = {STATUS_SAME: '已在統一表', STATUS_DIFF: '譯名不同', STATUS_NEW: '未收'}


def listing(data_folder, project_id, term_dict):
    """管理頁用：這個項目收到的全部登記，帶上和統一術語表比出來的狀態。同一個詞排在一起，新的在前"""
    with _lock:
        items = _load(_path(data_folder, project_id))
    unified = _unified_index(term_dict)
    out = []
    for key, entry in items.items():
        theirs = unified.get(entry.get('ja', ''))
        status = STATUS_NEW if theirs is None else STATUS_SAME if entry.get('zh') in theirs else STATUS_DIFF
        out.append({
            'uid': key, 'ja': entry.get('ja', ''), 'zh': entry.get('zh', ''), 'by': entry.get('by', ''),
            't': entry.get('t', 0), 'row': entry.get('row', 0), 'src': entry.get('src', ''),
            'status': status, 'unified': theirs or [],
        })
    # 同一個詞被幾個人登記成不同譯名時要排在一起
    latest = {}
    for item in out:
        latest[item['ja']] = max(latest.get(item['ja'], 0), item['t'])
    out.sort(key=lambda item: (-latest[item['ja']], item['ja'], -item['t']))
    return out


def count(data_folder, project_id):
    """項目卡片上顯示的條數。讀不了時返回 0：不能因為一個項目的文件壞了，讓整個項目列表打不開"""
    try:
        with _lock:
            return len(_load(_path(data_folder, project_id)))
    except (Rejected, OSError, ValueError):
        return 0


def delete(data_folder, project_id, keys):
    """管理頁批量刪除。返回實際刪掉的條數"""
    path = _path(data_folder, project_id)
    with _lock:
        items = _load(path)
        removed = sum(1 for key in keys if isinstance(key, str) and items.pop(key, None) is not None)
        if removed:
            _save(path, items)
    return removed


def _csv_cell(value):
    # 表格軟件會把 = + - @（含全形）開頭的內容當公式執行：前面加一個單引號擋住。開頭的 BOM 先去掉，免得躲過判斷
    text = str(value).lstrip('\ufeff')
    return "'" + text if text[:1] in ('=', '+', '-', '@', '＝', '＋', '－', '＠', '\t', '\r') else text


def to_csv(rows):
    """導出成表格軟件能直接打開的 CSV（帶 BOM）"""
    buf = io.StringIO()
    writer = csv.writer(buf, quoting=csv.QUOTE_ALL)   # 每格都加引號：內容裡的分號、逗號不會把一格拆成兩格
    writer.writerow(['原文', '譯名', '登記者', '登記時間(UTC)', '狀態', '統一表的譯名', '行號', '出處原文'])
    for row in rows:
        when = time.strftime('%Y-%m-%d %H:%M', time.gmtime(row['t'] / 1000)) if row['t'] else ''
        writer.writerow([_csv_cell(v) for v in (
            row['ja'], row['zh'], row['by'], when, STATUS_LABEL.get(row['status'], row['status']),
            ' / '.join(row['unified']), row['row'] or '', row['src'])])
    return '\ufeff' + buf.getvalue()
