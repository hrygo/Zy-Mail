import { chromium } from 'playwright-core';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function run() {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  
  const htmlPath = path.resolve(__dirname, '../docs/product_guide.html');
  await page.goto(`file://${htmlPath}`, { waitUntil: 'networkidle' });
  
  await page.setViewportSize({ width: 800, height: 1130 });
  
  const cover = await page.$('.page-cover');
  if (cover) {
    await cover.screenshot({ path: path.resolve(__dirname, '../data/cover-screenshot.png') });
    console.log('新封面截图已保存');
  }
  
  await browser.close();
}

run().catch(console.error);
