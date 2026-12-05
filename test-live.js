const { chromium } = require('playwright-core');

const EXE = process.env.CHROME || `${process.env.HOME}/Library/Caches/ms-playwright/chromium_headless_shell-1208/chrome-headless-shell-mac-arm64/chrome-headless-shell`;

(async () => {
  const browser = await chromium.launch({ executablePath: EXE });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('console', (m) => {
    const t = m.text();
    if (/error|fail|mymemory/i.test(t)) console.log('console:', t.slice(0, 200));
  });
  await page.goto('https://paper-search-sq90.onrender.com/', { waitUntil: 'domcontentloaded', timeout: 120000 });
  const Q = process.argv[2] || '植物抗旱基因';
  await page.fill('#q', Q);
  await page.click('#go');
  await page.waitForTimeout(20000);
  const status = (await page.textContent('#status')) || '';
  console.log('STATUS:', status.replace(/\s+/g, ' ').slice(0, 400));
  const papers = await page.$$eval('article.paper', (els) =>
    els.slice(0, 5).map((el) => ({
      title: (el.querySelector('h3, .paper-title, .title')?.textContent || '').trim().slice(0, 80),
      match: (el.querySelector('.ring-num, .match, .pct')?.textContent || '').trim(),
    }))
  );
  console.log('COUNT:', papers.length);
  console.log('PAPERS:', JSON.stringify(papers, null, 1));
  await page.screenshot({ path: '/tmp/live.png' });
  await browser.close();
})();
