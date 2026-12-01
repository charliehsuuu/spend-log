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
ESUN_ROW = re.compile(r'^(\d{2})/(\d{2}) (\d{2})/(\d{2})(.+)$')
ESUN_AMT = re.compile(r'TWD\s*(-?[\d,]+)\s*$')


def parse_esun(text):
    m = re.search(r'這是您\s*(\d{4})年(\d{1,2})月\s*信用卡帳單', text)
    if not m:
        raise SystemExit('找不到玉山帳單月份')
    sy, sm = int(m.group(1)), int(m.group(2))
    total = re.search(r'TWD\s+[\d,]+\s+([\d,]+)\s+[\d,]+\s+[\d,]+', text)  # 上期未繳 本期新增 本期應繳 最低應繳
    rows, skipped = [], []
    in_detail = False
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith('本期回饋') or line.startswith('本期消費明細'):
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


def parse_ctbc(text):
    raise SystemExit('中信帳單的格式還沒寫：等第一份解鎖的中信帳單，看過版面再補（SPEC 第 4.2 節【待確認】）。')


def parse(path):
    text = pdf_text(path)
    if '玉山' in text[:3000]:
        return parse_esun(text)
    if '富邦' in text:
        return parse_fubon(text)
    if '中國信託' in text or '中信' in text:
        return parse_ctbc(text)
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
            'rows': [{k: r[k] for k in ('date', 'amount', 'merchant', 'card') if k in r} for r in st['rows']],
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
        tag = f"［{STATUS.get(r.get('status'), r.get('status'))}］" if server else ''
        cat = f"　{r.get('category', '')}" if server else ''
        fee = f"（含手續費 {r['fee']}）" if r.get('fee') else ''
        print(f"  {tag}{r['date']}  {r['amount']:>7,}  {r['merchant']}{fee}{cat}")
    total = sum(r['amount'] for r in st['rows'])
    if st.get('statementTotal') is not None:
        ok = total == st['statementTotal']
        print(f"金額核對：各筆加總 {total:,}，帳單本期新增 {st['statementTotal']:,} → {'相符' if ok else '不相符！'}")
        return ok
    print(f'各筆加總 {total:,}（帳單上找不到本期新增金額，無法核對）')
    return False


def main():
    if len(sys.argv) != 3 or sys.argv[1] not in ('show', 'check', 'import'):
        print(__doc__)
        sys.exit(2)
    cmd, path = sys.argv[1], Path(sys.argv[2]).expanduser()
    st = parse(path)
    if cmd == 'show':
        show(st)
        return
    ok = show(st)
    if not ok:
        raise SystemExit('金額對不起來，先不送（請把這份帳單給 Claude 看）')
    res = post(st, dry=(cmd == 'check'))
    print(res.get('message', ''))
    if res.get('rows'):
        show(st, res)
    if not res.get('ok'):
        sys.exit(1)


if __name__ == '__main__':
    main()
