"""render_nginx.sh：由 deploy.env 和模板生成 nginx 配置。在临时目录里跑，不碰真实的 deploy.env。"""
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
BASE = 'export NGINX_SERVER_NAME="192.0.2.1"\nexport FRONTEND_ROOT="/srv/app/frontend"\n'


@pytest.fixture
def render(tmp_path):
    for name in ('render_nginx.sh', 'nginx.conf.template', 'nginx.link.conf.template'):
        shutil.copy(ROOT / name, tmp_path / name)

    def run(extra=''):
        (tmp_path / 'deploy.env').write_text(BASE + extra, encoding='utf-8')
        for old in ('nginx.conf', 'nginx.link.conf'):
            (tmp_path / old).unlink(missing_ok=True)
        done = subprocess.run(['bash', str(tmp_path / 'render_nginx.sh')], capture_output=True, text=True)
        return done, tmp_path

    return run


def test_without_link_only_the_main_site_is_rendered(render):
    done, folder = render('export LINK_SERVER_NAME=""\nexport LINK_PORT=""\n')
    assert done.returncode == 0, done.stderr
    main = (folder / 'nginx.conf').read_text(encoding='utf-8')
    assert 'server_name 192.0.2.1 localhost;' in main and 'root /srv/app/frontend;' in main
    assert not re.search(r'__[A-Z_]+__', main)
    assert not (folder / 'nginx.link.conf').exists()


def test_link_site_is_rendered_when_both_values_are_set(render):
    done, folder = render('export LINK_SERVER_NAME="cat.example.com"\nexport LINK_PORT="9443"\n')
    assert done.returncode == 0, done.stderr
    link = (folder / 'nginx.link.conf').read_text(encoding='utf-8')
    assert not re.search(r'__[A-Z_]+__', link), '还有没填的占位值'
    assert 'listen 9443 ssl http2;' in link and 'server_name cat.example.com;' in link
    # 证书目录默认是 certbot 的位置；工具页面直接指向「已发布」的那一份所在的目录
    assert 'ssl_certificate     /etc/letsencrypt/live/cat.example.com/fullchain.pem;' in link
    assert f'root {folder}/data/tool_release;' in link
    # 这个地址下只有工具页面和工具接口，并且都要账号
    assert 'auth_basic_user_file /etc/nginx/babacat-link.htpasswd;' in link
    assert re.findall(r'^\s*location\s+(.+?)\s*\{', link, re.M) == ['= /', '/api/tool/', '/']
    assert 'limit_req zone=babacat_link' in link and 'proxy_set_header Authorization "";' in link
    assert 'sites-available/babacat-link' in done.stdout


def test_link_cert_dir_can_be_overridden(render):
    done, folder = render('export LINK_SERVER_NAME="cat.example.com"\nexport LINK_PORT="9443"\nexport LINK_CERT_DIR="/etc/ssl/cat/"\n')
    assert done.returncode == 0, done.stderr
    assert 'ssl_certificate_key /etc/ssl/cat/privkey.pem;' in (folder / 'nginx.link.conf').read_text(encoding='utf-8')


@pytest.mark.parametrize('extra', [
    'export LINK_SERVER_NAME="cat.example.com"\n',                              # 只填了域名
    'export LINK_PORT="9443"\n',                                                # 只填了端口
    'export LINK_SERVER_NAME="cat.example.com"\nexport LINK_PORT="443"\n',      # 端口太小
    'export LINK_SERVER_NAME="cat.example.com"\nexport LINK_PORT="abc"\n',
    'export LINK_SERVER_NAME="cat.example.com"\nexport LINK_PORT="９４４３"\n',    # 全角数字
    'export LINK_SERVER_NAME="cat.example.com"\nexport LINK_PORT="5000"\n',    # 后端自己的端口
    'export LINK_SERVER_NAME="a.com; evil"\nexport LINK_PORT="9443"\n',         # 域名里混进别的东西
    'export LINK_SERVER_NAME="cat.example.com"\nexport LINK_PORT="9443"\nexport LINK_CERT_DIR="certs;x"\n',
])
def test_bad_link_values_are_refused(render, extra):
    done, folder = render(extra)
    assert done.returncode != 0 and '错误' in done.stderr
    assert not (folder / 'nginx.link.conf').exists()
