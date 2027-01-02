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
    (tmp_path / 'deploy').mkdir()
    for name in ('render_nginx.sh', 'nginx.conf.template', 'nginx.link.conf.template', 'deploy/env.sh'):
        shutil.copy(ROOT / name, tmp_path / name)

    def run(extra=''):
        (tmp_path / 'deploy.env').write_text(BASE + extra, encoding='utf-8')
        for old in ('nginx.conf', 'nginx.link.conf'):
            (tmp_path / old).unlink(missing_ok=True)
        done = subprocess.run(['bash', str(tmp_path / 'render_nginx.sh')], capture_output=True, text=True)
        return done, tmp_path

    return run


def locations(conf):
    """配置里每个 location 的内容，按它的匹配写法取"""
    return {m.group(1).strip(): m.group(2) for m in re.finditer(r'^\s*location\s+([^{]+?)\s*\{([^}]*)\}', conf, re.M)}


ADMIN_FILE = 'auth_basic_user_file /etc/nginx/transtool-py.htpasswd;'


def test_without_link_only_the_main_site_is_rendered(render):
    done, folder = render('export LINK_SERVER_NAME=""\nexport LINK_PORT=""\n')
    assert done.returncode == 0, done.stderr
    main = (folder / 'nginx.conf').read_text(encoding='utf-8')
    assert 'server_name 192.0.2.1 localhost;' in main and 'root /srv/app/frontend;' in main
    assert not re.search(r'__[A-Z_]+__', main)
    assert not (folder / 'nginx.link.conf').exists()
    # 服务名、端口、路径都没填：用原来的值
    blocks = locations(main)
    assert 'proxy_pass http://127.0.0.1:5000/api/;' in blocks['^~ /transtool-py/api/']
    assert 'sites-available/transtool-py' in done.stdout
    # 管理页和两个管理接口要管理员账号；检查页和它的接口不要账号
    for admin in ('= /transtool-py/croky.html', '= /transtool-py/api/projects', '= /transtool-py/api/reload-config'):
        assert ADMIN_FILE in blocks[admin], admin
    assert main.count('auth_basic_user_file') == 3


def test_service_port_and_path_come_from_the_config(render):
    done, folder = render('export SERVICE_NAME="babacat"\nexport BACKEND_PORT="5001"\nexport CHECK_PATH="paw"\n')
    assert done.returncode == 0, done.stderr
    main = (folder / 'nginx.conf').read_text(encoding='utf-8')
    assert 'transtool-py/' not in main and '127.0.0.1:5000' not in main
    assert 'location ^~ /paw/api/ {' in main and 'location = /paw/croky.html {' in main
    assert 'proxy_pass http://127.0.0.1:5001/api/;' in main
    assert 'sites-available/babacat ' in done.stdout
    # 管理员的账号文件跟着服务名走：同一台机器上的两份各用各的
    assert main.count('auth_basic_user_file /etc/nginx/babacat.htpasswd;') == 3 and 'transtool-py.htpasswd' not in main


