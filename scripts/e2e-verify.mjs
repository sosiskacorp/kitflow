import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EDGE_PATH = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const EXEC_PATH = fs.existsSync(CHROME_PATH) ? CHROME_PATH : EDGE_PATH;
const URL = 'http://localhost:4174';

async function waitForServer(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Preview server did not start within ${timeoutMs}ms`);
}

async function run() {
  const viteBin = path.resolve('node_modules', 'vite', 'bin', 'vite.js');
  const preview = spawn(process.execPath, [viteBin, 'preview', '--port', '4174', '--strictPort'], {
    stdio: 'pipe',
  });

  let browser;
  try {
    await waitForServer(URL);
    browser = await chromium.launch({
      executablePath: EXEC_PATH,
      headless: true,
      args: ['--headless=new'],
    });

    const ctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'dark',
    });
    const page = await ctx.newPage();

    const errors = [];
    const externalRequests = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`console.error: ${m.text()}`);
    });
    page.on('request', (req) => {
      const u = req.url();
      if (!u.startsWith('http://localhost:4174') && !u.startsWith('blob:') && !u.startsWith('data:')) {
        externalRequests.push(u);
      }
    });

    await page.goto(URL, { waitUntil: 'networkidle' });

    // 1. Create encrypted vault with synthetic demo data
    await page.locator('#vault-pass').fill('E2E_Strong!2026');
    await page.locator('#vault-pass-confirm').fill('E2E_Strong!2026');
    await page.getByLabel(/нейтральные демо-данные/).check();
    await page.getByRole('button', { name: 'Начать работу' }).click();

    await page.locator('table').first().waitFor({ state: 'visible', timeout: 25000 });

    // 2. Verify zero plaintext business data in localStorage & IndexedDB
    const leakCheck = await page.evaluate(async () => {
      const lsDump = JSON.stringify(localStorage);
      const idbText = await new Promise((resolve) => {
        const req = indexedDB.open('siz-vault-db');
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('records', 'readonly');
          const g = tx.objectStore('records').get('vault-doc-v1');
          g.onsuccess = () => resolve(JSON.stringify(g.result || {}));
          g.onerror = () => resolve('');
        };
        req.onerror = () => resolve('');
      });
      return { lsDump, idbText };
    });
    assert.ok(!leakCheck.lsDump.includes('СпецПоставка-Альфа'), 'Plaintext leaked into localStorage!');
    assert.ok(!leakCheck.idbText.includes('СпецПоставка-Альфа'), 'Plaintext leaked into IndexedDB!');
    assert.ok(!leakCheck.idbText.includes('Иванов И.И.'), 'PII leaked into IndexedDB!');
    assert.ok(leakCheck.idbText.includes('AES-256-GCM'), 'IndexedDB must store AES-256-GCM envelope');

    // 2b. Supplier override dropdown must be readable and usable in dark theme
    assert.equal(
      await page.evaluate(() => document.documentElement.getAttribute('data-theme')),
      'dark',
      'Dark color scheme must activate the dark theme',
    );
    const supplierChip = page.locator('.table-clean .supplier-chip').first();
    await supplierChip.waitFor({ state: 'visible', timeout: 5000 });
    const previousSupplier = (await supplierChip.innerText()).trim();
    await supplierChip.click();
    const supplierSelect = page.locator('.table-clean select').first();
    await supplierSelect.waitFor({ state: 'visible', timeout: 5000 });
    const dropdownInfo = await supplierSelect.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        value: el.value,
        colorScheme: style.colorScheme,
        options: [...el.options].map((opt) => {
          const optStyle = getComputedStyle(opt);
          return {
            text: (opt.textContent ?? '').trim(),
            value: opt.value,
            color: optStyle.color,
            backgroundColor: optStyle.backgroundColor,
          };
        }),
      };
    });
    assert.ok(
      dropdownInfo.colorScheme.includes('dark'),
      `Select must use dark color-scheme, got ${dropdownInfo.colorScheme}`,
    );
    assert.ok(dropdownInfo.options.length > 2, 'Supplier dropdown must contain options');
    for (const opt of dropdownInfo.options) {
      assert.ok(opt.text.length > 0, 'Supplier option label must not be empty');
      assert.notEqual(
        opt.backgroundColor,
        'rgba(0, 0, 0, 0)',
        `Supplier option "${opt.text}" must have explicit background`,
      );
      assert.notEqual(
        opt.color,
        opt.backgroundColor,
        `Supplier option "${opt.text}" must contrast with its background`,
      );
    }
    const targetSupplier = dropdownInfo.options.find(
      (opt) => opt.value && opt.value !== dropdownInfo.value,
    );
    assert.ok(targetSupplier, 'Need another supplier option to test override');
    await supplierSelect.selectOption(targetSupplier.value);
    await page.locator('.table-clean .supplier-chip').first().waitFor({
      state: 'visible',
      timeout: 5000,
    });
    const updatedSupplier = (await page.locator('.table-clean .supplier-chip').first().innerText()).trim();
    assert.notEqual(updatedSupplier, previousSupplier, 'Supplier override must update the item');
    assert.equal(updatedSupplier, targetSupplier.text, 'Supplier chip must show the selected supplier');

    // 3. Optional real workbook smoke-test (passed via env var, never committed)
    const testXlsx = process.env.TEST_XLSX_PATH;
    if (testXlsx && fs.existsSync(testXlsx)) {
      await page.getByRole('button', { name: 'Импорт PDF / Excel' }).click();
      const input = page.locator('input[type="file"][accept=".xlsx,.xls"]');
      await input.setInputFiles(testXlsx);
      await page.getByText(/Импорт завершён/).waitFor({ state: 'visible', timeout: 15000 });
      await page.getByRole('button', { name: 'Обзор' }).click();
      const text = await page.locator('main').innerText();
      assert.ok(text.includes('160'), 'Real workbook should show 160 active items to order');
    }

    // 4. Verify Orders/Letters tab
    await page.getByRole('button', { name: 'Заказ и письма' }).click();
    const lettersText = await page.locator('main').innerText();
    assert.ok(lettersText.includes('Копировать текст'), 'Letters view must expose Copy button');

    // 5. Verify Limits & Spec DOCX tab
    await page.getByRole('button', { name: 'Лимит и спец.' }).click();
    assert.ok(await page.getByRole('button', { name: 'Скачать .docx' }).isVisible());

    // 6. Verify Audit Chain Integrity in Settings
    await page.getByRole('button', { name: 'Настройки' }).click();
    await page.getByRole('button', { name: 'Проверить целостность' }).click();
    await page.getByText(/Цепочка валидна/).waitFor({ state: 'visible', timeout: 5000 });

    // 6b. Verify page reload (F5) preserves session without re-prompting for password
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('table').first().waitFor({ state: 'visible', timeout: 10000 });

    // 7. Lock session with Alt+L & verify login screen returns
    await page.keyboard.press('Alt+l');
    await page.getByRole('button', { name: 'Войти', exact: true }).waitFor({ state: 'visible', timeout: 5000 });

    // 8. Unlock again with passphrase
    await page.locator('#vault-pass').fill('E2E_Strong!2026');
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    await page.locator('table').first().waitFor({ state: 'visible', timeout: 25000 });

    // 9. Multi-device responsive viewport sweep on the unlocked app (7 device classes)
    const viewports = [
      { name: 'Smartwatch', width: 218, height: 250 },
      { name: 'Small Phone', width: 320, height: 568 },
      { name: 'iPhone Portrait', width: 390, height: 844 },
      { name: 'iPhone Landscape', width: 844, height: 390 },
      { name: 'iPad Portrait', width: 820, height: 1180 },
      { name: 'Laptop', width: 1280, height: 800 },
      { name: 'Ultrawide', width: 2560, height: 1080 },
    ];

    const assertNoOverflow = async (label) => {
      const { scrollWidth, innerWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      assert.ok(
        scrollWidth <= innerWidth + 1,
        `Horizontal overflow on ${label}: scrollWidth=${scrollWidth} > innerWidth=${innerWidth}`,
      );
    };

    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(100);
      await assertNoOverflow(`${vp.name} (${vp.width}x${vp.height})`);

      if (vp.name === 'iPhone Portrait') {
        await page.locator('.mobile-tabbar').getByRole('button', { name: 'Ещё' }).click();
        await page.locator('.nav-sheet').waitFor({ state: 'visible', timeout: 5000 });
        await page.locator('.nav-sheet').getByRole('button', { name: /Журнал/ }).click();
        await assertNoOverflow('iPhone Portrait — Журнал');

        await page.locator('.mobile-tabbar').getByRole('button', { name: 'Ещё' }).click();
        await page.locator('.nav-sheet').getByRole('button', { name: /Лимит и спец\./ }).click();
        await assertNoOverflow('iPhone Portrait — Лимит и спец.');

        await page.locator('.mobile-tabbar').getByRole('button', { name: 'Ещё' }).click();
        await page.locator('.nav-sheet').getByRole('button', { name: /Справочник/ }).click();
        await assertNoOverflow('iPhone Portrait — Справочник');

        await page.locator('.mobile-tabbar').getByRole('button', { name: /Заявки/ }).click();
        await assertNoOverflow('iPhone Portrait — Заявки');
      }

      if (vp.name === 'Smartwatch') {
        const tabbarVisible = await page.locator('.mobile-tabbar').isVisible();
        assert.equal(tabbarVisible, false, 'Smartwatch mode must hide bottom tabbar');
        await page.getByRole('button', { name: 'Меню разделов' }).click();
        await page.locator('.nav-sheet').waitFor({ state: 'visible', timeout: 5000 });
        await page.locator('.nav-sheet').getByRole('button', { name: /Обзор/ }).click();
        await assertNoOverflow('Smartwatch — Обзор');

        await page.getByRole('button', { name: 'Меню разделов' }).click();
        await page.locator('.nav-sheet').getByRole('button', { name: /Журнал/ }).click();
        await assertNoOverflow('Smartwatch — Журнал');

        await page.getByRole('button', { name: 'Меню разделов' }).click();
        await page.locator('.nav-sheet').getByRole('button', { name: /Заявки/ }).click();
      }

      if (vp.name === 'iPad Portrait') {
        const sidebarBox = await page.locator('.sidebar').boundingBox();
        assert.ok(sidebarBox && sidebarBox.width <= 84, `iPad sidebar should be compact icon-rail, got ${sidebarBox?.width}`);
        await page.locator('.sidebar').getByTitle('Обзор').click();
        await assertNoOverflow('iPad Portrait — Обзор');
        await page.locator('.sidebar').getByTitle('Заявки').click();
        await assertNoOverflow('iPad Portrait — Заявки');
      }
    }

    assert.equal(externalRequests.length, 0, `Forbidden external requests: ${externalRequests.join(', ')}`);
    assert.equal(errors.length, 0, `Runtime errors: ${errors.join(' | ')}`);
    console.log('E2E VERIFY OK: zero external requests, zero plaintext leaks, lock/unlock + audit + 7 responsive viewports verified!');
  } finally {
    await browser?.close();
    preview.kill();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
