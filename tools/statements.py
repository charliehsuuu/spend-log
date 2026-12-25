#!/usr/bin/env python3
"""
信用卡帳單匯入（SPEC 第 4.2 節）：讀「沒有密碼」的帳單 PDF，列出每筆消費，確認後送到 Apps Script。

用法（在專案資料夾執行）：
  python3 tools/statements.py show   <帳單.pdf>   只解析、列出（不連網）
  python3 tools/statements.py check  <帳單.pdf>   試跑：伺服器標出哪幾筆是新的、哪幾筆通知信已記過（不寫入）
  python3 tools/statements.py import <帳單.pdf>   真的寫入 App

- 帳單 PDF 有密碼：由 Charlie 自己在預覽程式輸入密碼、另存沒密碼的版本；這支程式不處理密碼。
- 通行碼從 Mac 鑰匙圈讀（spend-log-shortcut），網址從 .env 的 SPEND_LOG_WEBAPP_URL 讀；都不會印出來。
- 日期一律用「刷卡那天」（消費日）；保費分期用該期入帳日。銀行扣款（繳款）不記；國外交易服務費併進前一筆消費。
- 解析完會核對：每筆加總要等於帳單上的「本期新增」金額，不相等就不送。
"""
import json
import os
import re
import subprocess
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


# ---------- 讀 PDF ----------
def pdf_text(path):
    from pypdf import PdfReader  # 只在需要時載入
    r = PdfReader(str(path))
    if r.is_encrypted:
        raise SystemExit('這份 PDF 還有密碼：請先用預覽程式打開（自己輸入密碼）→ 檔案 → 列印 → PDF → 儲存為 PDF，再用新存的那份。')
    return '\n'.join((p.extract_text() or '') for p in r.pages)


def to_int(s):
    return int(round(float(s.replace(',', ''))))


def pick_year(month, mm, stmt_year, stmt_month):
    """帳單上只有月／日：取離帳單月份最近的那一年（跨年的帳單也對）"""
    y = stmt_year
    if mm - stmt_month > 6:
        y -= 1
    elif stmt_month - mm > 6:
        y += 1
    return y


# ---------- 玉山 ----------
ESUN_ROW = re.compile(r'^(\d{2})/(\d{2}) ?(\d{2})/(\d{2})(.+)$')  # 舊版帳單兩個日期黏在一起
ESUN_AMT = re.compile(r'TWD\s*(-?[\d,]+)\s*$')


def parse_esun(text):
    m = re.search(r'這是您\s*(\d{3,4})年(\d{1,2})月\s*信用卡帳單', text)  # 西元或民國年
    if not m:
        raise SystemExit('找不到玉山帳單月份')
    sy, sm = int(m.group(1)), int(m.group(2))
    if sy < 1911:
        sy += 1911
    total = re.search(r'TWD\s+[\d,]+\s+([\d,]+)\s+[\d,]+\s+[\d,]+', text)  # 上期未繳 本期新增 本期應繳 最低應繳
    rows, skipped = [], []
    in_detail = False
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith(('本期回饋', '本期費用', '本期消費明細')):
            in_detail = True
            continue
        if line.startswith('本期合計'):
            break
        if not in_detail:
            continue
        g = ESUN_ROW.match(line)
        if not g:
            continue
        desc_amt = g.group(5)
        a = ESUN_AMT.search(desc_amt)
        if not a:
            skipped.append(line)  # 例：（未到期分期金額…）說明列
            continue
        amount = to_int(a.group(1))
        desc = desc_amt[:a.start()].strip()
        desc = re.sub(r'TWD\s*[\d,]+$', '', desc).strip()                      # 分期列：TWD 總額TWD 本期 → 去掉總額
        desc = re.sub(r'\s+\d{2}/\d{2}\s+[A-Z]{3}\s*[\d,.]+$', '', desc).strip()  # 國外：折算日 幣別 外幣金額
        merchant = re.split(r'\s{2,}', desc.replace('　', ' '))[0].strip()
        installment = re.search(r'分\d+期之第\d+期', desc)
        mm, dd = (int(g.group(3)), int(g.group(4))) if installment else (int(g.group(1)), int(g.group(2)))
        date = f'{pick_year(None, mm, sy, sm)}-{mm:02d}-{dd:02d}'
        if '國外交易服務費' in merchant and rows and rows[-1]['date'] == date:
            rows[-1]['amount'] += amount
            rows[-1]['fee'] = rows[-1].get('fee', 0) + amount
            continue
        if installment:
            merchant = re.sub(r'\s*分(\d+)期之第(\d+)期', r'（第\2/\1期）', desc.replace('　', ' ')).strip()
        rows.append({'date': date, 'amount': amount, 'merchant': merchant})
    return {'bank': 'esun', 'month': f'{sy}-{sm:02d}', 'rows': rows, 'skipped': skipped,
            'statementTotal': to_int(total.group(1)) if total else None}