def test_link_site_is_rendered_when_both_values_are_set(render):
    done, folder = render('export LINK_SERVER_NAME="cat.example.com"\nexport LINK_PORT="9443"\n')
    assert done.returncode == 0, done.stderr
    link = (folder / 'nginx.link.conf').read_text(encoding='utf-8')
    assert not re.search(r'__[A-Z_]+__', link), '还有没填的占位值'
    assert 'listen 9443 ssl http2;' in link and 'server_name cat.example.com;' in link
    # 证书目录默认是 certbot 的位置；工具页面直接指向「已发布」的那一份所在的目录
    assert 'ssl_certificate     /etc/letsencrypt/live/cat.example.com/fullchain.pem;' in link
    assert f'root {folder}/data/tool_release;' in link
    # 这个地址下有译稿台、检查页和管理页，其他路径 404；路径没填时译稿台在 /loaf/，检查页沿用默认的路径
    assert re.findall(r'^\s*location\s+(.+?)\s*\{', link, re.M) == [
        '= /loaf', '= /loaf/', '/api/tool/', '= /transtool-py', '^~ /transtool-py/api/tool/', '^~ /transtool-py/api/', '= /transtool-py/croky.html',
        '= /transtool-py/api/projects', '= /transtool-py/api/reload-config', '= /transtool-py/index.html', '/transtool-py/', '/']
    assert 'alias /srv/app/frontend/croky.html;' in link and 'alias /srv/app/frontend/;' in link
    # 全站要共用账号（写在 server 这一层，不在任何 location 里）；管理页和两个管理接口只认管理员账号，别处不认
    blocks, outside = locations(link), re.sub(r'location\s+[^{]+\{[^}]*\}', '', link)
    assert outside.count('auth_basic_user_file /etc/nginx/babacat-link.htpasswd;') == 1
    admin = {'= /transtool-py/croky.html', '= /transtool-py/api/projects', '= /transtool-py/api/reload-config'}
    assert {name for name, body in blocks.items() if 'auth_basic' in body} == admin
    assert all(ADMIN_FILE in blocks[name] for name in admin)
    # 登录用的账号不往后端传：请求头只在 server 这一层写一次，各个转发的地方都不另写（另写了这一层的就不生效）
    assert outside.count('proxy_set_header Authorization "";') == 1
    assert not any('proxy_set_header' in body for body in blocks.values())
    assert {name for name, body in blocks.items() if 'proxy_pass' in body} == {
        '/api/tool/', '^~ /transtool-py/api/', '= /transtool-py/api/projects', '= /transtool-py/api/reload-config'}
    # 译稿台的接口不能从检查页的接口那边绕进去（那边的日志不遮密钥）
    assert blocks['^~ /transtool-py/api/tool/'].strip() == 'return 404;'
    assert 'limit_req zone=babacat_link' in outside and blocks['/'].strip() == 'return 404;'
    # 访问日志里的密钥记成 "-"（前面带别的路径的、后面又接一段同样写法的也一样）；别的地址原样
    assert 'map $uri $babacat_link_log_uri {' in link
    pattern = re.compile(re.search(r'^\s*~(\S+)\s+"\$head-\$tail\$is_args\$args";', link, re.M).group(1).replace('(?<', '(?P<'))
    for uri in ('/api/tool/project/g/KEY', '/api/tool/project/g/KEY/terms', '/transtool-py/api/tool/project/g/KEY/a',
                '/api/tool/project/g/KEY/api/tool/project/a/b'):
        hit = pattern.match(uri)
        assert hit and 'KEY' not in hit.group('head') + '-' + hit.group('tail'), uri
    assert not pattern.match('/transtool-py/api/health') and not pattern.match('/loaf/')
    assert 'sites-available/babacat-link' in done.stdout


def test_link_site_uses_the_configured_paths_and_port(render):
    done, folder = render('export LINK_SERVER_NAME="cat.example.com"\nexport LINK_PORT="9443"\n'
                          'export SERVICE_NAME="babacat"\nexport BACKEND_PORT="5001"\nexport CHECK_PATH="paw"\nexport LOAF_PATH="desk"\n')
    assert done.returncode == 0, done.stderr
    link = (folder / 'nginx.link.conf').read_text(encoding='utf-8')
    assert link.count('auth_basic_user_file /etc/nginx/babacat.htpasswd;') == 3 and 'transtool-py.htpasswd' not in link
    assert 'location = /desk/ {' in link and 'location ^~ /paw/api/ {' in link and 'location = /paw/croky.html {' in link
    assert 'transtool-py/' not in link and '/loaf' not in link
    assert '127.0.0.1:5000' not in link and link.count('http://127.0.0.1:5001') == 4
    # 不带斜杠的地址转过去时，问号后面的内容（比如 ?project=）要带上
    assert 'return 301 /paw/index.html$is_args$args;' in link and 'return 301 /desk/$is_args$args;' in link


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
    'export LINK_SERVER_NAME="cat.example.com"\nexport LINK_PORT="5001"\nexport BACKEND_PORT="5001"\n',   # 和后端端口相同
    'export LINK_SERVER_NAME="cat.example.com"\nexport LINK_PORT="9443"\nexport LOAF_PATH="a/b"\n',
    'export LINK_SERVER_NAME="cat.example.com"\nexport LINK_PORT="9443"\nexport LOAF_PATH="api"\n',       # 会盖住接口
    'export LINK_SERVER_NAME="cat.example.com"\nexport LINK_PORT="9443"\nexport CHECK_PATH="paw"\nexport LOAF_PATH="paw"\n',
])
def test_bad_link_values_are_refused(render, extra):
    done, folder = render(extra)
    assert done.returncode != 0 and '错误' in done.stderr
    assert not (folder / 'nginx.link.conf').exists()


@pytest.mark.parametrize('extra', [
    'export BACKEND_PORT="80"\n', 'export BACKEND_PORT="abc"\n', 'export SERVICE_NAME="a b"\n', 'export SERVICE_NAME="x; rm"\n',
    'export CHECK_PATH="a/b"\n', 'export CHECK_PATH="../x"\n', 'export CHECK_PATH="api"\n',
])
def test_bad_service_values_are_refused(render, extra):
    done, folder = render(extra)
    assert done.returncode != 0 and '错误' in done.stderr
    assert not (folder / 'nginx.conf').exists()
