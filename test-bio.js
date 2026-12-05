'use strict';
const { chromium } = require('playwright-core');
const path = require('path');
const os = require('os');

const EXE = path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1208/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');

(async () => {
  const browser = await chromium.launch({ executablePath: EXE, headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('PAGEERROR ' + e.message));

  await page.goto('http://localhost:8022/', { waitUntil: 'networkidle' });
  console.log('title:', await page.title());

  // 中文检索（自动译英）
  await page.fill('#q', '癌症免疫治疗');
  await page.click('#go');
  await page.waitForSelector('article.paper', { timeout: 40000 });
  await page.waitForTimeout(600);
  const status = (await page.locator('#status').innerText()).replace(/\s+/g, ' ');
  console.log('status:', status.slice(0, 260));
  console.log('cards:', await page.locator('article.paper').count());
  console.log('first:', (await page.locator('.paper').first().innerText()).replace(/\s+/g, ' ').slice(0, 200));

  // 译成中文
  const tbtn = page.locator('article.paper .t-zh').first();
  console.log('translate buttons:', await page.locator('.t-zh').count());
  await tbtn.click();
  await page.waitForSelector('.zh-title:not([hidden])', { timeout: 30000 });
  const zhTitle = await page.locator('.zh-title').first().innerText();
  console.log('zh title:', zhTitle.slice(0, 80));
  const zhAbsVisible = await page.locator('.zh-abstract').first().isVisible();
  console.log('zh abstract visible:', zhAbsVisible, '| len', (await page.locator('.zh-abs-body').first().innerText()).length);

  // 收起
  await tbtn.click();
  console.log('zh title hidden after collapse:', (await page.locator('.zh-title').first().getAttribute('hidden')) !== null);

  // 平台按钮
  const srcs = await page.locator('.src').allInnerTexts();
  console.log('sources:', srcs.map((s) => s.replace(/\s+/g, '')).join(' | '));

  // 关掉自动翻译再搜英文
  await page.locator('#transToggle').uncheck();
  await page.fill('#q', 'cancer immunotherapy');
  await page.click('#go');
  await page.waitForFunction(() => !document.querySelector('#go').disabled, { timeout: 40000 });
  await page.waitForTimeout(400);
  const st2 = (await page.locator('#status').innerText()).replace(/\s+/g, ' ');
  console.log('en status:', st2.slice(0, 200));
  console.log('has 译作:', st2.includes('译作'));

  // 移动端
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  console.log('mobile overflow:', await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth));
  await page.screenshot({ path: '/tmp/pf-bio-mobile.png' });
  await page.setViewportSize({ width: 1280, height: 1400 });
  await page.screenshot({ path: '/tmp/pf-bio.png' });

  console.log('console errors:', errors.length ? errors.slice(0, 5) : 'none');
  await browser.close();
})().catch((e) => { console.error('FAILED', e); process.exit(1); });