# ---------- 富邦 ----------
FUBON_ROW = re.compile(r'^(\d{3})/(\d{2})/(\d{2})(.+?)\s(\d{3})/(\d{2})/(\d{2})\s+(.+)$')


def parse_fubon(text):
    m = re.search(r'(\d{3})/(\d{2})/(\d{2})', text)  # 第一個完整日期是結帳日
    if not m:
        raise SystemExit('找不到富邦帳單結帳日')
    month = f'{int(m.group(1)) + 1911}-{m.group(2)}'
    total = re.search(r'\n\s*([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s*\n', text)  # 前期 繳退 調整 本期新增 本期應繳
    rows, skipped = [], []
    for raw in text.splitlines():
        line = raw.strip()
        g = FUBON_ROW.match(line)
        if not g:
            continue
        nums = re.findall(r'-?[\d,]+(?:\.\d+)?', g.group(8))
        if not nums:
            skipped.append(line)
            continue
        amount = to_int(nums[-1])
        merchant = g.group(4).strip()
        if '繳款' in merchant:
            skipped.append(line)
            continue
        date = f'{int(g.group(1)) + 1911}-{g.group(2)}-{g.group(3)}'
        if '國外交易服務費' in merchant and rows and rows[-1]['date'] == date:
            rows[-1]['amount'] += amount
            rows[-1]['fee'] = rows[-1].get('fee', 0) + amount
            continue
        rows.append({'date': date, 'amount': amount, 'merchant': merchant})
    return {'bank': 'fubon', 'month': month, 'rows': rows, 'skipped': skipped,
            'statementTotal': to_int(total.group(4)) if total else None}


# ---------- 中信（整份是圖片，用 Mac 內建文字辨識）----------
ROC_DATE = re.compile(r'^(\d{3})/(\d{2})/(\d{2})$')
NUM = re.compile(r'^[-−]?[\d,]+$')


def ocr_obs(path):
    """跑 tools/ocr_pdf.swift（兩輪），去掉兩輪重複辨識到的同一個字"""
    r = subprocess.run(['swift', str(ROOT / 'tools' / 'ocr_pdf.swift'), str(path)],
                       capture_output=True, text=True, timeout=900)
    if r.returncode != 0:
        raise SystemExit('文字辨識失敗：' + r.stderr[-300:])
    out = []
    for o in (json.loads(x) for x in r.stdout.splitlines() if x.strip()):
        o['cy'] = o['y'] + o['h'] / 2
        o['text'] = o['text'].strip()
        if not o['text']:
            continue
        dup = next((q for q in out if q['page'] == o['page'] and abs(q['cy'] - o['cy']) < 0.003
                    and abs(q['x'] - o['x']) < 0.012), None)
        if dup:
            score = lambda s: (2 if ROC_DATE.match(s) or NUM.match(s) else 1, len(s))
            if score(o['text']) > score(dup['text']):  # 留格式正確、比較完整的那個
                dup.update(o)
            continue
        out.append(o)
    return out


def ocr_lines(path):
    """給月份判斷用：依高度粗分成一行一行"""
    obs = ocr_obs(path)
    lines = []
    for page in sorted({o['page'] for o in obs}):
        cur, cur_y = [], None
        for o in sorted((o for o in obs if o['page'] == page), key=lambda o: o['cy']):
            if cur and abs(o['cy'] - cur_y) > 0.0045:
                lines.append(cur)
                cur = []
            if not cur:
                cur_y = o['cy']
            cur.append(o)
        if cur:
            lines.append(cur)
    return [sorted(l, key=lambda o: o['x']) for l in lines], obs, path


