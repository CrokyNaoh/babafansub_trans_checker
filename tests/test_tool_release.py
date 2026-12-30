"""
本機翻譯工具的版本發佈：待發佈 → 管理頁確認 → 組員的工具才看得到、下載得到
運行：在項目根目錄執行 backend/venv/bin/python -m pytest tests
"""

import json
import os
import sys

import pytest

BACKEND = os.path.join(os.path.dirname(__file__), '..', 'backend')
sys.path.insert(0, BACKEND)

import app as app_module  # noqa: E402
import dict_share  # noqa: E402
import tool_release  # noqa: E402

PROJECTS = {'a': {'name': '甲', 'tags': []}}
SECRET = 's' * 64


def tool_html(version, notes='說明 &amp; &quot;引號&quot;', date='2026-12-30'):
    return ('<!doctype html>\n<html><head>\n<meta charset="utf-8">\n'
            f'<meta name="babacat-version" content="{version}|{date}">\n'
            f'<meta name="babacat-notes" content="{notes}">\n</head><body>tool {version}</body></html>').encode('utf-8')


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(app_module, 'DATA_FOLDER', str(tmp_path))
    monkeypatch.setattr(app_module, 'PROJECTS', PROJECTS)
    monkeypatch.setattr(app_module, 'ERR_DICT_FULL', {'version': 'v', 'err': {}, 'warn': {}})
    monkeypatch.setattr(app_module, 'DICT_SHARE_SECRET', SECRET)
    return app_module.app.test_client()


def put_pending(tmp_path, data):
    folder = tmp_path / tool_release.FOLDER
    folder.mkdir(exist_ok=True)
    (folder / tool_release.PENDING).write_bytes(data)


def base():
    return '/api/tool/project/a/' + dict_share.project_key(SECRET, 'a')


def patch(client, **body):
    # 發佈要帶上管理頁上看到的文件指紋；測試裡像管理頁那樣先取一次
    if body.get('toolRelease') == 'publish' and 'sha' not in body:
        pending = client.get('/api/projects').get_json()['toolRelease']['pending']
        body['sha'] = pending['sha'] if pending else ''
    return client.patch('/api/projects', json=body)


def test_nothing_published_yet(client, tmp_path):
    assert client.get(base() + '/release').get_json() == {'latest': '', 'date': '', 'notes': '', 'min': ''}
    assert client.get(base() + '/download').status_code == 404
    assert client.get('/api/projects').get_json()['toolRelease'] == {'pending': None, 'published': None, 'min': '', 'stateBroken': False}


def test_pending_is_invisible_until_published(client, tmp_path):
    put_pending(tmp_path, tool_html('1.2'))
    admin = client.get('/api/projects').get_json()['toolRelease']
    assert admin['pending']['version'] == '1.2' and admin['pending']['date'] == '2026-12-30' and admin['published'] is None
    assert admin['pending']['notes'] == '說明 & "引號"'
    # 沒點發佈：組員的工具看不到、也下載不到
    assert client.get(base() + '/release').get_json()['latest'] == ''
    assert client.get(base() + '/download').status_code == 404

    res = patch(client, toolRelease='publish', version='1.2')
    assert res.status_code == 200 and res.get_json()['toolRelease']['published']['version'] == '1.2'
    assert client.get(base() + '/release').get_json() == {'latest': '1.2', 'date': '2026-12-30', 'notes': '說明 & "引號"', 'min': ''}
    got = client.get(base() + '/download')
    assert got.status_code == 200 and got.data == tool_html('1.2')
    assert got.headers['Content-Disposition'].startswith('attachment')
    assert got.headers['Access-Control-Allow-Origin'] == '*' and got.headers['X-Content-Type-Options'] == 'nosniff'
    assert got.mimetype == 'application/octet-stream' and got.headers['Cache-Control'].startswith('no-')

    # 之後又部署了 1.3：沒確認之前，組員看到的仍然是 1.2，下載到的也是 1.2
    put_pending(tmp_path, tool_html('1.3'))
    assert client.get(base() + '/release').get_json()['latest'] == '1.2'
    assert client.get(base() + '/download').data == tool_html('1.2')


def test_release_needs_project_key(client, tmp_path):
    put_pending(tmp_path, tool_html('1.0'))
    patch(client, toolRelease='publish', version='1.0')
    for tail in ('/release', '/download'):
        assert client.get('/api/tool/project/a/' + '0' * 32 + tail).status_code == 404
        assert client.get('/api/tool/project/zz/' + dict_share.project_key(SECRET, 'zz') + tail).status_code == 404


