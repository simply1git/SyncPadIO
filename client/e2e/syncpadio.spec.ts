import { test, expect } from '@playwright/test';

test.describe('SyncPadIO Core E2E Smoke Suite', () => {
  test('renders home screen cleanly and creates an E2EE room with #k= hash key', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.goto('/');
    await expect(page.getByText('SyncPad')).toBeVisible();

    const createBtn = page.getByRole('button', { name: /create|start instant|new room/i }).first();
    await createBtn.click();

    await page.waitForURL(/\?room=[A-Z0-9]+#k=[A-Za-z0-9_-]+/, { timeout: 15_000 });
    expect(page.url()).toContain('#k=');

    // Light mode updates header CSS variable background cleanly
    const themeToggle = page.getByRole('button', { name: /light mode|dark mode|theme/i }).first();
    if (await themeToggle.isVisible()) {
      await themeToggle.click();
      const headerBg = await page.locator('header').evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(headerBg).not.toBe('rgba(11, 13, 19, 0.85)');
    }

    // Open Share modal and close with Escape
    const shareBtn = page.getByRole('button', { name: /share/i }).first();
    await shareBtn.click();
    await expect(page.getByRole('dialog', { name: /share room/i })).toBeVisible();
    await expect(page.getByText(/Zero-Knowledge E2EE Link/i)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: /share room/i })).not.toBeVisible();

    expect(errors).toEqual([]);
  });

  test('Live Doc CRDT tab accepts typing and shows live word count', async ({ page }) => {
    await page.goto('/');
    const createBtn = page.getByRole('button', { name: /create|start instant|new room/i }).first();
    await createBtn.click();
    await page.waitForURL(/\?room=[A-Z0-9]+#k=/, { timeout: 15_000 });

    const docTab = page.getByRole('button', { name: /live doc/i }).first();
    await docTab.click();
    const editor = page.getByRole('textbox', { name: /collaborative live scratchpad/i });
    await expect(editor).toBeVisible();
    await editor.fill('Hello collaborative CRDT world');
    await expect(page.getByText(/4 words/i)).toBeVisible();
  });

  test('Direct P2P shortcut opens P2P view without horizontal overflow', async ({ page }) => {
    await page.goto('/?tab=p2p');
    const createBtn = page.getByRole('button', { name: /create|start instant|new room/i }).first();
    await createBtn.click();
    await page.waitForURL(/\?room=[A-Z0-9]+#k=/, { timeout: 15_000 });

    const hasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(hasOverflow).toBe(false);
  });
});
