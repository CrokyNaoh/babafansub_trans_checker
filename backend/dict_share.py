"""
供本機翻譯工具讀取詞庫的只讀地址。

- 錯詞庫：公開只讀，全組共用的規範。
- 各項目的術語：地址裡帶一段隨機串，由服務器上的密鑰和項目 ID 算出。
  只有在需要密碼的管理頁裡才看得到完整地址；不知道隨機串的人無法下載，也無法藉此試出有哪些項目。

密鑰保存在 data 目錄（不入庫），第一次啟動時自動生成。
"""

import hashlib
import hmac
import json
import os
import secrets

SECRET_FILE = 'dict_share_secret.json'
TOKEN_LEN = 24
_MIN_SECRET_LEN = 32


def _read_secret(path):
    with open(path, 'r', encoding='utf-8') as f:
        secret = json.load(f)['secret']
    if not isinstance(secret, str) or len(secret) < _MIN_SECRET_LEN:
        raise ValueError('secret too short')
    return secret


def load_or_create_secret(data_folder, logger=None):
    """
    讀取密鑰；文件不存在或內容損壞時生成新的（舊的術語地址隨之失效，需要到管理頁重新複製）。
    文件存在卻讀不了、或目錄寫不進去時，不覆蓋文件，也不讓整個服務起不來：
    這次運行改用臨時密鑰（術語地址暫時不可用），並記下錯誤。
    """
    path = os.path.join(data_folder, SECRET_FILE)
    try:
        return _read_secret(path)
    except FileNotFoundError:
        pass
    except (ValueError, KeyError, TypeError):
        if logger:
            logger.warning('術語地址的密鑰文件損壞，重新生成；舊的術語地址全部失效')
    except OSError as e:
        if logger:
            logger.error(f'術語地址的密鑰文件讀取失敗（{e}），本次運行使用臨時密鑰，術語地址暫不可用')
        return secrets.token_hex(32)
    secret = secrets.token_hex(32)
    # 臨時文件也以 .json 結尾，和正式文件一樣不會被提交進版本庫
    tmp = os.path.join(data_folder, f'dict_share_secret.{os.getpid()}.tmp.json')
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            json.dump({'secret': secret}, f)
        os.replace(tmp, path)
    except OSError as e:
        if logger:
            logger.error(f'術語地址的密鑰文件寫入失敗（{e}），本次運行使用臨時密鑰，重啟後術語地址會變')
        try:
            os.remove(tmp)
        except OSError:
            pass
    return secret


def term_token(secret, project_id):
    """某個項目術語地址裡的隨機串"""
    digest = hmac.new(secret.encode('utf-8'), project_id.encode('utf-8'), hashlib.sha256)
    return digest.hexdigest()[:TOKEN_LEN]


def token_matches(secret, project_id, token):
    """用固定時間比較，避免從響應快慢猜出隨機串"""
    if not isinstance(token, str):
        return False
    # 先轉成字節再比：地址裡若帶非 ASCII 字符，直接比字符串會拋異常
    return hmac.compare_digest(term_token(secret, project_id).encode('utf-8'), token.encode('utf-8'))


def term_share_path(secret, project_id):
    """相對於 /api/ 的術語地址"""
    return f'dict/term/{project_id}/{term_token(secret, project_id)}'