def test_publish_rejects_mismatch_missing_and_older(client, tmp_path):
    assert patch(client, toolRelease='publish', version='1.0').status_code == 400   # 沒有待發佈的
    put_pending(tmp_path, tool_html('1.5'))
    res = patch(client, toolRelease='publish', version='1.4')                        # 管理頁上看到的和文件對不上
    assert res.status_code == 400 and '1.5' in res.get_json()['error']
    assert patch(client, toolRelease='publish', version='1.5').status_code == 200
    put_pending(tmp_path, tool_html('1.4'))                                           # 比已發佈的舊
    assert patch(client, toolRelease='publish', version='1.4').status_code == 400
    assert client.get(base() + '/release').get_json()['latest'] == '1.5'
    for bad in ({'toolRelease': 'delete', 'version': '1.5'}, {'toolRelease': 'publish'}, {'toolRelease': 'publish', 'version': 15}, {'toolRelease': 'publish', 'version': '1' * 40}):
        assert client.patch('/api/projects', json=bad).status_code == 400


def test_unrecognised_or_oversized_pending_is_ignored(client, tmp_path):
    put_pending(tmp_path, b'<html><body>not the tool</body></html>')
    assert client.get('/api/projects').get_json()['toolRelease']['pending'] is None
    put_pending(tmp_path, tool_html('1.0') + b' ' * tool_release.MAX_BYTES)
    assert client.get('/api/projects').get_json()['toolRelease']['pending'] is None
    put_pending(tmp_path, tool_html('../../etc'))
    assert client.get('/api/projects').get_json()['toolRelease']['pending'] is None
    # 傳到一半的文件：開頭是好的，結尾不完整——不能當成可以發佈的
    put_pending(tmp_path, tool_html('1.0')[:-20])
    assert client.get('/api/projects').get_json()['toolRelease']['pending'] is None
    assert patch(client, toolRelease='publish', version='1.0').status_code == 400
    assert client.get(base() + '/release').get_json()['latest'] == ''


def test_publish_checks_the_exact_file_seen(client, tmp_path):
    put_pending(tmp_path, tool_html('1.0'))
    seen = client.get('/api/projects').get_json()['toolRelease']['pending']
    # 管理頁打開之後，同一個版本號的文件被換了內容：指紋對不上，拒絕
    put_pending(tmp_path, tool_html('1.0', notes='換過了'))
    res = client.patch('/api/projects', json={'toolRelease': 'publish', 'version': '1.0', 'sha': seen['sha']})
    assert res.status_code == 400 and client.get(base() + '/download').status_code == 404
    assert client.patch('/api/projects', json={'toolRelease': 'publish', 'version': '1.0'}).status_code == 400   # 沒帶指紋
    assert not (tmp_path / tool_release.FOLDER / (tool_release.PUBLISHED + '.tmp')).exists(), '被拒絕後不能留下臨時文件'
    assert patch(client, toolRelease='publish', version='1.0').status_code == 200
    assert client.get(base() + '/download').data == tool_html('1.0', notes='換過了')


def test_min_version(client, tmp_path):
    assert patch(client, toolRelease='min', version='1.0').status_code == 400       # 還沒發佈過
    put_pending(tmp_path, tool_html('1.10'))
    patch(client, toolRelease='publish', version='1.10')
    assert patch(client, toolRelease='min', version='1.11').status_code == 400      # 比已發佈的新
    assert patch(client, toolRelease='min', version='abc').status_code == 400
    assert patch(client, toolRelease='min', version='１.９').status_code == 400       # 全形數字：工具那邊認不出，不能收
    res = patch(client, toolRelease='min', version='1.9')                            # 1.9 < 1.10：按數字比，不是按字符串
    assert res.status_code == 200 and res.get_json()['toolRelease']['min'] == '1.9'
    assert client.get(base() + '/release').get_json()['min'] == '1.9'
    assert patch(client, toolRelease='min', version='').status_code == 200          # 取消
    assert client.get(base() + '/release').get_json()['min'] == ''
    # 狀態文件被寫壞：當作沒設，不報錯
    (tmp_path / tool_release.FOLDER / tool_release.STATE).write_text('{broken', encoding='utf-8')
    assert client.get(base() + '/release').get_json()['min'] == ''
    assert client.get('/api/projects').get_json()['toolRelease']['stateBroken'] is True   # 管理頁要看得出來
    (tmp_path / tool_release.FOLDER / tool_release.STATE).write_text(json.dumps({'min': '9.9'}), encoding='utf-8')
    assert client.get(base() + '/release').get_json()['min'] == ''                   # 比已發佈的新：不生效


def test_version_key():
    assert tool_release.version_key('1.10') > tool_release.version_key('1.9')
    assert tool_release.version_key('2.0') > tool_release.version_key('1.99')
    for bad in ('', '1', '1.0.0', 'a.b', '1.', None, 10):
        assert tool_release.version_key(bad) is None


def test_republish_same_version_with_new_content(client, tmp_path):
    """還沒發給組員時改了內容、版本號不加：可以用新的這一份換掉已發佈的"""
    put_pending(tmp_path, tool_html('1.0'))
    assert patch(client, toolRelease='publish', version='1.0').status_code == 200
    put_pending(tmp_path, tool_html('1.0', notes='改過內容'))
    info = client.get('/api/projects').get_json()['toolRelease']
    assert info['pending']['version'] == info['published']['version'] == '1.0' and info['pending']['sha'] != info['published']['sha']
    assert client.get(base() + '/download').data == tool_html('1.0')          # 沒確認之前仍是舊的那一份
    assert patch(client, toolRelease='publish', version='1.0').status_code == 200
    assert client.get(base() + '/download').data == tool_html('1.0', notes='改過內容')
    after = client.get('/api/projects').get_json()['toolRelease']
    assert after['pending']['sha'] == after['published']['sha']