def parse_ctbc(lines_and_obs):
    lines, obs = lines_and_obs[0], lines_and_obs[1]
    flat = '\n'.join(' | '.join(o['text'] for o in l) for l in lines)
    m = re.search(r'(\d{3})年(\d{2})月', flat)
    if not m:
        raise SystemExit('找不到中信帳單月份')
    month = f'{int(m.group(1)) + 1911}-{m.group(2)}'
    # 帳單摘要列：結帳日 上期 本期帳款 (循環利息) 已繳 調整退款 本期應繳
    summary = None
    for l in lines:
        texts = [o['text'] for o in l]
        if ROC_DATE.match(texts[0]) and len(texts) >= 5 and all(re.match(r'^[+\-−]?[\d,]+$', t) for t in texts[1:]):
            summary = [to_int(t.replace('+', '').replace('−', '-')) for t in texts[1:]]
            break
    # 欄位位置：從表頭找
    head = {}
    for o in obs:
        for key in ('入帳起息日', '消費暨收費摘要表', '台幣金額', '卡號末四碼', '消費地'):
            if o['text'].startswith(key) and key not in head:
                head[key] = o['x']
    if len(head) < 5:
        raise SystemExit('找不到中信帳單的表頭')
    cols = {
        'd2': (head['入帳起息日'] - 0.006, head['消費暨收費摘要表'] - 0.006),
        'mer': (head['消費暨收費摘要表'] - 0.006, head['台幣金額'] - 0.03),
        'amt': (head['台幣金額'] - 0.03, head['卡號末四碼'] - 0.006),
        'card': (head['卡號末四碼'] - 0.006, head['消費地'] - 0.01),
    }
    # 每一列以「消費日」定位，四個欄位各自裁下來再辨識一次（ocr_cells.swift）
    # 「消費日」欄長得像日期的都算一列（有時辨識成 LO/LL/SLL 這種亂碼，日期再逐格重讀）
    anchors = sorted((o for o in obs if re.fullmatch(r'\S{2,3}/\S{2}/\S{2,3}', o['text'])
                      and o['x'] < cols['d2'][0] and o['x'] > cols['d2'][0] - 0.12),
                     key=lambda o: (o['page'], o['cy']))
    reqs = []
    # 金額欄有底紋，單一裁法常讀不到：用 5 種裁法各讀一次，取多數一致的數字
    # (左右加寬, 右邊加寬, 上下半高, 語言, 上下位移, 黑白門檻)；黑白版去掉底紋，最準
    amt_variants = [(0, 0, 0.0043, 'en', 0, 110), (0, 0, 0.0043, '', 0, 110), (0, 0, 0.0050, 'en', 0, 140),
                    (-0.015, 0.003, 0.0045, 'en', 0, 90), (-0.015, 0.003, 0.0045, '', 0, 140),
                    (0, 0, 0.0043, 'en', 0, None), (-0.03, 0.003, 0.006, '', 0, None)]
    for i, an in enumerate(anchors):
        for k, (x0, x1) in cols.items():
            if k == 'amt':
                for v, (dx0, dx1, dy, lang, sh, thr) in enumerate(amt_variants):
                    q = {'id': f'{i}:amt{v}', 'page': an['page'], 'x0': x0 + dx0, 'x1': x1 + dx1,
                         'y0': an['cy'] + sh - dy, 'y1': an['cy'] + sh + dy, 'lang': lang}
                    if thr:
                        q['bin'] = thr
                    reqs.append(q)
                continue
            reqs.append({'id': f'{i}:{k}', 'page': an['page'], 'x0': x0, 'x1': x1,
                         'y0': an['cy'] - 0.0043, 'y1': an['cy'] + 0.0043})
        reqs.append({'id': f'{i}:d1', 'page': an['page'], 'x0': an['x'] - 0.006, 'x1': cols['d2'][0],
                     'y0': an['cy'] - 0.0043, 'y1': an['cy'] + 0.0043, 'lang': 'en', 'bin': 110})
    # 整條金額欄（轉黑白），每段高 0.10、重疊 0.02，辨識後按高度對回每一列（這個最準，算 3 票）
    for page in sorted({a['page'] for a in anchors}):
        ys = [a['cy'] for a in anchors if a['page'] == page]
        y, top = min(ys) - 0.01, max(ys) + 0.01
        n = 0
        while y < top:
            reqs.append({'id': f'col:{page}:{n}', 'page': page, 'x0': cols['amt'][0], 'x1': cols['amt'][1],
                         'y0': y, 'y1': min(top, y + 0.10), 'lang': 'en', 'bin': 110, 'detail': True})
            y += 0.08
            n += 1
    r = subprocess.run(['swift', str(ROOT / 'tools' / 'ocr_cells.swift'), str(lines_and_obs[2])],
                       input='\n'.join(json.dumps(x) for x in reqs), capture_output=True, text=True, timeout=1800)
    if r.returncode != 0:
        raise SystemExit('逐格辨識失敗：' + r.stderr[-300:])
    cell, colvote = {}, {}
    for x in r.stdout.splitlines():
        if not x.strip():
            continue
        j = json.loads(x)
        if 'items' in j:
            page = int(j['id'].split(':')[1])
            for it in j['items']:
                m2 = re.fullmatch(r'[-−]?\d{1,3}(?:,\d{3})+|[-−]?\d+', it['text'].replace(' ', ''))
                cand = [k for k, a in enumerate(anchors) if a['page'] == page and abs(a['cy'] - it['cy']) < 0.004]
                if m2 and cand:
                    k = min(cand, key=lambda k: abs(anchors[k]['cy'] - it['cy']))
                    colvote.setdefault(k, []).append(m2.group(0).replace('−', '-'))
            continue
        cell[j['id']] = j['text'].strip()
    rows, skipped = [], []
    for i, an in enumerate(anchors):
        g = lambda k: cell.get(f'{i}:{k}', '')
        merchant = re.sub(r'\s+', ' ', g('mer')).strip()
        votes = []
        for v in range(len(amt_variants)):
            nums = re.findall(r'[-−]?\d{1,3}(?:,\d{3})+|[-−]?\d+', g(f'amt{v}'))
            if nums:
                votes.append(nums[-1].replace('−', '-'))
        for c in colvote.get(i, []):
            votes += [c, c, c]
        amt_txt = max(set(votes), key=lambda x: (votes.count(x), -votes.index(x))) if votes else ''
        amt_show = '/'.join(votes)
        card = re.sub(r'\D', '', g('card'))
        line = f"{an['text']} | {g('d2')} | {merchant} | {amt_show} | {g('card')}"
        if any(k in merchant for k in ('扣繳', '繳款', '已收到')):
            skipped.append(line)
            continue
        if card not in ('0564', '3638') or not re.fullmatch(r'-?[\d,]+', amt_txt):
            skipped.append('看不清楚：' + line)
            continue
        d1 = an['text'] if ROC_DATE.match(an['text']) else g('d1').replace(' ', '')
        d2 = g('d2').replace(' ', '')
        if not ROC_DATE.match(d1):
            skipped.append('日期看不清楚：' + line)
            continue
        use = d2 if ('分期' in merchant and ROC_DATE.match(d2)) else d1  # 分期用入帳日
        y, mo, da = ROC_DATE.match(use).groups()
        date = f'{int(y) + 1911}-{mo}-{da}'
        amount = to_int(amt_txt)
        if '國外交易服務費' in merchant and rows and rows[-1]['date'] == date and rows[-1]['card'] == card:
            rows[-1]['amount'] += amount
            rows[-1]['fee'] = rows[-1].get('fee', 0) + amount
            continue
        rows.append({'date': date, 'amount': amount, 'merchant': merchant or '（店名辨識不到）', 'card': card,
                     'votes': votes})
    expected = None
    if summary and len(summary) in (5, 6):
        new, interest = summary[1], (summary[2] if len(summary) == 6 else 0)
        adjust = summary[-2]
        expected = new + interest - adjust
    return {'bank': 'ctbc', 'month': month, 'rows': rows, 'skipped': skipped, 'statementTotal': expected,
            'summary': summary}


