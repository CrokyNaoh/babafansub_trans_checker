"""config.py 从 deploy.env 读后端端口和检查页的路径。不读真实的 deploy.env，用假的内容顶替。"""
import os
import subprocess
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import config  # noqa: E402


@pytest.fixture
def deploy_env(monkeypatch):
    def use(values):
        monkeypatch.setattr(config, '_parse_deploy_env_file', lambda _path: dict(values))
        config._load_deploy_env()

    yield use
    monkeypatch.undo()
    config._load_deploy_env()   # 换回真实的配置，不影响别的测试


def test_defaults_are_the_old_values(deploy_env):
    deploy_env({'PUBLIC_ORIGIN': 'http://192.0.2.1'})
    assert config._backend_port() == 5000
    assert config.CHECK_PATH == 'transtool-py'
    assert config.get_public_app_base_url() == 'http://192.0.2.1/transtool-py/index.html'


def test_port_and_path_come_from_deploy_env(deploy_env):
    deploy_env({'PUBLIC_ORIGIN': 'https://cat.example.com:9443/', 'BACKEND_PORT': '5001', 'CHECK_PATH': 'paw'})
    assert config._backend_port() == 5001
    assert config.get_public_app_base_url() == 'https://cat.example.com:9443/paw/index.html'


@pytest.mark.parametrize('values', [
    {'BACKEND_PORT': ''}, {'BACKEND_PORT': '80'}, {'BACKEND_PORT': 'abc'}, {'BACKEND_PORT': '99999'},
])
def test_bad_port_falls_back_to_the_default(deploy_env, values):
    deploy_env(values)
    assert config._backend_port() == 5000


@pytest.mark.parametrize('path', ['', 'a/b', '../x', 'a b'])
def test_bad_path_falls_back_to_the_default(deploy_env, path):
    deploy_env({'CHECK_PATH': path})
    assert config.CHECK_PATH == 'transtool-py'


def test_tool_url_exists_only_with_a_link_site(deploy_env):
    deploy_env({})
    assert config.get_tool_url() == ''
    deploy_env({'LINK_SERVER_NAME': 'cat.example.com'})
    assert config.get_tool_url() == ''
    deploy_env({'LINK_SERVER_NAME': 'cat.example.com', 'LINK_PORT': '9443'})
    assert config.get_tool_url() == 'https://cat.example.com:9443/loaf/'
    deploy_env({'LINK_SERVER_NAME': 'cat.example.com', 'LINK_PORT': '9443', 'LOAF_PATH': 'desk'})
    assert config.get_tool_url() == 'https://cat.example.com:9443/desk/'


# ---------- deploy/env.sh：各个脚本共用的那一份默认值和检查 ----------
ENV_SH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'deploy', 'env.sh')


def source_env_sh(tmp_path, deploy_env_text=None, inherited=None):
    """在临时目录里放一份 env.sh（和可选的 deploy.env），source 它并打印三个值"""
    (tmp_path / 'deploy').mkdir()
    (tmp_path / 'deploy' / 'env.sh').write_text(open(ENV_SH, encoding='utf-8').read(), encoding='utf-8')
    if deploy_env_text is not None:
        (tmp_path / 'deploy.env').write_text(deploy_env_text, encoding='utf-8')
    (tmp_path / 'show.sh').write_text('source deploy/env.sh\necho "$SERVICE_NAME|$BACKEND_PORT|$CHECK_PATH"\n', encoding='utf-8')
    return subprocess.run(['bash', 'show.sh'], cwd=tmp_path, capture_output=True, text=True, env={**os.environ, **(inherited or {})})


@pytest.mark.parametrize('text', [None, '', 'export SERVICE_NAME=""\nexport BACKEND_PORT=""\nexport CHECK_PATH=""\n'])
def test_shell_defaults_are_the_old_values(tmp_path, text):
    done = source_env_sh(tmp_path, text)
    assert done.returncode == 0, done.stderr
    assert done.stdout.strip() == 'transtool-py|5000|transtool-py'


def test_shell_values_come_from_deploy_env(tmp_path):
    done = source_env_sh(tmp_path, 'export SERVICE_NAME="babacat"\nexport BACKEND_PORT="5001"\nexport CHECK_PATH="paw"\n')
    assert done.stdout.strip() == 'babacat|5001|paw'


@pytest.mark.parametrize('line', [
    'export SERVICE_NAME="a b"', 'export SERVICE_NAME="x; rm"', 'export BACKEND_PORT="80"', 'export BACKEND_PORT="abc"',
    'export BACKEND_PORT="99999"', 'export CHECK_PATH="a/b"', 'export CHECK_PATH="../x"', 'export CHECK_PATH="api"',
])
def test_shell_refuses_bad_values(tmp_path, line):
    done = source_env_sh(tmp_path, line + '\n')
    assert done.returncode != 0 and '错误' in done.stderr and done.stdout == ''


def test_shell_ignores_same_named_variables_from_the_terminal(tmp_path):
    done = source_env_sh(tmp_path, '', inherited={'SERVICE_NAME': 'other', 'BACKEND_PORT': '6000', 'CHECK_PATH': 'x'})
    assert done.stdout.strip() == 'transtool-py|5000|transtool-py'


def test_shell_stops_when_deploy_env_cannot_be_read(tmp_path):
    done = source_env_sh(tmp_path, 'export SERVICE_NAME="babacat\nexport BACKEND_PORT="5001"\n')
    assert done.returncode != 0 and done.stdout == ''


def test_python_and_shell_read_the_same_values(tmp_path):
    """行尾带注释、单引号、不带引号：两边读出来要一样，不然后端和 nginx 各用各的端口"""
    text = 'export SERVICE_NAME=babacat\nexport BACKEND_PORT="5001"   # 第二份\nexport CHECK_PATH=\'paw\' # 路径\n'
    done = source_env_sh(tmp_path, text)
    assert done.stdout.strip() == 'babacat|5001|paw'
    data = config._parse_deploy_env_file(tmp_path / 'deploy.env')
    assert (data['SERVICE_NAME'], data['BACKEND_PORT'], data['CHECK_PATH']) == ('babacat', '5001', 'paw')


def test_shell_refuses_a_service_name_that_belongs_to_another_folder(tmp_path):
    """新的一份忘了改服务名：不能去动旧的那一份的服务"""
    units = tmp_path / 'units'
    units.mkdir()
    (units / 'transtool-py.service').write_text('[Service]\nWorkingDirectory=/srv/old/backend\n', encoding='utf-8')
    done = source_env_sh(tmp_path, '', inherited={'SERVICE_UNIT_DIR': str(units)})
    assert done.returncode != 0 and '另一个文件夹' in done.stderr and done.stdout == ''
    # 是自己这个文件夹装的就照常
    (units / 'transtool-py.service').write_text(f'[Service]\nWorkingDirectory={tmp_path}/backend\n', encoding='utf-8')
    (tmp_path / 'deploy' / 'env.sh').unlink()
    (tmp_path / 'deploy').rmdir()
    done = source_env_sh(tmp_path, '', inherited={'SERVICE_UNIT_DIR': str(units)})
    assert done.returncode == 0 and done.stdout.strip() == 'transtool-py|5000|transtool-py'
