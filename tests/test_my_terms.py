"""
組員自己登記的術語（自定義術語）：工具提交、管理頁查看 / 刪除 / 導出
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
import my_terms  # noqa: E402

PROJECTS = {'a': {'name': '甲'}, 'b': {'name': '乙'}}
SECRET = 's' * 64
WORDS = [{'ja': '婚儀', 'zh': '婚禮'}, {'ja': '兵法書', 'zh': '兵書', 'alt': ['兵法']}]
NOW_MS = 1_800_000_000_000


@pytest.fixture
def client(tmp_path, monkeypatch):
    (tmp_path / 'termDict_a.json').write_text(json.dumps({'version': 't1', 'word': WORDS}, ensure_ascii=False), encoding='utf-8')
    monkeypatch.setattr(app_module, 'DATA_FOLDER', str(tmp_path))
    monkeypatch.setattr(app_module, 'PROJECTS', PROJECTS)
    monkeypatch.setattr(app_module, 'DICT_SHARE_SECRET', SECRET)
    monkeypatch.setattr(my_terms, '_recent', {})
    monkeypatch.setattr(my_terms.time, 'time', lambda: NOW_MS / 1000)
    return app_module.app.test_client()


def url(project_id='a'):
    return f"/api/tool/project/{project_id}/{dict_share.project_key(SECRET, project_id)}/myterms"


def item(item_id, ja, zh, **more):
    return dict({'id': item_id, 'ja': ja, 'zh': zh, 'by': '紅色', 't': NOW_MS - 1000, 'row': 12, 'src': 'その' + ja}, **more)


def post(client, items, project_id='a', color='紅色'):
    # 工具用 text/plain 送 JSON
    return client.post(url(project_id), data=json.dumps({'color': color, 'items': items}), content_type='text/plain;charset=UTF-8')


def listing(client, project_id='a'):
    return client.get(f'/api/projects?myterms={project_id}').get_json()['items']


def test_submit_needs_the_right_key_and_allows_cross_origin(client):
    ok = post(client, [item('abc123', '軍議', '軍事會議')])
    assert ok.status_code == 200
    assert ok.headers['Access-Control-Allow-Origin'] == '*'
    assert ok.get_json() == {'ids': ['abc123']}
    wrong = client.post('/api/tool/project/a/' + 'x' * 24 + '/myterms', data='{"items":[]}', content_type='text/plain')
    missing = client.post(f"/api/tool/project/zz/{dict_share.project_key(SECRET, 'zz')}/myterms", data='{"items":[]}', content_type='text/plain')
    assert wrong.status_code == missing.status_code == 404
    assert wrong.get_json() == missing.get_json()   # 密鑰不對和項目不存在看不出差別
    assert client.get(url()).status_code == 405      # 這個地址只收提交，讀不到別人登記的內容


def test_status_is_compared_with_the_unified_terms(client):
    post(client, [item('aaaaaa', '婚儀', '婚禮'), item('bbbbbb', '兵法書', '兵法'), item('cccccc', '兵法書', '兵法書冊'), item('dddddd', '軍議', '軍事會議')])
    rows = {r['zh']: r for r in listing(client)}
    assert rows['婚禮']['status'] == 'same'
    assert rows['兵法']['status'] == 'same'            # 其他可接受的譯法也算已收
    assert rows['兵法書冊']['status'] == 'diff' and rows['兵法書冊']['unified'] == ['兵書', '兵法']
    assert rows['軍事會議']['status'] == 'new' and rows['軍事會議']['unified'] == []
    assert rows['軍事會議']['by'] == '紅色' and rows['軍事會議']['t'] == NOW_MS - 1000 and rows['軍事會議']['row'] == 12
    # 另一個項目看不到
    assert listing(client, 'b') == []
    assert client.get('/api/projects?myterms=zz').status_code == 404


def test_same_word_from_different_people_stays_together_and_separate(client):
    post(client, [item('aaaaaa', '軍議', '軍事會議', t=NOW_MS - 9000)], color='紅色')
    post(client, [item('zzzzzz', '陣', '陣法', t=NOW_MS - 5000)], color='紅色')
    # 另一個人用了同一個 id、登記同一個詞的另一種譯法：兩條都在，互不覆蓋
    post(client, [item('aaaaaa', '軍議', '軍議會', by='橙色', t=NOW_MS - 1000)], color='橙色')
    rows = listing(client)
    assert [(r['ja'], r['zh'], r['by']) for r in rows] == [('軍議', '軍議會', '橙色'), ('軍議', '軍事會議', '紅色'), ('陣', '陣法', '紅色')]


def test_update_and_delete_from_the_tool(client):
    post(client, [item('aaaaaa', '軍議', '軍事會議')])
    post(client, [item('aaaaaa', '軍議', '軍議會')])
    assert [(r['ja'], r['zh']) for r in listing(client)] == [('軍議', '軍議會')]
    gone = post(client, [{'id': 'aaaaaa', 'by': '紅色', 'del': True}])
    assert gone.get_json() == {'ids': ['aaaaaa']}
    assert listing(client) == []
    # 刪一條不存在的也算處理好了（工具那邊才不會一直重試）
    assert post(client, [{'id': 'nothere', 'by': '紅色', 'del': True}]).get_json() == {'ids': ['nothere']}


def test_bad_input_is_dropped_or_refused(client):
    resp = post(client, [
        item('ok1234', ' 軍議 ', '軍事會議'),
        item('BAD ID', '甲', '乙'),                  # id 不合格式
        item('empty1', '', '乙'), item('empty2', '甲', '  '),
        'not a dict',
        item('long12', '長' * 200, '譯' * 200, src='原' * 999, row=-5, t=5),
    ])
    assert resp.get_json() == {'ids': ['ok1234', 'long12']}
    rows = {r['uid']: r for r in listing(client)}
    assert rows['紅色|ok1234']['ja'] == '軍議'
    long = rows['紅色|long12']
    assert (len(long['ja']), len(long['zh']), len(long['src']), long['row'], long['t']) == (60, 60, 200, 0, NOW_MS)
    assert client.post(url(), data='not json', content_type='text/plain').status_code == 400
    assert client.post(url(), data='{"items":"x"}', content_type='text/plain').status_code == 400
    assert post(client, [item(f'id{n:04d}', '詞', '譯') for n in range(51)]).status_code == 413
    assert client.post(url(), data='{"items":[],"pad":"' + 'x' * 70000 + '"}', content_type='text/plain').status_code == 413


def test_project_cap_and_rate_limit(client, monkeypatch):
    monkeypatch.setattr(my_terms, 'MAX_ITEMS_PER_PROJECT', 3)
    resp = post(client, [item(f'id{n:04d}', f'詞{n}', '譯') for n in range(5)])
    assert resp.get_json() == {'ids': ['id0000', 'id0001', 'id0002']}      # 滿了之後的不收，工具會留著下次再試
    assert post(client, [item('id0001', '詞1', '改')]).get_json() == {'ids': ['id0001']}   # 已有的仍然可以改
    assert len(listing(client)) == 3
    monkeypatch.setattr(my_terms, 'RATE_LIMIT', 2)
    monkeypatch.setattr(my_terms, '_recent', {})
    assert post(client, [], 'b').status_code == 200
    assert post(client, [], 'b').status_code == 200
    assert post(client, [], 'b').status_code == 429
    assert post(client, []).status_code == 200                              # 別的項目不受影響


def test_admin_delete_and_export(client):
    post(client, [item('aaaaaa', '軍議', '軍事會議'), item('bbbbbb', '=cmd()', '+危險'), item('cccccc', '陣', '陣法')])
    listed = client.get('/api/projects').get_json()
    assert listed['projects']['a']['myTermCount'] == 3 and listed['projects']['b']['myTermCount'] == 0
    csv_resp = client.get('/api/projects?myterms=a&format=csv')
    assert csv_resp.status_code == 200 and csv_resp.mimetype == 'text/csv'
    assert 'attachment' in csv_resp.headers['Content-Disposition']
    text = csv_resp.get_data(as_text=True)
    assert text.startswith('\ufeff"原文","譯名","登記者","登記時間(UTC)","狀態","統一表的譯名","行號","出處原文"')
    assert '"軍議","軍事會議","紅色","2027-01-15 07:59","未收","","12","その軍議"' in text
    assert '"\'=cmd()","\'+危險"' in text      # 會被表格軟件當公式的內容前面加了單引號
    done = client.patch('/api/projects', json={'myterms': 'a', 'delete': ['紅色|aaaaaa', '紅色|nothere']})
    assert done.status_code == 200 and done.get_json()['removed'] == 1
    assert sorted(r['ja'] for r in done.get_json()['items']) == ['=cmd()', '陣']
    assert client.patch('/api/projects', json={'myterms': 'zz', 'delete': ['x']}).status_code == 404
    assert client.patch('/api/projects', json={'myterms': 'a', 'delete': []}).status_code == 400
    # 原有的隱藏項目功能不受影響：沒帶 myterms 時仍走原來的參數檢查
    assert client.patch('/api/projects', json={'id': 'a'}).status_code == 400


def test_unified_terms_file_is_never_touched(client, tmp_path):
    before = (tmp_path / 'termDict_a.json').read_bytes()
    post(client, [item('aaaaaa', '婚儀', '另一種譯法')])
    client.patch('/api/projects', json={'myterms': 'a', 'delete': ['紅色|aaaaaa']})
    assert (tmp_path / 'termDict_a.json').read_bytes() == before
    assert sorted(p.name for p in tmp_path.iterdir()) == ['myterms_a.json', 'termDict_a.json']


def test_malformed_input_never_breaks_the_service(client, tmp_path):
    # 嵌套極深的內容、落單的代理字符、結尾帶換行的 id：都不能讓接口報 500，也不能留下臨時文件
    assert client.post(url(), data='[' * 60000, content_type='text/plain').status_code == 400
    lone = json.dumps({'items': [item('sur123', '\ud800甲', '乙\udfff')]})
    assert client.post(url(), data=lone.encode('utf-8', 'surrogatepass'), content_type='text/plain').status_code in (200, 400)
    for row in listing(client):
        row['ja'].encode('utf-8'), row['zh'].encode('utf-8')   # 存下來的一定是能正常編碼的文字
    assert post(client, [item('abcdef\n', '甲', '乙')]).get_json() == {'ids': []}
    assert not [p.name for p in tmp_path.iterdir() if '.tmp.' in p.name]
    # 沒有 Content-Length 的超大分塊請求：讀進內存之前就拒絕
    # 測試客戶端會替能回退的流自動補上長度，所以這裡自己造請求：不帶長度、標明以流結束為準
    from werkzeug.test import EnvironBuilder
    wsgi = EnvironBuilder(path=url(), method='POST', content_type='text/plain').get_environ()
    wsgi.pop('CONTENT_LENGTH', None)
    wsgi['wsgi.input'] = __import__('io').BytesIO(b'x' * 200000)
    wsgi['wsgi.input_terminated'] = True
    big = client.open(wsgi)
    assert big.status_code == 413 and big.headers['Access-Control-Allow-Origin'] == '*'
    declared = client.post(url(), data=b'x' * 200000, content_type='text/plain')
    assert declared.status_code == 413
    # 管理端的刪除必須是 JSON 請求（跨站表單發不出來）
    assert client.patch('/api/projects', data=json.dumps({'myterms': 'a', 'delete': ['x']}), content_type='text/plain').status_code == 400


def test_damaged_file_is_never_overwritten_and_does_not_break_the_list(client, tmp_path):
    post(client, [item('aaaaaa', '軍議', '軍事會議')])
    for damaged in ('not json', '[]', '{"items": []}'):
        (tmp_path / 'myterms_a.json').write_text(damaged, encoding='utf-8')
        assert post(client, [item('bbbbbb', '陣', '陣法')]).status_code == 500       # 不收，也不把壞文件蓋成新的
        assert (tmp_path / 'myterms_a.json').read_text(encoding='utf-8') == damaged
        listed = client.get('/api/projects')
        assert listed.status_code == 200 and listed.get_json()['projects']['a']['myTermCount'] == 0   # 項目列表照常打開
        assert client.get('/api/projects?myterms=a').status_code == 500


def test_csv_blocks_formula_tricks(client):
    post(client, [item('aaaaaa', '-1+1', '@SUM(A1)'), item('bbbbbb', '＝1+1', 'a;=1+1'), item('cccccc', '\ufeff=2', '正常')])
    text = client.get('/api/projects?myterms=a&format=csv').get_data(as_text=True)
    for cell in ('"\'-1+1"', '"\'@SUM(A1)"', '"\'＝1+1"', '"a;=1+1"', '"\'=2"'):
        assert cell in text, cell


def test_public_endpoints_never_show_submissions(client):
    post(client, [item('aaaaaa', '機密詞', '機密譯名')])
    tool = client.get(f"/api/tool/project/a/{dict_share.project_key(SECRET, 'a')}").get_data(as_text=True)
    assert '機密詞' not in tool and '機密譯名' not in tool
    for path in ('/api/projects/', '/api/Projects?myterms=a', '/api/tool/project/a/myterms'):
        assert client.get(path).status_code in (404, 405), path


def test_registrant_follows_the_entry_not_the_manuscript(client):
    # 沒有顏色的稿件登記的（by 是空的），之後在紅色稿件裡改譯名、再刪除：始終是同一條，不會多出一條，也刪得掉
    post(client, [item('aaaaaa', '軍議', '軍事會議', by='')], color='')
    post(client, [item('aaaaaa', '軍議', '軍議會', by='')], color='紅色')
    assert [(r['uid'], r['zh'], r['by']) for r in listing(client)] == [('|aaaaaa', '軍議會', '')]
    post(client, [{'id': 'aaaaaa', 'by': '', 'del': True}], color='紅色')
    assert listing(client) == []
    # 這一條根本沒帶登記者時，才用整批的顏色
    post(client, [{'id': 'bbbbbb', 'ja': '陣', 'zh': '陣法'}], color='橙色')
    assert [(r['uid'], r['by']) for r in listing(client)] == [('橙色|bbbbbb', '橙色')]


def test_admin_delete_on_damaged_file_reports_failure(client, tmp_path):
    post(client, [item('aaaaaa', '軍議', '軍事會議')])
    (tmp_path / 'myterms_a.json').write_text('not json', encoding='utf-8')
    resp = client.patch('/api/projects', json={'myterms': 'a', 'delete': ['紅色|aaaaaa']})
    assert resp.status_code == 500
    assert (tmp_path / 'myterms_a.json').read_text(encoding='utf-8') == 'not json'
