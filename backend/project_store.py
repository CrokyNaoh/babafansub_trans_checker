"""
projects.json 的读写：目前只支持修改项目的隐藏状态
"""

import json
import os
import re
import shutil
import tempfile

HIDDEN_PRIORITY = -1
# 隐藏时记下原来的 priority，取消隐藏时还原
SAVED_PRIORITY_KEY = 'priorityBeforeHide'

# json.dumps 输出里的原始换行只会出现在结构处，所以这里只会匹配到纯字符串数组
_STR = r'"(?:[^"\\\n]|\\.)*"'
_STRING_ARRAY = re.compile(rf'\[\n\s+({_STR}(?:,\n\s+{_STR})*)\n\s+\]')


def normalize_priority(project):
    """将 priority 统一转换为数字，非法值按 0 处理"""
    raw_priority = project.get('priority')
    if raw_priority is None:
        return 0
    try:
        return int(raw_priority)
    except (TypeError, ValueError):
        return 0


def with_hidden(project, hidden):
    """返回设置了隐藏状态的新项目配置，不修改传入的对象"""
    is_hidden = normalize_priority(project) == HIDDEN_PRIORITY
    if hidden == is_hidden:
        return dict(project)

    rest = {k: v for k, v in project.items() if k not in ('priority', SAVED_PRIORITY_KEY)}
    if hidden:
        saved = {SAVED_PRIORITY_KEY: project['priority']} if 'priority' in project else {}
        return {**rest, 'priority': HIDDEN_PRIORITY, **saved}
    if SAVED_PRIORITY_KEY in project:
        return {**rest, 'priority': project[SAVED_PRIORITY_KEY]}
    return rest


def format_config(data):
    """缩进 2 格，字符串数组（tags）保持在同一行，方便手工编辑"""
    text = json.dumps(data, ensure_ascii=False, indent=2)
    return _STRING_ARRAY.sub(lambda m: '[' + re.sub(r',\n\s+', ', ', m.group(1)) + ']', text) + '\n'


def write_atomic(path, text):
    """先写同目录临时文件再替换，中途失败不会损坏原文件"""
    fd, tmp_path = tempfile.mkstemp(dir=os.path.dirname(path), prefix='.projects-', suffix='.json')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        shutil.copymode(path, tmp_path)
        os.replace(tmp_path, path)
    except BaseException:
        os.unlink(tmp_path)
        raise


def set_project_hidden(path, project_id, hidden):
    """
    修改 projects.json 中一个项目的隐藏状态，返回修改后的全部项目。
    每次都以磁盘上的文件为准，避免覆盖手工编辑的内容。
    调用方负责加锁。

    Raises:
        KeyError: 项目不存在
        OSError, ValueError: 文件读写失败或不是合法 JSON
    """
    with open(path, 'r', encoding='utf-8') as f:
        data = json.load(f)
    projects = data['projects']
    updated = with_hidden(projects[project_id], hidden)
    if updated == projects[project_id]:
        return projects
    new_projects = {**projects, project_id: updated}
    write_atomic(path, format_config({**data, 'projects': new_projects}))
    return new_projects
