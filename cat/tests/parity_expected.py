"""用網站的 checker_core 產生對照基準（輸出 JSON 到 stdout）。用法：python parity_expected.py <checker 倉庫> <data/ 下的術語文件名> <逗號分隔的項目標籤> <csv...>"""
import csv, json, sys, os
repo = sys.argv[1]
sys.path.insert(0, os.path.join(repo, 'backend'))
from checker_core import ExcelChecker, WordIndex

err_full = json.load(open(os.path.join(repo, 'data', 'errDict.json'), encoding='utf-8'))
term = json.load(open(os.path.join(repo, 'data', sys.argv[2]), encoding='utf-8'))
tags = sys.argv[3].split(',')
err = {w: d.get('fix', '') for w, d in err_full['err'].items() if not d.get('tags') or any(t in tags for t in d['tags'])}
ck = ExcelChecker({'err': err, 'warn': err_full['warn'], 'repeat': err_full['repeat'], 'transhint': err_full['transhint']}, term)
err_items = list(err.items()); err_index = WordIndex(w for w, _ in err_items)
warn_items = list(err_full['warn'].items()); repeat = set(err_full['repeat'])
words = term['word']; t_index = WordIndex(ck.fix_content(t['ja']) for t in words); t_set = set(t['ja'] for t in words)
trans = [(w, d) for w, d in err_full['transhint'].items() if w not in t_set]; tr_index = WordIndex(w for w, _ in trans)
out = []
for path in sys.argv[4:]:
    for row in csv.reader(open(path, encoding='utf-8-sig', newline='')):
        if len(row) < 3: continue
        zh, ja = row[1], row[2]
        he, hw, mark = ck._common_row_hints(zh, err_items, err_index, warn_items, repeat)
        c = ck.fix_content(ja)
        out.append({'zh': zh, 'ja': ja, 'err': he, 'warn': hw, 'mark': sorted(mark),
                    'terms': [words[i]['ja'] for i in t_index.find(c)], 'trans': [trans[i][0] for i in tr_index.find(c)]})
json.dump({'tags': tags, 'terms': words, 'rows': out}, sys.stdout, ensure_ascii=False)
