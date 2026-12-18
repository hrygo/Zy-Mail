import { chromium } from 'playwright-core';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function run() {
  console.log('正在启动 Playwright 渲染 PDF...');
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  
  const htmlPath = path.resolve(__dirname, '../docs/product_guide.html');
  console.log(`加载 HTML 文件: ${htmlPath}`);
  
  await page.goto(`file://${htmlPath}`, { waitUntil: 'networkidle' });
  
  const pdfPath = path.resolve(__dirname, '../docs/product_guide.pdf');
  console.log(`正在导出 PDF 至: ${pdfPath}`);
  
  await page.pdf({
    path: pdfPath,
    // 因为我们在 CSS 里已经把每个 .page 定义为精准的 A4 尺寸 (210mm x 297mm)
    // 并且排版了内边距，所以这里把页边距设为 0，能够实现像素级的精确排版控制
    margin: {
      top: 0,
      bottom: 0,
      left: 0,
      right: 0
    },
    width: '210mm',
    height: '297mm',
    printBackground: true,
    preferCSSPageSize: true
  });
  
  await browser.close();
  console.log('PDF 导出成功！');
}

run().catch((err) => {
  console.error('PDF 导出失败:', err);
  process.exit(1);
});
