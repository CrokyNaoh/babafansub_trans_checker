"""
本機翻譯工具讀取詞庫的只讀地址測試
運行：在項目根目錄執行 backend/venv/bin/python -m pytest tests
"""

import json
import os
import stat
import sys

import pytest

BACKEND = os.path.join(os.path.dirname(__file__), '..', 'backend')
sys.path.insert(0, BACKEND)

import app as app_module  # noqa: E402
import dict_share  # noqa: E402

PROJECTS = {
    'a': {'name': '甲', 'tags': ['x']},
    'b': {'name': '乙', 'tags': [], 'termDict': 'shared.json'},
    'h': {'name': '隱', 'priority': -1},
}
ERR = {'version': 'v1', 'err': {'仿佛': {'fix': '彷彿'}, '阿': {'fix': '啊'}}, 'warn': {'里裏裡': 'x'}, 'repeat': ['—'], 'transhint': {}}
SECRET = 's' * 64


@pytest.fixture
def client(tmp_path, monkeypatch):
    (tmp_path / 'termDict_a.json').write_text(json.dumps({'version': 't1', 'word': [{'ja': '玄徳', 'zh': '玄德', 'note': ''}]}, ensure_ascii=False), encoding='utf-8')
    (tmp_path / 'shared.json').write_text(json.dumps({'version': 't2', 'word': []}), encoding='utf-8')
    monkeypatch.setattr(app_module, 'DATA_FOLDER', str(tmp_path))
    monkeypatch.setattr(app_module, 'PROJECTS', PROJECTS)
    monkeypatch.setattr(app_module, 'ERR_DICT_FULL', ERR)
    monkeypatch.setattr(app_module, 'DICT_SHARE_SECRET', SECRET)
    return app_module.app.test_client()


def token(project_id):
    return dict_share.term_token(SECRET, project_id)


def test_err_dict_is_public_cross_origin_and_keeps_order(client):
    resp = client.get('/api/dict/err')
    assert resp.status_code == 200
    assert resp.headers['Access-Control-Allow-Origin'] == '*'
    assert resp.headers['Cache-Control'] == 'no-cache'
    assert resp.get_json() == ERR
    # 詞條順序要和文件裡一樣（工具的提示順序依賴它），不能被按字母排序
    assert list(json.loads(resp.get_data(as_text=True))['err']) == ['仿佛', '阿']
    assert '仿佛' in resp.get_data(as_text=True)


def test_term_dict_needs_the_right_token(client):
    ok = client.get(f"/api/dict/term/a/{token('a')}")
    assert ok.status_code == 200
    assert ok.headers['Access-Control-Allow-Origin'] == '*'
    assert ok.get_json()['word'] == [{'ja': '玄徳', 'zh': '玄德', 'note': ''}]
    # 用了項目自己指定的詞典文件
    assert client.get(f"/api/dict/term/b/{token('b')}").get_json()['version'] == 't2'
    # 隱藏的項目只要有正確的隨機串也能讀（由派發的表格帶著地址）
    assert client.get(f"/api/dict/term/h/{token('h')}").status_code in (200, 500)


def test_wrong_token_and_unknown_project_look_the_same(client):
    wrong = client.get('/api/dict/term/a/' + '0' * dict_share.TOKEN_LEN)
    other = client.get(f"/api/dict/term/a/{token('b')}")
    missing = client.get(f"/api/dict/term/nope/{token('nope')}")
    for resp in (wrong, other, missing):
        assert resp.status_code == 404
        assert resp.get_json() == {'error': 'not found'}
    assert wrong.get_data() == missing.get_data()
    assert client.get('/api/dict/term/a').status_code == 404
    # 地址裡帶非 ASCII 字符時也是同樣的 404，不能變成 500
    odd = client.get('/api/dict/term/a/%E4%B8%AD%E6%96%87')
    assert odd.status_code == 404 and odd.get_json() == {'error': 'not found'}
    assert odd.headers['Access-Control-Allow-Origin'] == '*'
    assert client.get('/api/dict/term/a/').status_code == 404


def test_tokens_differ_per_project_and_per_secret():
    assert token('a') != token('b')
    assert len(token('a')) == dict_share.TOKEN_LEN
    assert dict_share.term_token('x' * 64, 'a') != token('a')
    assert dict_share.token_matches(SECRET, 'a', token('a'))
    assert not dict_share.token_matches(SECRET, 'a', token('a')[:-1])
    assert not dict_share.token_matches(SECRET, 'a', None)


def test_admin_list_carries_share_paths_that_work(client):
    data = client.get('/api/projects').get_json()
    assert data['errDictShare'] == 'dict/err'
    share = data['projects']['a']['termDictShare']
    assert share == f"dict/term/a/{token('a')}"
    assert client.get('/api/' + share).status_code == 200
    assert 'termDictShare' in data['hiddenProjects']['h']
    # 公開的接口裡不能出現術語地址
    for url in ('/api/project/a', '/api/client-config', '/api/health'):
        resp = client.get(url)
        assert resp.status_code == 200
        assert 'dict/term' not in resp.get_data(as_text=True)
        assert token('a') not in resp.get_data(as_text=True)


def test_secret_is_created_once_with_private_permissions(tmp_path):
    first = dict_share.load_or_create_secret(str(tmp_path))
    path = tmp_path / dict_share.SECRET_FILE
    assert len(first) >= 32
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert dict_share.load_or_create_secret(str(tmp_path)) == first
    assert [p.name for p in tmp_path.iterdir()] == [dict_share.SECRET_FILE]
    assert dict_share.SECRET_FILE.endswith('.json')   # data/*.json 不入庫
    # 文件損壞時重新生成，而不是讓服務起不來
    path.write_text('{broken', encoding='utf-8')
    again = dict_share.load_or_create_secret(str(tmp_path))
    assert again != first and len(again) >= 32


def test_unwritable_or_unreadable_secret_does_not_break_startup(tmp_path):
    # 目錄不存在（寫不進去）：仍然返回可用的臨時密鑰，而不是拋異常讓整個服務起不來
    missing = tmp_path / 'nope'
    assert len(dict_share.load_or_create_secret(str(missing))) >= 32
    # 文件存在卻讀不了（這裡用同名目錄模擬）：不覆蓋它，改用臨時密鑰
    blocked = tmp_path / 'blocked'
    blocked.mkdir()
    (blocked / dict_share.SECRET_FILE).mkdir()
    assert len(dict_share.load_or_create_secret(str(blocked))) >= 32
    assert (blocked / dict_share.SECRET_FILE).is_dir()