def parse(path):
    text = pdf_text(path)
    if '玉山' in text[:3000]:
        return parse_esun(text)
    if '富邦' in text:
        return parse_fubon(text)
    if not text.strip():  # 整份是圖片（中信）：用文字辨識
        lo = ocr_lines(path)
        if any('中國信託' in o['text'] for l in lo[0][:10] for o in l):
            return parse_ctbc(lo)
    raise SystemExit('認不出是哪家銀行的帳單')


# ---------- 送到 Apps Script ----------
def secret():
    r = subprocess.run(['security', 'find-generic-password', '-a', 'spend-log', '-s', 'spend-log-shortcut', '-w'],
                       capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit('Mac 鑰匙圈裡找不到通行碼（spend-log-shortcut）')
    return r.stdout.strip()


def webapp_url():
    url = os.environ.get('SPEND_LOG_WEBAPP_URL', '')
    env = ROOT / '.env'
    if not url and env.exists():
        for line in env.read_text(encoding='utf-8').splitlines():
            if line.startswith('SPEND_LOG_WEBAPP_URL='):
                url = line.split('=', 1)[1].strip()
    if not url.startswith('https://script.google.com/macros/s/'):
        raise SystemExit('.env 裡沒有 SPEND_LOG_WEBAPP_URL')
    return url


def post(st, dry):
    body = {'token': secret(), 'action': 'statement', 'bank': st['bank'], 'month': st['month'],
            'rows': [{k: r[k] for k in ('date', 'amount', 'merchant', 'card', 'fee') if k in r} for r in st['rows']],
            'dryRun': dry}
    req = urllib.request.Request(webapp_url(), data=json.dumps(body).encode('utf-8'),
                                 headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=60) as res:  # 302 轉址時 urllib 會改用 GET 取結果
        return json.loads(res.read().decode('utf-8'))


# ---------- 輸出 ----------
STATUS = {'new': '新增', 'matched': '已記過', 'imported': '已匯入'}


def show(st, server=None):
    print(f"銀行：{st['bank']}　帳單月份：{st['month']}　共 {len(st['rows'])} 筆")
    by_id = {}
    rows = server['rows'] if server else st['rows']
    for r in rows:
        label = STATUS.get(r.get('status'), r.get('status'))
        if r.get('status') == 'matched' and (r.get('diff') or 0) >= 2:  # 放寬後才配到的，標出來給 Charlie 看
            label += f"（差 {r['diff']} 天）"
        tag = f"［{label}］" if server else ''
        cat = f"　{r.get('category', '')}" if server else ''
        fee = f"（含手續費 {r['fee']}）" if r.get('fee') else ''
        name = r.get('name') or r['merchant']
        flag = '　⚠️ 年費：提醒 Charlie 打給銀行客服要求免收' if '年費' in name and r['amount'] > 0 else ''
        print(f"  {tag}{r['date']}  {r['amount']:>7,}  {name}{fee}{cat}{flag}")
    total = sum(r['amount'] for r in st['rows'])
    if st.get('statementTotal') is not None:
        ok = total == st['statementTotal']
        print(f"金額核對：各筆加總 {total:,}，帳單本期新增 {st['statementTotal']:,} → {'相符' if ok else '不相符！'}")
        return ok
    print(f'各筆加總 {total:,}（帳單上找不到本期新增金額，無法核對）')
    return False


def main():
    args = sys.argv[1:]
    since = None
    if '--from' in args:  # 只送這天以後的（例：中信帳單含上個月下旬，補記時只要某月起）
        k = args.index('--from')
        since = args[k + 1]
        del args[k:k + 2]
    if len(args) != 2 or args[0] not in ('show', 'check', 'import'):
        print(__doc__)
        sys.exit(2)
    cmd, path = args[0], Path(args[1]).expanduser()
    st = parse(path)
    if cmd == 'show':
        show(st)
        return
    ok = show(st)  # 先用整份帳單核對總額
    if not ok:
        raise SystemExit('金額對不起來，先不送（請把這份帳單給 Claude 看）')
    if since:
        st['rows'] = [r for r in st['rows'] if r['date'] >= since]
        print(f'只送 {since} 以後的 {len(st["rows"])} 筆')
    res = post(st, dry=(cmd == 'check'))
    print(res.get('message', ''))
    if res.get('rows'):
        show(st, res)
    if not res.get('ok'):
        sys.exit(1)


if __name__ == '__main__':
    main()
