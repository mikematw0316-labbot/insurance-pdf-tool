const express = require('express');
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const archiver = require('archiver');

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(express.static('public'));

const PORT = process.env.PORT || 3456;
const DOWNLOAD_DIR = path.join(__dirname, 'downloads');
const BASE_URL = 'https://insprod.tii.org.tw';

// ── State ────────────────────────────────────────────────────────────────────
let activeSession = null; // { browser, context, page, name, index, jobId }
let currentJob = null;    // { id, names, index, results, dir }

// ── Helpers ──────────────────────────────────────────────────────────────────
function parseSheetUrl(url) {
  const idMatch = url.match(/\/d\/([a-zA-Z0-9_-]+)/);
  const gidMatch = url.match(/[?&#]gid=(\d+)/);
  return { id: idMatch?.[1] ?? null, gid: gidMatch?.[1] ?? '0' };
}

function sanitize(name) {
  return name.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().substring(0, 60);
}

function parseCSV(text) {
  const rows = [];
  let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      if (inQ && text[i + 1] === '"') { field += '"'; i++; }
      else inQ = !inQ;
    } else if (c === ',' && !inQ) {
      row.push(field.trim()); field = '';
    } else if ((c === '\n' || c === '\r') && !inQ) {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field.trim()); field = '';
      if (row.some(f => f)) rows.push(row);
      row = [];
    } else { field += c; }
  }
  if (field || row.length) { row.push(field.trim()); if (row.some(f => f)) rows.push(row); }
  return rows;
}

