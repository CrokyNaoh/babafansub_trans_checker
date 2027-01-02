"""
本機翻譯工具讀取雲後台的只讀接口測試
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
    'a': {'name': '甲', 'tags': ['x', 'y'], 'accentColor': '#112233'},
    'b': {'name': '乙', 'tags': [], 'termDict': 'shared.json'},
    'h': {'name': '隱', 'priority': -1},
}
ERR = {'version': 'v1', 'err': {'仿佛': {'fix': '彷彿'}, '阿': {'fix': '啊'}}, 'warn': {'里裏裡': 'x'}, 'repeat': ['—'], 'transhint': {}}
SECRET = 's' * 64
WORDS = [{'ja': '玄徳', 'zh': '玄德', 'note': ''}]


@pytest.fixture
def client(tmp_path, monkeypatch):
    (tmp_path / 'termDict_a.json').write_text(json.dumps({'version': 't1', 'word': WORDS}, ensure_ascii=False), encoding='utf-8')
    (tmp_path / 'shared.json').write_text(json.dumps({'version': 't2', 'word': []}), encoding='utf-8')
    monkeypatch.setattr(app_module, 'DATA_FOLDER', str(tmp_path))
    monkeypatch.setattr(app_module, 'PROJECTS', PROJECTS)
    monkeypatch.setattr(app_module, 'ERR_DICT_FULL', ERR)
    monkeypatch.setattr(app_module, 'DICT_SHARE_SECRET', SECRET)
    return app_module.app.test_client()


def key(project_id):
    return dict_share.project_key(SECRET, project_id)


def test_err_dict_needs_a_project_key(client):
    # 錯詞庫不對外公開：舊的公開地址已經沒有了；不帶對的項目和密鑰拿不到，也分不出是項目不存在還是密鑰不對
    assert client.get('/api/dict/err').status_code == 404
    wrong = client.get('/api/tool/project/a/nope/errdict')
    unknown = client.get(f"/api/tool/project/zzz/{key('zzz')}/errdict")
    other = client.get(f"/api/tool/project/a/{key('h')}/errdict")
    for resp in (wrong, unknown, other):
        assert resp.status_code == 404
        assert '仿佛' not in resp.get_data(as_text=True)
    assert wrong.get_data() == unknown.get_data() == other.get_data()
    # 隱藏的項目對外當作不存在：密鑰是對的也取不到，返回的和上面幾種一字不差（以前能取，2026-12-30 起改）
    gone = client.get(f"/api/tool/project/h/{key('h')}/errdict")
    assert gone.status_code == 404 and gone.get_data() == wrong.get_data()


def test_err_dict_is_cross_origin_and_keeps_order(client):
    resp = client.get(f"/api/tool/project/a/{key('a')}/errdict")
    assert resp.status_code == 200
    assert resp.headers['Access-Control-Allow-Origin'] == '*'
    assert resp.headers['Cache-Control'] == 'no-cache'
    assert resp.get_json() == ERR
    # 詞條順序要和文件裡一樣（工具的提示順序依賴它），不能被按字母排序
    assert list(json.loads(resp.get_data(as_text=True))['err']) == ['仿佛', '阿']
    assert '仿佛' in resp.get_data(as_text=True)


def test_unchanged_dict_is_not_sent_again(client):
    """沒變就不重發：帶著上次的指紋來問，只回 304、沒有內容；指紋對不上、或者是報錯，照常整份返回"""
    for url in (f"/api/tool/project/a/{key('a')}/errdict", f"/api/tool/project/a/{key('a')}", f"/api/tool/project/a/{key('a')}/release"):
        first = client.get(url)
        tag = first.headers['ETag']
        again = client.get(url, headers={'If-None-Match': tag})
        assert again.status_code == 304 and again.get_data() == b'', url
        # file:// 打開的工具是跨域來取的：304 也要帶這一項，不然瀏覽器會把它當成失敗
        assert again.headers['Access-Control-Allow-Origin'] == '*'
        stale = client.get(url, headers={'If-None-Match': '"old"'})
        assert stale.status_code == 200 and stale.get_data() == first.get_data(), url
    wrong = client.get('/api/tool/project/a/nope/errdict')
    assert wrong.status_code == 404 and 'ETag' not in wrong.headers


def test_changed_dict_is_sent_in_full_even_with_the_old_tag(client, monkeypatch):
    """內容變了：拿著上一份的真指紋來問，要整份拿到新的。指紋要是不跟著內容變，工具會一直用舊詞庫"""
    url = f"/api/tool/project/a/{key('a')}/errdict"
    first = client.get(url)
    tag = first.headers['ETag']
    # 鏈接版經 nginx 壓縮後，瀏覽器手上的是弱指紋 W/"…"，也要認
    assert client.get(url, headers={'If-None-Match': 'W/' + tag}).status_code == 304
    monkeypatch.setattr(app_module, 'ERR_DICT_FULL', {'err': {'新加的': '詞'}})
    after = client.get(url, headers={'If-None-Match': tag})
    assert after.status_code == 200 and after.get_json() == {'err': {'新加的': '詞'}}
    assert after.headers['ETag'] != tag


def test_project_needs_the_right_key(client, monkeypatch):
    monkeypatch.setattr(app_module.config, 'get_public_app_base_url', lambda: '')
    ok = client.get(f"/api/tool/project/a/{key('a')}")
    assert ok.status_code == 200
    assert ok.headers['Access-Control-Allow-Origin'] == '*'
    # 只返回工具需要的：標籤、術語和檢查頁的地址；不帶主題色、背景圖等網站自己用的設置
    assert ok.get_json() == {'id': 'a', 'name': '甲', 'tags': ['x', 'y'], 'terms': {'version': 't1', 'word': WORDS}, 'checkUrl': None}
    # 配了對外地址時帶上檢查頁的地址（工具頂欄上「打開本項目的稿檢」用）
    monkeypatch.setattr(app_module.config, 'get_public_app_base_url', lambda: 'https://cat.example.com:9443/chk/index.html')
    assert client.get(f"/api/tool/project/a/{key('a')}").get_json()['checkUrl'] == 'https://cat.example.com:9443/chk/index.html'
    # 用了項目自己指定的詞典文件
    assert client.get(f"/api/tool/project/b/{key('b')}").get_json()['terms']['version'] == 't2'
    # 還沒有術語詞典的項目返回空的術語（把甲的詞典文件拿掉來模擬）
    os.remove(os.path.join(app_module.DATA_FOLDER, 'termDict_a.json'))
    assert client.get(f"/api/tool/project/a/{key('a')}").get_json()['terms'] == {'version': '', 'word': []}
    # 隱藏的項目對外就當作不存在：密鑰是對的也讀不到（以前能讀，2026-12-30 起改；各接口的完整檢查在 test_hidden_project_is_gone.py）
    hidden = client.get(f"/api/tool/project/h/{key('h')}")
    assert hidden.status_code == 404 and hidden.get_json() == {'error': 'not found'}


def test_wrong_key_and_unknown_project_look_the_same(client):
    wrong = client.get('/api/tool/project/a/' + '0' * dict_share.KEY_LEN)
    other = client.get(f"/api/tool/project/a/{key('b')}")
    missing = client.get(f"/api/tool/project/nope/{key('nope')}")
    for resp in (wrong, other, missing):
        assert resp.status_code == 404
        assert resp.get_json() == {'error': 'not found'}
    assert wrong.get_data() == missing.get_data()
    assert client.get('/api/tool/project/a').status_code == 404
    # 請求裡帶非 ASCII 字符時也是同樣的 404，不能變成 500
    odd = client.get('/api/tool/project/a/%E4%B8%AD%E6%96%87')
    assert odd.status_code == 404 and odd.get_json() == {'error': 'not found'}
    assert odd.headers['Access-Control-Allow-Origin'] == '*'
    # 上一版的術語地址已經取消
    assert client.get(f"/api/dict/term/a/{key('a')}").status_code == 404


def test_keys_differ_per_project_and_per_secret():
    assert key('a') != key('b')
    assert len(key('a')) == dict_share.KEY_LEN
    assert dict_share.project_key('x' * 64, 'a') != key('a')
    assert dict_share.key_matches(SECRET, 'a', key('a'))
    assert not dict_share.key_matches(SECRET, 'a', key('a')[:-1])
    assert not dict_share.key_matches(SECRET, 'a', None)


def test_admin_list_carries_keys_that_work(client):
    data = client.get('/api/projects').get_json()
    assert data['projects']['a']['toolKey'] == key('a')
    assert client.get(f"/api/tool/project/a/{data['projects']['a']['toolKey']}").status_code == 200
    assert 'toolKey' in data['hiddenProjects']['h']
    # 公開的接口裡不能出現任何項目的密鑰
    for url in ('/api/project/a', '/api/client-config', '/api/health', f"/api/tool/project/a/{key('a')}/errdict"):
        resp = client.get(url)
        assert resp.status_code == 200
        assert 'toolKey' not in resp.get_data(as_text=True)
        for pid in PROJECTS:
            assert key(pid) not in resp.get_data(as_text=True)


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
