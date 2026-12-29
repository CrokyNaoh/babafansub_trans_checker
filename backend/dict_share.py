"""
供本機翻譯工具讀取詞庫的只讀地址。

- 錯詞庫：全組共用一份，沒有公開的下載地址，要帶任意一個項目的 ID 和它的密鑰才給。
- 各項目的設置與術語：需要「項目密鑰」。每個項目一段，由服務器上的主密鑰和項目 ID 算出，
  寫在派發表格的 info 頁簽裡（項目、密鑰兩行）。只有在需要密碼的管理頁裡才看得到；
  不知道密鑰的人無法讀取，也無法藉此試出有哪些項目。

主密鑰保存在 data 目錄（不入庫），第一次啟動時自動生成。
"""

import hashlib
import hmac
import json
import os
import secrets

SECRET_FILE = 'dict_share_secret.json'
KEY_LEN = 24
_MIN_SECRET_LEN = 32


def _read_secret(path):
    with open(path, 'r', encoding='utf-8') as f:
        secret = json.load(f)['secret']
    if not isinstance(secret, str) or len(secret) < _MIN_SECRET_LEN:
        raise ValueError('secret too short')
    return secret


def load_or_create_secret(data_folder, logger=None):
    """
    讀取主密鑰；文件不存在或內容損壞時生成新的（所有項目的密鑰隨之改變，需要到管理頁重新複製）。
    文件存在卻讀不了、或目錄寫不進去時，不覆蓋文件，也不讓整個服務起不來：
    這次運行改用臨時密鑰（各項目的密鑰暫時對不上），並記下錯誤。
    """
    path = os.path.join(data_folder, SECRET_FILE)
    try:
        return _read_secret(path)
    except FileNotFoundError:
        pass
    except (ValueError, KeyError, TypeError):
        if logger:
            logger.warning('項目密鑰的主密鑰文件損壞，重新生成；所有項目的密鑰隨之改變，需要重新派發')
    except OSError as e:
        if logger:
            logger.error(f'主密鑰文件讀取失敗（{e}），本次運行使用臨時密鑰，各項目的密鑰暫時對不上')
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
            logger.error(f'主密鑰文件寫入失敗（{e}），本次運行使用臨時密鑰，重啟後各項目的密鑰會變')
        try:
            os.remove(tmp)
        except OSError:
            pass
    return secret


def project_key(secret, project_id):
    """某個項目的密鑰"""
    digest = hmac.new(secret.encode('utf-8'), project_id.encode('utf-8'), hashlib.sha256)
    return digest.hexdigest()[:KEY_LEN]


def key_matches(secret, project_id, key):
    """用固定時間比較，避免從響應快慢猜出密鑰"""
    if not isinstance(key, str):
        return False
    # 先轉成字節再比：請求裡若帶非 ASCII 字符，直接比字符串會拋異常
    return hmac.compare_digest(project_key(secret, project_id).encode('utf-8'), key.encode('utf-8'))