// ── API: Read Google Sheet ────────────────────────────────────────────────────
app.post('/api/read-sheet', async (req, res) => {
  try {
    const { url } = req.body;
    const { id, gid } = parseSheetUrl(url);
    if (!id) return res.status(400).json({ error: '無效的 Google Sheet URL' });

    const csvUrl = `https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=${gid}`;
    const resp = await fetch(csvUrl, { redirect: 'follow' });
    if (!resp.ok) {
      return res.status(400).json({
        error: '無法讀取試算表（狀態 ' + resp.status + '）\n請確認試算表已設為「知道連結的人可以查看」'
      });
    }

    const text = await resp.text();
    const rows = parseCSV(text);
    if (!rows.length) return res.status(400).json({ error: '試算表為空' });

    const headers = rows[0];
    const data = rows.slice(1).filter(r => r.some(c => c));

    // Auto-detect name column
    const nameColIdx = headers.findIndex(h => /商品名稱|保險名稱|保單名稱|產品名稱|名稱/.test(h));

    res.json({ headers, data, nameColIdx, total: data.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── API: Start Job ────────────────────────────────────────────────────────────
app.post('/api/job/start', (req, res) => {
  const { names } = req.body;
  const filtered = (names || []).map(n => n.trim()).filter(Boolean);
  if (!filtered.length) return res.status(400).json({ error: '名稱清單為空' });

  const jobId = Date.now().toString();
  const dir = path.join(DOWNLOAD_DIR, jobId);
  fs.mkdirSync(dir, { recursive: true });

  currentJob = { id: jobId, names: filtered, index: 0, results: [], dir };
  res.json({ ok: true, jobId, total: filtered.length });
});

// ── API: Get CAPTCHA for current item ────────────────────────────────────────
app.get('/api/job/captcha', async (req, res) => {
  if (!currentJob) return res.status(400).json({ error: 'No active job' });
  if (currentJob.index >= currentJob.names.length) {
    return res.json({ done: true, jobId: currentJob.id });
  }

  // Close previous session
  if (activeSession) {
    try { await activeSession.context.close(); await activeSession.browser.close(); } catch {}
    activeSession = null;
  }

  const name = currentJob.names[currentJob.index];
  try {
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      acceptDownloads: true,
    });
    const page = await context.newPage();

    await page.goto(`${BASE_URL}/Query.aspx`, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // Fill keyword
    await page.locator('input[name="fQueryAll"]').first().fill(name);

    // Screenshot CAPTCHA image
    const captchaEl = page.locator('img[src="bmp.ashx"]');
    await captchaEl.waitFor({ timeout: 10000 });
    const captchaBuf = await captchaEl.screenshot();

    activeSession = { browser, context, page, name };

    res.json({
      name,
      index: currentJob.index,
      total: currentJob.names.length,
      captcha: captchaBuf.toString('base64')
    });
  } catch (e) {
    res.status(500).json({ error: '無法載入查詢頁面：' + e.message });
  }
});

// ── API: Submit CAPTCHA → scrape → download ──────────────────────────────────
app.post('/api/job/process', async (req, res) => {
  if (!currentJob || !activeSession) return res.status(400).json({ error: 'No active session' });

  const { captcha } = req.body;
  const { browser, context, page, name } = activeSession;

  try {
    // Fill CAPTCHA
    await page.locator('input[name="bmpC"]').fill(captcha);

    // Submit form
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }),
      page.evaluate(() => { document.form1.submit(); })
    ]);

    const pageText = await page.innerText('body');

    // Check for CAPTCHA error
    if (/驗證碼.*錯|錯.*驗證碼|驗證碼不正確|請重新輸入/.test(pageText)) {
      try { await context.close(); await browser.close(); } catch {}
      activeSession = null;
      return res.json({ status: 'captcha_error', name, message: '驗證碼錯誤，請重試' });
    }

    // Look for result links → product detail pages
    const productLink = await findLatestProductLink(page);

    if (!productLink) {
      const msg = /查無資料|無資料|no result/i.test(pageText) ? '查無保單資料' : '找不到結果，請確認保險名稱';
      currentJob.results.push({ name, status: 'not_found', message: msg, files: [] });
      currentJob.index++;
      try { await context.close(); await browser.close(); } catch {}
      activeSession = null;
      return res.json({ status: 'not_found', name, message: msg, nextIndex: currentJob.index });
    }

    // Navigate to product detail
    await page.goto(productLink, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // Download the 3 PDF types
    const pdfDir = path.join(currentJob.dir, sanitize(name));
    fs.mkdirSync(pdfDir, { recursive: true });

    const downloaded = await downloadProductPDFs(page, context, pdfDir, name);

    currentJob.results.push({ name, status: 'success', files: downloaded });
    currentJob.index++;
    try { await context.close(); await browser.close(); } catch {}
    activeSession = null;

    return res.json({
      status: 'success',
      name,
      files: downloaded,
      nextIndex: currentJob.index,
      done: currentJob.index >= currentJob.names.length
    });

  } catch (e) {
    console.error('Process error:', e);
    try { await context.close(); await browser.close(); } catch {}
    activeSession = null;
    currentJob.results.push({ name, status: 'error', message: e.message, files: [] });
    currentJob.index++;
    return res.json({
      status: 'error',
      name,
      message: e.message,
      nextIndex: currentJob.index,
      done: currentJob.index >= currentJob.names.length
    });
  }
});

// ── Find the latest product link from results page ───────────────────────────
async function findLatestProductLink(page) {
  return await page.evaluate((base) => {
    // Strategy 1: links with known query/detail patterns
    const patterns = [
      'a[href*="ProductQuery"]',
      'a[href*="Detail"]',
      'a[href*="detail"]',
      'a[href*="product"]',
      'a[href*="Product"]',
      'a[href*=".aspx"]'
    ];

    for (const sel of patterns) {
      const links = [...document.querySelectorAll(sel)];
      const filtered = links.filter(a => {
        const t = a.textContent.trim();
        const h = a.href;
        return t && !h.includes('Query.aspx') && !h.includes('javascript') &&
               !h.includes('Links.aspx') && !h.includes('Default.aspx') &&
               !h.includes('tii.org.tw/tii/') &&
               !['回首頁','首頁','中心首頁','查詢','回上頁','資安及個資政策','隱私權聲明','違規記錄查詢','連結'].includes(t);
      });
      // Take the LAST result (highest version = most recent)
      if (filtered.length) return filtered[filtered.length - 1].href;
    }

    // Strategy 2: all links in the main table area
    const tableCells = document.querySelectorAll('td a[href]');
    for (const a of tableCells) {
      const t = a.textContent.trim();
      const h = a.href;
      if (t.length > 3 && h && !h.includes('javascript') && !h.includes('#') &&
          !['回首頁','首頁','中心首頁','查詢','回上頁'].includes(t)) {
        return h;
      }
    }
    return null;
  }, BASE_URL);
}

// ── Download the 3 PDF types from product detail page ───────────────────────
// Maps page section labels → our output labels
const PDF_SECTION_MAP = [
  { pageLabel: '保險商品內容說明', outputLabel: '商品內容說明' },
  { pageLabel: '保單條款',        outputLabel: '保單條款' },
  { pageLabel: '費率',            outputLabel: '費率' },
];

async function downloadProductPDFs(page, context, dir, insuranceName) {
  const downloaded = [];

  // Build a map: section label → list of Open2.ashx PDF links
  // The page structure is: <tr><td bgcolor="#F9F0DF">LABEL</td></tr>
  //                        <tr><td><a href="Open2.ashx?id=...">FILE.pdf</a></td></tr>
  const pdfMap = await page.evaluate(() => {
    const result = {};
    const rows = [...document.querySelectorAll('tr')];
    let currentLabel = null;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      // Detect label row (has bgcolor F9F0DF cell)
      const labelCell = row.querySelector('td[bgcolor="#F9F0DF"]');
      if (labelCell) {
        currentLabel = labelCell.textContent.trim().replace(/\s+/g, ' ');
        continue;
      }

      // Collect Open2.ashx links in rows after a label
      if (currentLabel) {
        const pdfLinks = [...row.querySelectorAll('a[href*="Open2.ashx"]')];
        if (pdfLinks.length > 0) {
          result[currentLabel] = result[currentLabel] || [];
          pdfLinks.forEach(a => result[currentLabel].push({
            text: a.textContent.trim(),
            href: a.href
          }));
          // Continue collecting (some sections have multiple rows of PDFs)
        } else if (row.querySelector('td[bgcolor="#F9F0DF"]')) {
          // Hit the next label row — reset handled above
        }
      }
    }
    return result;
  });

  console.log(`[${insuranceName}] PDF sections found:`, Object.keys(pdfMap).join(', '));

  for (const { pageLabel, outputLabel } of PDF_SECTION_MAP) {
    // Find matching section (partial match for 費率 label which has extra text)
    const sectionKey = Object.keys(pdfMap).find(k => k.includes(pageLabel));
    const pdfLinks = sectionKey ? pdfMap[sectionKey] : [];

    if (!pdfLinks.length) {
      console.log(`[${insuranceName}] Not found: ${outputLabel} (section: ${pageLabel})`);
      downloaded.push({ type: outputLabel, status: 'not_found' });
      continue;
    }

    // Download all PDFs in this section (usually 1, sometimes multiple versions)
    for (let idx = 0; idx < pdfLinks.length; idx++) {
      const link = pdfLinks[idx];
      const suffix = pdfLinks.length > 1 ? `_${idx + 1}` : '';
      const filename = `${sanitize(insuranceName)}_${outputLabel}${suffix}.pdf`;
      const filepath = path.join(dir, filename);

      try {
        await downloadPDFByURL(page, link.href, filepath);
        downloaded.push({ type: outputLabel, status: 'ok', filename });
        console.log(`[${insuranceName}] ✓ ${outputLabel}: ${link.text}`);
      } catch (e) {
        console.error(`[${insuranceName}] ✗ ${outputLabel}: ${e.message}`);
        downloaded.push({ type: outputLabel, status: 'error', message: e.message });
      }
    }
  }

  return downloaded;
}

