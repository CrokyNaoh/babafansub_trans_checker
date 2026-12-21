"""
项目隐藏 / 取消隐藏接口测试
运行：在项目根目录执行 backend/venv/bin/python -m pytest tests
"""

import json
import os
import sys

import pytest

BACKEND = os.path.join(os.path.dirname(__file__), '..', 'backend')
sys.path.insert(0, BACKEND)

import app as app_module  # noqa: E402

CONFIG = {
    'note': '其他顶层字段',
    'projects': {
        'a': {'name': '甲', 'tags': ['x', 'y,\\"z']},
        'b': {'name': '乙', 'tags': [], 'priority': 2},
        'h': {'name': '隱', 'priority': -1},
    },
}


@pytest.fixture
def path(tmp_path, monkeypatch):
    p = tmp_path / 'projects.json'
    p.write_text(json.dumps(CONFIG, ensure_ascii=False), encoding='utf-8')
    p.chmod(0o644)
    monkeypatch.setattr(app_module, 'projects_config_path', str(p))
    monkeypatch.setattr(app_module, 'PROJECTS', CONFIG['projects'])
    return p


def patch(**body):
    return app_module.app.test_client().patch('/api/projects', json=body)


def saved(path):
    return json.loads(path.read_text(encoding='utf-8'))


def test_list_separates_hidden(path):
    data = app_module.app.test_client().get('/api/projects').get_json()
    assert set(data['projects']) == {'a', 'b'}
    assert set(data['hiddenProjects']) == {'h'}


def test_hide_writes_file_and_takes_effect(path):
    data = patch(id='a', hidden=True).get_json()
    assert set(data['hiddenProjects']) == {'a', 'h'}
    result = saved(path)
    assert result['projects']['a'] == {**CONFIG['projects']['a'], 'priority': -1}
    assert result['note'] == CONFIG['note']
    assert list(result['projects']) == ['a', 'b', 'h']
    assert path.stat().st_mode & 0o777 == 0o644
    assert [p.name for p in path.parent.iterdir()] == ['projects.json']


@pytest.mark.parametrize('project_id', ['a', 'b'])
def test_hide_then_unhide_restores_original(path, project_id):
    patch(id=project_id, hidden=True)
    patch(id=project_id, hidden=True)  # 重复隐藏不能丢掉原 priority
    patch(id=project_id, hidden=False)
    assert saved(path) == CONFIG


def test_unhide_manually_hidden_project(path):
    data = patch(id='h', hidden=False).get_json()
    assert data['hiddenProjects'] == {}
    assert 'priority' not in saved(path)['projects']['h']


@pytest.mark.parametrize('value', [-1.0, '-1'])
def test_unhide_other_forms_of_hidden_value(path, value):
    path.write_text(json.dumps({'projects': {'h': {'priority': value}}}), encoding='utf-8')
    assert patch(id='h', hidden=False).get_json()['hiddenProjects'] == {}


def test_keeps_manual_edits_not_yet_reloaded(path):
    edited = {**CONFIG, 'projects': {**CONFIG['projects'], 'new': {'name': '新'}}}
    path.write_text(json.dumps(edited), encoding='utf-8')
    assert 'new' in patch(id='a', hidden=True).get_json()['projects']
    assert 'new' in saved(path)['projects']


def test_string_arrays_stay_on_one_line(path):
    patch(id='a', hidden=True)
    assert '"tags": ["x", ' in path.read_text(encoding='utf-8')


@pytest.mark.parametrize('body', [{}, {'id': 'a'}, {'id': 'a', 'hidden': 1}, {'id': ['a'], 'hidden': True}])
def test_bad_params(path, body):
    assert patch(**body).status_code == 400
    assert saved(path) == CONFIG


def test_unknown_project(path):
    assert patch(id='nope', hidden=True).status_code == 404


def test_broken_file_is_not_overwritten(path):
    path.write_text('{oops', encoding='utf-8')
    assert patch(id='a', hidden=True).status_code == 500
    assert path.read_text(encoding='utf-8') == '{oops'
