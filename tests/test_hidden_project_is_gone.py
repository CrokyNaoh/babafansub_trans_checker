"""
被隱藏的項目對外就當作不存在：本機翻譯工具的接口、檢查網站的接口都認不到它，
返回的結果和「沒有這個項目」完全一樣；只有需要管理員密碼的管理頁還看得到、能取消隱藏。
運行：在項目根目錄執行 backend/venv/bin/python -m pytest tests
"""

import io
import json
import os
import sys

import pytest

BACKEND = os.path.join(os.path.dirname(__file__), '..', 'backend')
sys.path.insert(0, BACKEND)

import app as app_module  # noqa: E402
import dict_share  # noqa: E402
import tool_release  # noqa: E402

SECRET = 's' * 64
TOOL = ('<!doctype html>\n<html><head>\n<meta name="babacat-version" content="1.0|2026-12-30">\n'
        '<meta name="babacat-notes" content="x">\n</head><body>tool</body></html>').encode('utf-8')


@pytest.fixture
def client(tmp_path, monkeypatch):
    config = {'projects': {'a': {'name': '甲', 'tags': []}, 'h': {'name': '隱', 'tags': [], 'priority': -1}}}
    path = tmp_path / 'projects.json'
    path.write_text(json.dumps(config, ensure_ascii=False), encoding='utf-8')
    for pid in ('a', 'h'):
        (tmp_path / f'termDict_{pid}.json').write_text(json.dumps({'version': 't', 'word': []}), encoding='utf-8')
    folder = tmp_path / tool_release.FOLDER
    folder.mkdir()
    (folder / tool_release.PUBLISHED).write_bytes(TOOL)
    monkeypatch.setattr(app_module, 'DATA_FOLDER', str(tmp_path))
    monkeypatch.setattr(app_module, 'projects_config_path', str(path))
    monkeypatch.setattr(app_module, 'PROJECTS', config['projects'])
    monkeypatch.setattr(app_module, 'ERR_DICT_FULL', {'version': 'v', 'err': {}, 'warn': {}, 'repeat': [], 'transhint': {}})
    monkeypatch.setattr(app_module, 'DICT_SHARE_SECRET', SECRET)
    return app_module.app.test_client()


def tool(pid, tail=''):
    return f'/api/tool/project/{pid}/{dict_share.project_key(SECRET, pid)}{tail}'


def tool_calls(client, pid):
    """工具用的五個接口各調一次，返回 [(狀態碼, 內容), …]"""
    body = json.dumps({'color': '紅色', 'items': [{'id': 'abc123', 'ja': 'あ', 'zh': '啊', 'by': '紅色', 't': 1, 'row': 2, 'src': 'あ'}]})
    out = [client.get(tool(pid)), client.get(tool(pid, '/errdict')), client.get(tool(pid, '/release')), client.get(tool(pid, '/download')),
           client.post(tool(pid, '/myterms'), data=body, content_type='text/plain')]
    return [(r.status_code, r.data) for r in out]


def check(client, pid):
    form = {'file': (io.BytesIO(b'PK'), 'x.xlsx'), 'config': json.dumps({'project': pid, 'mode': 'common'})}
    res = client.post('/api/check', data=form, content_type='multipart/form-data')
    return res.status_code, res.data


def test_visible_project_works(client):
    assert [code for code, _ in tool_calls(client, 'a')] == [200, 200, 200, 200, 200]
    assert client.get('/api/project/a').status_code == 200


def test_hidden_project_looks_exactly_like_a_missing_one(client):
    hidden, missing = tool_calls(client, 'h'), tool_calls(client, 'zz')
    assert [code for code, _ in hidden] == [404] * 5
    assert hidden == missing, '被隱藏的項目和不存在的項目，返回的內容必須一字不差，不能讓人分辨出來'
    # 檢查網站的兩個接口也一樣
    info_hidden, info_missing = client.get('/api/project/h'), client.get('/api/project/zz')
    assert info_hidden.status_code == 404
    assert (info_hidden.status_code, info_hidden.data) == (info_missing.status_code, info_missing.data)
    assert check(client, 'h') == check(client, 'zz')
    assert check(client, 'h')[0] == 400 and '無效的項目' in json.loads(check(client, 'h')[1])['error']
    # 隱藏的項目沒有收下提交的本地術語
    assert not os.path.exists(os.path.join(app_module.DATA_FOLDER, 'myterms_h.json'))


def test_admin_still_sees_hidden_and_unhiding_restores(client):
    data = client.get('/api/projects').get_json()
    assert set(data['hiddenProjects']) == {'h'} and 'toolKey' in data['hiddenProjects']['h']
    assert client.get('/api/projects?myterms=h').status_code == 200, '管理頁仍然能看隱藏項目收到的自定義術語'
    # 取消隱藏：馬上恢復，不用重啟
    assert client.patch('/api/projects', json={'id': 'h', 'hidden': False}).status_code == 200
    assert [code for code, _ in tool_calls(client, 'h')] == [200, 200, 200, 200, 200]
    assert client.get('/api/project/h').status_code == 200
    # 再隱藏：馬上失效
    assert client.patch('/api/projects', json={'id': 'h', 'hidden': True}).status_code == 200
    assert [code for code, _ in tool_calls(client, 'h')] == [404] * 5
    # 隱藏正在用的項目：同樣立即失效
    assert client.patch('/api/projects', json={'id': 'a', 'hidden': True}).status_code == 200
    assert [code for code, _ in tool_calls(client, 'a')] == [404] * 5 and client.get('/api/project/a').status_code == 404


def headers_of(res):
    """響應頭（除了每次都不同的時間）"""
    return sorted((k, v) for k, v in res.headers.items() if k != 'Date')


def test_headers_match_too_and_priority_spellings(client, monkeypatch):
    # 響應頭也要一樣
    assert headers_of(client.get(tool('h'))) == headers_of(client.get(tool('zz')))
    assert headers_of(client.get('/api/project/h')) == headers_of(client.get('/api/project/zz'))
    # priority 手工寫成字符串、小數的，管理頁算隱藏，對外也必須算隱藏
    for spelled in ('-1', -1.0, ' -1 '):
        monkeypatch.setitem(app_module.PROJECTS['h'], 'priority', spelled)
        assert set(client.get('/api/projects').get_json()['hiddenProjects']) == {'h'}, spelled
        assert client.get(tool('h')).status_code == 404 and client.get('/api/project/h').status_code == 404, spelled
    # 檢查網站：列號不合法時，隱藏的和不存在的報的仍然是同一個錯（項目先被擋下）
    form = lambda pid: {'file': (io.BytesIO(b'PK'), 'x.xlsx'), 'config': json.dumps({'project': pid, 'mode': 'common', 'inputCol': '??'})}
    one = client.post('/api/check', data=form('h'), content_type='multipart/form-data')
    two = client.post('/api/check', data=form('zz'), content_type='multipart/form-data')
    assert (one.status_code, one.data) == (two.status_code, two.data)