async function downloadPDFByURL(page, url, filepath) {
  // Try to fetch via page context (preserves cookies/session)
  const buffer = await page.evaluate(async (pdfUrl) => {
    const resp = await fetch(pdfUrl, { credentials: 'include' });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const buf = await resp.arrayBuffer();
    return Array.from(new Uint8Array(buf));
  }, url);

  await fsp.writeFile(filepath, Buffer.from(buffer));
}

// ── API: Skip current item ────────────────────────────────────────────────────
app.post('/api/job/skip', async (req, res) => {
  if (!currentJob) return res.status(400).json({ error: 'No active job' });
  if (activeSession) {
    try { await activeSession.context.close(); await activeSession.browser.close(); } catch {}
    activeSession = null;
  }
  const name = currentJob.names[currentJob.index];
  currentJob.results.push({ name, status: 'skipped', files: [] });
  currentJob.index++;
  res.json({ ok: true, nextIndex: currentJob.index, done: currentJob.index >= currentJob.names.length });
});

// ── API: Download ZIP ─────────────────────────────────────────────────────────
app.get('/api/job/:id/download', (req, res) => {
  const dir = path.join(DOWNLOAD_DIR, req.params.id);
  if (!fs.existsSync(dir)) return res.status(404).send('找不到資料夾');

  const safeName = req.params.id;
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="insurance-pdfs-${safeName}.zip"`);

  const archive = archiver('zip', { zlib: { level: 6 } });
  archive.on('error', err => { console.error(err); });
  archive.pipe(res);
  archive.directory(dir, false);
  archive.finalize();
});

// ── API: Job status ───────────────────────────────────────────────────────────
app.get('/api/job/status', (req, res) => {
  if (!currentJob) return res.json({ active: false });
  res.json({
    active: true,
    id: currentJob.id,
    total: currentJob.names.length,
    index: currentJob.index,
    results: currentJob.results,
    done: currentJob.index >= currentJob.names.length
  });
});

// ── Start ─────────────────────────────────────────────────────────────────────
fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
app.listen(PORT, () => {
  console.log(`\n✅ 保單PDF下載工具已啟動`);
  console.log(`👉 請開啟瀏覽器前往: http://localhost:${PORT}\n`);
});