def put_changelog(tmp_path, content):
    folder = tmp_path / tool_release.FOLDER
    folder.mkdir(exist_ok=True)
    (folder / tool_release.CHANGELOG).write_text(content if isinstance(content, str) else json.dumps(content, ensure_ascii=False), encoding='utf-8')


def test_changelog_only_shows_published_versions(client, tmp_path):
    log = {'items': [
        {'version': '1.3', 'date': '2026-12-31', 'notes': ['還沒發佈的']},
        {'version': '1.1', 'date': '2026-12-29', 'notes': ['  一一  ', '一二']},
        {'version': '1.2', 'date': '2026-12-30', 'notes': ['二一']},
        {'version': '1.2', 'date': '2026-12-30', 'notes': ['重複寫的不要']},
        {'version': '1.10', 'notes': ['比 1.2 新']},
    ]}
    put_changelog(tmp_path, log)
    # 還沒發佈過：什麼都不給
    assert client.get(base() + '/changelog').get_json() == {'latest': '', 'items': []}
    put_pending(tmp_path, tool_html('1.2'))
    assert client.get(base() + '/changelog').get_json() == {'latest': '', 'items': []}
    assert patch(client, toolRelease='publish', version='1.2').status_code == 200
    got = client.get(base() + '/changelog')
    assert got.headers['Access-Control-Allow-Origin'] == '*'
    assert got.get_json() == {'latest': '1.2', 'items': [
        {'version': '1.2', 'date': '2026-12-30', 'notes': ['二一']},
        {'version': '1.1', 'date': '2026-12-29', 'notes': ['一一', '一二']},
    ]}
    # 密鑰不對、項目不存在：和別的接口一樣不給
    assert client.get('/api/tool/project/a/' + 'f' * 64 + '/changelog').status_code == 404
    assert client.get('/api/tool/project/nope/' + dict_share.project_key(SECRET, 'nope') + '/changelog').status_code == 404


@pytest.mark.parametrize('content', [
    '', '{半截', '[]', '{"items": "x"}', '{"items": [1, null, {"version": "1.2"}]}',
    json.dumps({'items': [{'version': '1.2', 'date': '昨天', 'notes': ['x']}]}),
    json.dumps({'items': [{'version': '１.２', 'notes': ['x']}]}),
    json.dumps({'items': [{'version': '1.2', 'notes': []}]}),
    json.dumps({'items': [{'version': '1.2', 'notes': ['x' * 301]}]}),
    json.dumps({'items': [{'version': '1.2', 'notes': ['x', 5]}]}),
    json.dumps({'items': [{'version': 1.2, 'notes': ['x']}]}),
    '[' * 100000,
    '{"items": [{"version": "1.2", "notes": ["\\ud800"]}]}',
    json.dumps({'items': [{'version': '1.2', 'notes': ['好的'], 'pad': 'x' * (200 * 1024)}]}),
])
def test_changelog_bad_file_gives_nothing(client, tmp_path, content):
    put_pending(tmp_path, tool_html('1.2'))
    assert patch(client, toolRelease='publish', version='1.2').status_code == 200
    put_changelog(tmp_path, content)
    got = client.get(base() + '/changelog')
    assert got.status_code == 200 and got.get_json() == {'latest': '1.2', 'items': []}


def test_changelog_missing_file(client, tmp_path):
    put_pending(tmp_path, tool_html('1.2'))
    assert patch(client, toolRelease='publish', version='1.2').status_code == 200
    assert client.get(base() + '/changelog').get_json() == {'latest': '1.2', 'items': []}


def test_changelog_skips_bad_entries_and_non_utf8(client, tmp_path):
    put_pending(tmp_path, tool_html('1.2'))
    assert patch(client, toolRelease='publish', version='1.2').status_code == 200
    put_changelog(tmp_path, {'items': [{'version': '1.2', 'notes': ['好的']}, {'version': '1.02', 'notes': ['同一個版本']}, {'version': '1.1', 'notes': [5]}, 'x', {'version': '1.0', 'notes': ['也好']}]})
    assert client.get(base() + '/changelog').get_json() == {'latest': '1.2', 'items': [
        {'version': '1.2', 'date': '', 'notes': ['好的']}, {'version': '1.0', 'date': '', 'notes': ['也好']}]}
    (tmp_path / tool_release.FOLDER / tool_release.CHANGELOG).write_bytes(b'{"items": "\xff\xfe"}')
    got = client.get(base() + '/changelog')
    assert got.status_code == 200 and got.get_json() == {'latest': '1.2', 'items': []}
